import { extractHtmlPreview, type HtmlPreview } from './html-preview';
import { markdownToMrkdwn } from './mrkdwn';

/**
 * A single Slack `attachment` (legacy unfurl block) keyed by the link URL
 * in the `chat.unfurl` `unfurls` map. We deliberately use the legacy
 * `attachments`-style shape (`title` / `title_link` / `text`) the old
 * Crowi integration used (`util/slack.ts.reference`) — it renders a clean
 * card without needing Block Kit.
 */
export interface SlackUnfurlAttachment {
  title: string;
  title_link: string;
  text?: string;
  footer?: string;
  /** Unix seconds as a string — Slack's `MessageAttachment.ts` is string-typed. */
  ts?: string;
  mrkdwn_in?: ('text' | 'pretext' | 'fields')[];
}

/** The `unfurls` argument to `chat.unfurl`: `{ [url]: attachment }`. */
export type SlackUnfurls = Record<string, SlackUnfurlAttachment>;

/**
 * A Page the server has decided every signed-in user may read
 * (`ctx.pageAccess.isReadableByEveryone`), in the minimal shape the rich card
 * needs. Filled by `events.ts` from a `ctx.model('Page')` lookup (+ populated
 * revision); any other Page never takes this shape.
 */
export interface ResolvedPage {
  path: string;
  body: string | null;
  /** Storage format of the current revision; `'artifact'` means an HTML page. */
  contentType: 'markdown' | 'artifact';
  /** Page `updatedAt` epoch millis, or null when unknown. */
  updatedAtMs: number | null;
}

/**
 * Max characters of body to surface as the unfurl excerpt. Slack collapses
 * long attachment text behind a "Show more" toggle and expands it in place
 * on click, so this is the *expanded* length — keep it generous enough that
 * "Show more" reveals a useful amount, not the few lines shown collapsed.
 */
export const EXCERPT_MAX_CHARS = 1000;

/**
 * Upper bound on how much raw body we feed the markdown converter. The
 * excerpt only needs the head, and converting a whole large page would be
 * wasted work (the result is truncated to `EXCERPT_MAX_CHARS` anyway).
 */
const SOURCE_SCAN_CHARS = EXCERPT_MAX_CHARS * 4;

/**
 * The card for a link that gets no preview: no card could be built for the
 * posted URL (no such page, not readable by everyone, or no folder to show).
 *
 * It takes the posted URL and nothing about a page on purpose, so the cases
 * cannot differ (RFC-0013 §8, RFC-0026 §6).
 */
export function buildUnavailableAttachment(url: string): SlackUnfurlAttachment {
  return {
    title: 'Crowi link',
    title_link: url,
    text: 'No preview available for this link.',
  };
}

/** Folder card counts stop here; a larger number is shown as "More than N". */
export const FOLDER_PAGE_COUNT_LIMIT = 10;

/**
 * The card for a link to a folder (a path with no page of its own) that has
 * pages readable by everyone below it. Carries only the folder name taken from
 * the posted URL and a count capped at `FOLDER_PAGE_COUNT_LIMIT + 1`, so it
 * reveals nothing about the pages themselves. `readableCount` must be 1 or more.
 */
export function buildFolderAttachment(url: string, folderPath: string, readableCount: number): SlackUnfurlAttachment {
  const text =
    readableCount > FOLDER_PAGE_COUNT_LIMIT
      ? `More than ${FOLDER_PAGE_COUNT_LIMIT} pages readable by everyone.`
      : `${readableCount} ${readableCount === 1 ? 'page' : 'pages'} readable by everyone.`;
  return {
    title: escapeSlackText(`${pageTitle(folderPath)}/`),
    title_link: url,
    footer: escapeSlackText(pageBreadcrumb(folderPath)),
    text,
  };
}

/**
 * Build the rich `chat.unfurl` attachment (title + excerpt + breadcrumb +
 * updated-at) for a shared link to a Page everyone may read.
 *
 * **Data-leakage guard (RFC-0013 §7.1 / §8, RFC-0026 §6)**: a Slack unfurl is
 * visible to everyone in the channel, with no Crowi auth in the loop. So a
 * `ResolvedPage` exists only for a Page every signed-in user may read; every
 * other link gets `buildUnavailableAttachment`. Per-viewer unfurl needs a
 * Slack-user ↔ Crowi-user mapping (account linking), which this plugin does
 * not have.
 *
 * The card text is English-only on purpose: it renders inside Slack, not
 * the Crowi UI, and Slack workspaces have no Crowi locale to key off.
 *
 * `baseUrl` (the wiki's public origin) is used only to resolve
 * site-relative markdown links in the excerpt to absolute Slack links;
 * pass `null` when it is unavailable (such links then render as plain
 * text).
 */
export function buildUnfurlAttachment(url: string, page: ResolvedPage, baseUrl: string | null = null): SlackUnfurlAttachment {
  if (page.contentType === 'artifact') {
    return buildHtmlAttachment(url, page);
  }

  const attachment: SlackUnfurlAttachment = {
    title: pageTitle(page.path),
    title_link: url,
    footer: pageBreadcrumb(page.path),
    mrkdwn_in: ['text'],
  };

  const excerpt = buildExcerpt(page.body, baseUrl);
  if (excerpt) {
    attachment.text = excerpt;
  }
  if (page.updatedAtMs != null) {
    // Slack renders `ts` as a localized "updated at" timestamp in the footer.
    attachment.ts = String(Math.floor(page.updatedAtMs / 1000));
  }

  return attachment;
}

/**
 * Card for an HTML (artifact) page. The extracted text is plain text, not
 * Slack markup, so `mrkdwn_in` is omitted and only `& < >` are escaped. On
 * any extraction failure the card shrinks to title + footer; it never falls
 * back to treating the HTML as Markdown.
 */
function buildHtmlAttachment(url: string, page: ResolvedPage): SlackUnfurlAttachment {
  let preview: HtmlPreview = { title: null, description: null, text: null };
  try {
    preview = extractHtmlPreview(page.body ?? '');
  } catch {
    // keep the empty preview
  }

  const attachment: SlackUnfurlAttachment = {
    title: preview.title ? escapeSlackText(preview.title) : pageTitle(page.path),
    title_link: url,
    footer: `${pageBreadcrumb(page.path)} · HTML page`,
  };
  const text = preview.description ?? preview.text;
  if (text) {
    attachment.text = escapeSlackText(text);
  }
  if (page.updatedAtMs != null) {
    attachment.ts = String(Math.floor(page.updatedAtMs / 1000));
  }
  return attachment;
}

function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The last path segment is the page's display title (e.g.
 * `/team/handbook/onboarding` → `onboarding`). Falls back to the full
 * path for top-level pages.
 */
function pageTitle(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  const tail = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return tail || path;
}

/** The full path, shown as a breadcrumb-style footer. */
function pageBreadcrumb(path: string): string {
  return path;
}

/**
 * Build the excerpt: convert the head of the body from Markdown to Slack
 * mrkdwn (so headings / lists / links read cleanly rather than as raw
 * source — see `mrkdwn.ts`), then trim to `EXCERPT_MAX_CHARS` with an
 * ellipsis. Returns null for an empty / whitespace-only body so the
 * attachment simply omits the `text` field.
 */
function buildExcerpt(body: string | null, baseUrl: string | null): string | null {
  if (!body) return null;
  const head = body.length > SOURCE_SCAN_CHARS ? body.slice(0, SOURCE_SCAN_CHARS) : body;
  const normalized = markdownToMrkdwn(head, { baseUrl }).trim();
  if (!normalized) return null;
  if (normalized.length <= EXCERPT_MAX_CHARS) {
    return normalized;
  }
  return truncateExcerpt(normalized, EXCERPT_MAX_CHARS);
}

/**
 * Hard-cap the excerpt at `max` chars + ellipsis. If the cut landed inside
 * a Slack link token (`<url|text`), drop that half-formed token so the
 * card never renders a dangling `<…`.
 */
function truncateExcerpt(text: string, max: number): string {
  let cut = text.slice(0, max);
  const lastOpen = cut.lastIndexOf('<');
  const lastClose = cut.lastIndexOf('>');
  if (lastOpen > lastClose) {
    cut = cut.slice(0, lastOpen);
  }
  return `${cut.trimEnd()}…`;
}
