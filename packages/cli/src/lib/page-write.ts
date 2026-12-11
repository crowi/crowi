import { CreatePageRequestSchema, GetPageRequestSchema, type PageContentType, UpdatePageRequestSchema } from '@crowi/api-contract';

import type { Profile } from './config';
import { authedFetch, CliError, EXIT } from './http';
import { toPageQuery } from './page-ref';

/**
 * Validate a `--type <kind>` flag (RFC-0020 §C-2, shared by `create` and
 * `update`): only the two literals are accepted, and an invalid value fails
 * BEFORE any body resolution or network call — never sent to the server.
 * `undefined` (flag omitted) passes through unchanged, which is what keeps
 * the server's own default (markdown on create, current kind on update) in
 * effect.
 */
export function parseContentType(raw: string | undefined): PageContentType | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'markdown' || raw === 'artifact') return raw;
  throw new CliError(`invalid --type "${raw}" (expected "markdown" or "artifact")`, { exitCode: EXIT.INVALID });
}

/**
 * Minimal lenient view of `GET /api/pages` used by the write commands:
 * the body (`page.revision.body`) plus the optimistic-lock token
 * (`page.revision._id`) that must be echoed back on `PUT`.
 */
export interface CurrentPage {
  pageId?: string;
  path?: string;
  body: string;
  revisionId?: string;
  /**
   * RFC-0020 §R — the selected revision's own kind (falls back to the
   * page's current-kind hint when the response has no populated
   * `revision`, which `GET /pages` always does for a page with a pointer —
   * see `fetchCurrentPage` below). Read by `edit` to pick the temp file
   * extension and by `get --json` to report `contentType`.
   */
  contentType?: string;
}

interface GetPageResponse {
  page?: {
    _id?: string;
    path?: string;
    contentType?: string;
    revision?: { _id?: string; body?: string; contentType?: string };
  };
}

interface WritePageResponse {
  page?: {
    _id?: string;
    path?: string;
    revision?: { _id?: string };
  };
}

/**
 * The result of saving a page: its path + new revision id, and whether the
 * save created a brand-new page (`POST`) or updated an existing one (`PUT`).
 */
export interface SaveResult {
  pageId?: string;
  path?: string;
  revisionId?: string;
  created: boolean;
}

/**
 * RFC-0020 §C-1 — the discriminator rides a header, never the JSON body:
 * `CreatePageRequestSchema` / `UpdatePageRequestSchema` have no
 * `content_type` field, so it must not be folded into `parsed.data`.
 */
const contentTypeHeaders = (contentType: PageContentType | undefined): Record<string, string> | undefined =>
  contentType ? { 'X-Crowi-Page-Content-Type': contentType } : undefined;

/**
 * Fetch the current state of a page by `<path-or-id>`. Returns `null` when
 * the page does not exist (404 PAGE_NOT_FOUND) so callers can treat the edit
 * as a create-on-save. Other errors (403, etc.) propagate.
 */
export async function fetchCurrentPage(profile: Profile, pathOrId: string): Promise<CurrentPage | null> {
  const query = toPageQuery(pathOrId);
  const parsed = GetPageRequestSchema.safeParse(query);
  if (!parsed.success) {
    throw new CliError(`invalid page reference: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
  }

  try {
    const body = await authedFetch<GetPageResponse>(profile, 'GET', '/pages', { query: parsed.data });
    const page = body.page ?? {};
    // RFC-0020 §R-1/R-3b — the selected revision's own kind is
    // authoritative; the page-level `contentType` is only a same-write hint
    // for the fallback case (no populated revision in the response).
    const contentType = page.revision?.contentType ?? page.contentType;
    return {
      pageId: page._id,
      path: page.path,
      body: page.revision?.body ?? '',
      revisionId: page.revision?._id,
      contentType,
    };
  } catch (err) {
    if (err instanceof CliError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

/**
 * Update an existing page via `PUT /api/pages` with an optimistic-lock
 * `revision_id`. A stale revision yields a 409 PageRevisionError; callers
 * decide whether to ABORT (default) or re-fetch + retry (`--force`).
 */
export async function putPage(
  profile: Profile,
  args: { pageId: string; body: string; revisionId?: string; contentType?: PageContentType },
): Promise<SaveResult> {
  // A body update never carries visibility: the request schema is strict, and an existing Page's grant
  // changes only through `PUT /pages/grant`. An absent revision id is left out rather than sent as undefined.
  const request: { page_id: string; body: string; revision_id?: string } = { page_id: args.pageId, body: args.body };
  if (args.revisionId !== undefined) request.revision_id = args.revisionId;
  const parsed = UpdatePageRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw new CliError(`invalid update: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
  }
  const result = await authedFetch<WritePageResponse>(profile, 'PUT', '/pages', { json: parsed.data, headers: contentTypeHeaders(args.contentType) });
  const page = result.page ?? {};
  return { pageId: page._id, path: page.path, revisionId: page.revision?._id, created: false };
}

/**
 * What a create request ended as. `created` is a published page: with its saved state when the server returned the
 * page, or only its id (a created receipt) when the page is not readable to the caller now. `pending` was accepted
 * and did not publish: it is not a success, and only `resume` / `cancel` by `pageId` finish it.
 */
export type CreateOutcome = { outcome: 'created'; pageId: string | undefined; page?: SaveResult } | { outcome: 'pending'; pageId: string };

type CreationBody = WritePageResponse & { outcome?: unknown; pageId?: unknown };

function createOutcomeOf(result: CreationBody): CreateOutcome {
  if (result.outcome === 'pending' && typeof result.pageId === 'string') return { outcome: 'pending', pageId: result.pageId };
  if (result.outcome === 'created' && typeof result.pageId === 'string') return { outcome: 'created', pageId: result.pageId };
  const page = result.page ?? {};
  return { outcome: 'created', pageId: page._id, page: { pageId: page._id, path: page.path, revisionId: page.revision?._id, created: true } };
}

/**
 * Create a new page via `POST /api/pages` (used when an `edit` target did
 * not exist yet, and — via `create`'s RFC-0020 §C-1b unification — by
 * `crowi create` itself). The answer is a {@link CreateOutcome}, never a
 * {@link SaveResult} on its own: a 202 must not look like a saved page.
 */
export async function postPage(profile: Profile, args: { path: string; body: string; grant?: number; contentType?: PageContentType }): Promise<CreateOutcome> {
  const parsed = CreatePageRequestSchema.safeParse({ path: args.path, body: args.body, grant: args.grant });
  if (!parsed.success) {
    throw new CliError(`invalid page: ${parsed.error.issues.map((i) => i.message).join('; ')}`, { exitCode: EXIT.INVALID });
  }
  const result = await authedFetch<CreationBody>(profile, 'POST', '/pages', { json: parsed.data, headers: contentTypeHeaders(args.contentType) });
  return createOutcomeOf(result);
}

/**
 * Resume a creation this user accepted earlier. No body is sent: the content and path are the ones the server
 * accepted, so a resume never re-uploads anything.
 */
export async function resumeCreation(profile: Profile, pageId: string): Promise<CreateOutcome> {
  const result = await authedFetch<CreationBody>(profile, 'POST', `/pages/${encodeURIComponent(pageId)}/creation/resume`);
  return createOutcomeOf(result);
}

/** Cancel a creation this user accepted that has not published. */
export async function cancelCreation(profile: Profile, pageId: string): Promise<{ outcome: 'cancelled'; pageId: string }> {
  await authedFetch<unknown>(profile, 'DELETE', `/pages/${encodeURIComponent(pageId)}/creation`);
  return { outcome: 'cancelled', pageId };
}

/** The message a pending creation prints instead of "Created": how to finish or drop it. */
export const pendingCreationMessage = (pageId: string): string =>
  `Creation pending (page id ${pageId}): it was accepted but is not published yet.\n  Resume: crowi create --resume ${pageId}\n  Cancel: crowi create --cancel ${pageId}`;

/** Whether a thrown error is a 409 optimistic-lock conflict from `PUT /pages`. */
export function isRevisionConflict(err: unknown): boolean {
  // The other 409: the change overlaps someone's unsaved typing, which re-reading and overwriting cannot get past.
  if (!(err instanceof CliError) || err.apiCode === 'PAGE_LIVE_EDIT_CONFLICT') return false;
  return err.status === 409 || err.apiCode === 'PAGE_REVISION_ERROR';
}
