import type { Context } from 'hono';
import type { PluginContext } from '@crowi/plugin-api';
import { verifySlackSignature } from './signature';
import {
  FOLDER_PAGE_COUNT_LIMIT,
  type ResolvedPage,
  type SlackUnfurlAttachment,
  type SlackUnfurls,
  buildFolderAttachment,
  buildUnavailableAttachment,
  buildUnfurlAttachment,
} from './unfurl';
import { postUnfurls } from './slack-client';
import { extractPagePaths, isPageIdPath, isWebPageIdPath, pageIdFromPath } from './link-parse';

/**
 * Plugin config shape the dispatcher reads at request time. `config()`
 * returns decrypted values (core handles `@sensitive` decryption), so the
 * dispatcher never touches crypto itself.
 */
export interface SlackPluginConfig {
  botToken: string;
  signingSecret: string;
}

/** A `link_shared` link entry as Slack sends it. */
interface SharedLink {
  url: string;
  domain?: string;
}

/**
 * Parsed Slack event envelope. Only the variants Phase 1 handles are
 * modelled; everything else is acknowledged with `200` so Slack does not
 * retry. The shape is intentionally loose (`unknown`-narrowing) because
 * the body is attacker-reachable until the signature check passes.
 */
type SlackEnvelope =
  | { type: 'url_verification'; challenge?: string }
  | { type: 'event_callback'; event?: { type?: string; channel?: string; message_ts?: string; links?: SharedLink[] } }
  | { type: string };

/**
 * Handle one inbound Slack request (mounted at `POST /events`,
 * `auth: 'public'`). This is the single internal dispatcher RFC-0013 §5
 * calls for — future `/slash` and `/interactions` routes will share it.
 *
 * Flow:
 *   1. Read the RAW body (`c.req.text()` — the route is validator-free, so
 *      this is the verbatim bytes the Slack HMAC was computed over).
 *   2. Verify the Slack signature (+ ±5-minute replay guard). Reject 401
 *      on failure — there is no Crowi session to fall back on.
 *   3. `url_verification` → echo the `challenge` (handshake).
 *   4. `event_callback` / `link_shared` → ACK `200` IMMEDIATELY, then do
 *      the `chat.unfurl` work asynchronously (idempotent under Slack's
 *      retries; we never await side effects inside the handler).
 */
export async function handleSlackEvent(c: Context, ctx: PluginContext, baseUrl: string | null): Promise<Response> {
  const rawBody = await c.req.text();
  const config = ctx.config<SlackPluginConfig>();

  const verification = verifySlackSignature({
    signingSecret: config.signingSecret,
    timestamp: c.req.header('x-slack-request-timestamp'),
    rawBody,
    signature: c.req.header('x-slack-signature'),
  });
  if (!verification.ok) {
    ctx.log.warn('rejected Slack request: %s', verification.reason);
    return c.json({ error: 'invalid_signature' }, 401);
  }

  const envelope = parseEnvelope(rawBody);
  if (!envelope) {
    return c.json({ error: 'bad_request' }, 400);
  }

  if (envelope.type === 'url_verification') {
    // Slack's one-time handshake: echo the challenge back verbatim.
    return c.json({ challenge: (envelope as { challenge?: string }).challenge ?? '' });
  }

  if (envelope.type === 'event_callback') {
    const event = (envelope as Extract<SlackEnvelope, { type: 'event_callback' }>).event;
    if (event?.type === 'link_shared' && event.channel && event.message_ts && Array.isArray(event.links)) {
      // Fire-and-forget: ACK now (Slack retries on slow / non-200), unfurl later.
      void unfurlSharedLinks({
        ctx,
        baseUrl,
        channel: event.channel,
        messageTs: event.message_ts,
        links: event.links,
      }).catch((err) => {
        ctx.log.error('chat.unfurl failed: %s', err instanceof Error ? err.message : String(err));
      });
    }
    return c.json({ ok: true });
  }

  // Unknown / unsupported event type — acknowledge so Slack stops retrying.
  return c.json({ ok: true });
}

/** Parse + minimally validate the JSON envelope, or null on malformed input. */
function parseEnvelope(rawBody: string): SlackEnvelope | null {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { type?: unknown }).type === 'string') {
      return parsed as SlackEnvelope;
    }
    return null;
  } catch {
    return null;
  }
}

interface UnfurlSharedLinksArgs {
  ctx: PluginContext;
  baseUrl: string | null;
  channel: string;
  messageTs: string;
  links: SharedLink[];
}

/**
 * Give every shared Crowi link one card and post them in a single
 * `chat.unfurl` call: the page card when the exact path is a page everyone may
 * read, else the folder card when pages readable by everyone sit below the
 * path, else the shared unavailable one. Runs asynchronously after the handler
 * has already ACKed.
 */
async function unfurlSharedLinks(args: UnfurlSharedLinksArgs): Promise<void> {
  const { ctx, baseUrl, channel, messageTs, links } = args;
  if (!baseUrl) {
    ctx.log.warn('CLIENT_URL is unset; cannot resolve Slack-shared links to pages.');
    return;
  }

  const urlToPath = extractPagePaths(
    links.map((l) => l.url),
    baseUrl,
  );
  if (urlToPath.size === 0) {
    return;
  }

  const unfurls: SlackUnfurls = {};
  for (const [url, path] of urlToPath) {
    const page = await resolvePage(ctx, path);
    if (page) {
      unfurls[url] = buildUnfurlAttachment(url, page, baseUrl);
      continue;
    }
    unfurls[url] = await buildFallbackAttachment(ctx, { url, path, channel, messageTs });
  }

  await postUnfurls({ channel, ts: messageTs, unfurls });
}

async function buildFallbackAttachment(
  ctx: PluginContext,
  args: { url: string; path: string; channel: string; messageTs: string },
): Promise<SlackUnfurlAttachment> {
  const { url, path, channel, messageTs } = args;
  // An ID-shaped path is a permalink for the web app, never a folder.
  if (isPageIdPath(path) || isWebPageIdPath(path)) {
    return buildUnavailableAttachment(url);
  }
  const folderPath = path.endsWith('/') ? path : `${path}/`;
  try {
    const count = await resolveFolderCount(ctx, folderPath);
    return count > 0 ? buildFolderAttachment(url, folderPath, count) : buildUnavailableAttachment(url);
  } catch {
    // No candidate, path or error text: the log must not reveal what the scan saw.
    ctx.log.warn('Slack folder unfurl lookup failed', { channel, messageTs });
    return buildUnavailableAttachment(url);
  }
}

/**
 * Mongoose document subset the unfurl flow reads off a Page. Loosely
 * typed because `ctx.model('Page')` is `unknown` at the plugin boundary;
 * we narrow at this single call site.
 */
interface PageLeanDoc {
  _id: { toString(): string };
  path: string;
  updatedAt?: Date | string | null;
  revision?: { body?: string | null; contentType?: string | null } | null;
}

export type FolderPageCandidate = Pick<PageLeanDoc, '_id' | 'path'>;

interface FolderPageQuery {
  select(fields: string): FolderPageQuery;
  sort(order: { path: 1 }): FolderPageQuery;
  limit(size: number): FolderPageQuery;
  read(preference: 'primary'): FolderPageQuery;
  lean(): Promise<FolderPageCandidate[]>;
}

interface PageModelLike {
  find(filter: Record<string, unknown>): FolderPageQuery;
  findOne(filter: Record<string, unknown>): {
    populate(path: string): { lean(): Promise<PageLeanDoc | null> };
  };
}

/**
 * Look up a page by path (or by `_id` for a bare-hex permalink) and shape
 * it into `ResolvedPage`. Returns null both when the page does not exist and
 * when not everyone may read it: the caller must not be able to tell the two
 * apart, or the card posted to Slack would reveal that a page exists
 * (RFC-0013 §8, RFC-0026 §6).
 */
export async function resolvePage(ctx: PluginContext, path: string): Promise<ResolvedPage | null> {
  const Page = ctx.model('Page') as PageModelLike;
  const filter = isPageIdPath(path) ? { _id: pageIdFromPath(path) } : { path };
  const doc = await Page.findOne(filter).populate('revision').lean();
  if (!doc) {
    return null;
  }
  // Who may read the Page is the server's question, answered under the authority it runs under: a legacy `grant` alone
  // says nothing once the page access policies decide.
  if (!(await ctx.pageAccess.isReadableByEveryone(doc._id.toString()))) {
    return null;
  }
  const updatedAt = doc.updatedAt ? new Date(doc.updatedAt) : null;
  return {
    path: doc.path,
    body: doc.revision?.body ?? null,
    contentType: doc.revision?.contentType === 'artifact' ? 'artifact' : 'markdown',
    updatedAtMs: updatedAt ? updatedAt.getTime() : null,
  };
}

export const FOLDER_SCAN_BATCH_SIZE = 50;

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

/**
 * Count the pages below `folderPath` (which ends in `/`) that everyone may
 * read, stopping once the count passes `FOLDER_PAGE_COUNT_LIMIT` (the return
 * value is then `FOLDER_PAGE_COUNT_LIMIT + 1`).
 *
 * Walks the unique `path` index in ascending keyset batches read from the
 * primary, so memory stays at one batch and the candidate set matches what the
 * access check (also on the primary) sees. A page renamed between batches can
 * be fetched twice; counting by ID keeps it once. A restricted page is skipped
 * without ending the walk, so the result never depends on how many pages are
 * hidden.
 */
export async function resolveFolderCount(ctx: PluginContext, folderPath: string): Promise<number> {
  const Page = ctx.model('Page') as PageModelLike;
  const prefix = `^${folderPath.replace(REGEX_META, '\\$&')}`;
  const stop = FOLDER_PAGE_COUNT_LIMIT + 1;
  const countedIds = new Set<string>();
  let afterPath = folderPath;

  for (;;) {
    const rows = await Page.find({
      path: { $regex: prefix, $gt: afterPath },
      redirectTo: null,
      status: { $in: [null, 'published'] },
      accessPolicyTransition: null,
      historyTransition: null,
    })
      .select('_id path')
      .sort({ path: 1 })
      .limit(FOLDER_SCAN_BATCH_SIZE)
      .read('primary')
      .lean();

    for (const row of rows) {
      const rest = row.path.slice(folderPath.length);
      const id = row._id.toString();
      if (rest.startsWith('/') || rest.includes('//') || countedIds.has(id)) {
        continue;
      }
      if (await ctx.pageAccess.isReadableByEveryone(id)) {
        countedIds.add(id);
        if (countedIds.size >= stop) {
          return stop;
        }
      }
    }

    if (rows.length < FOLDER_SCAN_BATCH_SIZE) {
      return countedIds.size;
    }
    afterPath = rows[rows.length - 1].path;
  }
}
