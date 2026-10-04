import type { SearchableDoc, SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { STATUS_PUBLISHED } from 'src/models/page';
import Debug from 'debug';
import { createLogger } from './logger';
import { isPopulatedUser, toStringId } from './ts-rest-helpers';
import { type PageLike, isPopulatedRevision } from './page-response';
import { populateCanonicalRevisions } from 'src/service/page-access/revision-reachability';

const MODULE = 'crowi:util:page-search-index';
const debug = Debug(MODULE);
const log = { warn: (message: string, code: string) => createLogger(MODULE).warn(message, { code, module: MODULE }) };

const ALIAS_CONFLICT = 'SEARCH_INDEX_ALIAS_CONFLICT';
const MAP_FAILED = 'SEARCH_INDEX_MAP_FAILED';

export type SearchIndexFailureReason =
  | typeof ALIAS_CONFLICT
  | 'SEARCH_INDEX_FETCH_FAILED'
  | typeof MAP_FAILED
  | 'SEARCH_INDEX_WRITE_FAILED'
  | 'SEARCH_INDEX_REMOVE_FAILED';

export type SearchIndexSyncResult = { ok: true } | { ok: false; reason: SearchIndexFailureReason };

const OK: SearchIndexSyncResult = { ok: true };
const fail = (reason: SearchIndexFailureReason): SearchIndexSyncResult => ({ ok: false, reason });

/**
 * The fixed reason for a failure at one stage. A driver's alias conflict or
 * mapping failure keeps its own code whatever stage surfaced it; nothing from
 * the raw error is carried.
 */
function reasonFor(err: unknown, stage: SearchIndexFailureReason): SearchIndexFailureReason {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === ALIAS_CONFLICT) {
    log.warn('search index alias name is held by a concrete index', ALIAS_CONFLICT);
    return ALIAS_CONFLICT;
  }
  if (code === MAP_FAILED) return MAP_FAILED;
  return stage;
}

/**
 * Whether the driver can take single-document writes now. `false` (no index
 * built yet) is a successful no-op for every caller; a failure of the check
 * itself is a fetch failure, or the alias conflict.
 */
async function readiness(searcher: SearchDriver): Promise<boolean | SearchIndexSyncResult> {
  if (!searcher.isIndexingAvailable) return true;
  try {
    return await searcher.isIndexingAvailable();
  } catch (err) {
    return fail(reasonFor(err, 'SEARCH_INDEX_FETCH_FAILED'));
  }
}

/** `readiness` for the fire-and-forget entries: anything but `true` skips the write. */
async function readyForEventWrite(searcher: SearchDriver, id: string): Promise<boolean> {
  const ready = await readiness(searcher);
  if (ready === true) return true;
  if (ready !== false) debug('search index not reachable for page %s: %o', id, ready);
  return false;
}

/**
 * Status keep-set for the search index: published or legacy-null only, the
 * same boundary the search hydration and the rebuild's `shouldIndex` apply.
 * Drafts (search has no per-viewer draft filter), the trash, `wip` /
 * `deprecated` and every transitional status are out.
 *
 * Because an excluded page is removed rather than skipped, a page entering a
 * path-move transition drops out of the index and comes back once it settles —
 * no separate bookkeeping needed.
 */
const isExcludedFromIndexByStatus = (status: string | null | undefined): boolean => !(status === null || status === undefined || status === STATUS_PUBLISHED);

/**
 * A page belongs in the index when it is a real page (no redirect) in an
 * indexable status whose current revision exists and has a non-empty body. An
 * access-transition marker is not a reason to leave it out: the search
 * hydration hides marked pages.
 */
const isIndexTarget = (page: PageLike): boolean =>
  page.redirectTo == null &&
  !isExcludedFromIndexByStatus(page.status) &&
  isPopulatedRevision(page.revision) &&
  typeof page.revision.body === 'string' &&
  page.revision.body !== '';

/**
 * The authorization meta keys of one page snapshot. Omitted when the page has
 * no effective policy; a missing generation is 0.
 */
function accessMeta(id: string, page: PageLike): Record<string, unknown> {
  if (page.effectiveAccessPolicyId == null) return {};
  const policyId = toStringId(page.effectiveAccessPolicyId);
  return { effective_policy_id: policyId, access_generation: page.accessGeneration ?? 0, access_claim_key: `${id}:${policyId}` };
}

function toSearchableDoc(id: string, target: PageLike, likeCount: number): SearchableDoc {
  if (!isPopulatedRevision(target.revision)) throw new Error('revision is not populated');
  const creator = isPopulatedUser(target.creator) ? target.creator : null;
  // RFC-0020 — an artifact page's body is HTML, not prose; indexing it
  // would make an agent-authored document's raw markup searchable text.
  // Only `body` is affected: the page is still findable by path.
  const isArtifact = target.contentType === 'artifact';
  return {
    id,
    path: target.path,
    body: isArtifact ? '' : target.revision.body,
    meta: {
      username: creator?.username,
      grant: target.grant,
      granted_users: (target.grantedUsers ?? []).map(toStringId),
      comment_count: target.commentCount ?? 0,
      like_count: likeCount,
      created_at: target.createdAt,
      updated_at: target.updatedAt,
      ...accessMeta(id, target),
    },
  };
}

/**
 * Index `target` when it is an index target, otherwise remove `id` — shared
 * by the event and strict entries. `target` is `null` when the Page row is
 * gone. `event` falls back to a zero like count when that count cannot be
 * read; `strict` reports the fetch failure instead.
 */
async function syncPageInSearch(
  crowi: Crowi,
  searcher: SearchDriver,
  id: string,
  target: PageLike | null,
  mode: 'event' | 'strict',
): Promise<SearchIndexSyncResult> {
  if (!target || !isIndexTarget(target)) {
    try {
      await searcher.remove(id);
      return OK;
    } catch (err) {
      return fail(reasonFor(err, 'SEARCH_INDEX_REMOVE_FAILED'));
    }
  }

  let likeCount: number;
  try {
    likeCount = await crowi.model('Like').countByPageId(new Types.ObjectId(id));
  } catch (err) {
    if (mode === 'strict') return fail('SEARCH_INDEX_FETCH_FAILED');
    debug('like count fetch failed for page %s: %s', id, (err as Error).message);
    likeCount = 0;
  }

  let doc: SearchableDoc;
  try {
    doc = toSearchableDoc(id, target, likeCount);
  } catch {
    return fail(MAP_FAILED);
  }

  try {
    await searcher.index(doc);
    return OK;
  } catch (err) {
    return fail(reasonFor(err, 'SEARCH_INDEX_WRITE_FAILED'));
  }
}

/**
 * Push a page into the active search driver after a save / rename, or remove
 * it when it is no longer an index target (redirect, excluded status, no
 * revision, empty body). The rename path emits 'update' with `revision` still
 * an ObjectId ref, so an unpopulated payload is re-read first.
 *
 * Fire-and-forget at the call site: every failure is logged and swallowed so
 * a search-cluster outage never breaks page CRUD. Nothing is written while the
 * driver has no usable index yet.
 */
export async function indexPageInSearch(crowi: Crowi, page: PageLike): Promise<void> {
  const searcher = crowi.getSearcher();
  if (!searcher) return;

  const id = toStringId(page._id);

  try {
    if (!(await readyForEventWrite(searcher, id))) return;

    const payloadExcluded = page.redirectTo != null || isExcludedFromIndexByStatus(page.status);
    const target = payloadExcluded || isPopulatedRevision(page.revision) ? page : await refetchPopulated(crowi, id);
    const result = await syncPageInSearch(crowi, searcher, id, target, 'event');
    if (!result.ok) debug('search index failed for page %s: %s', id, result.reason);
  } catch (err) {
    debug('search index failed for page %s: %s', id, (err as Error).message);
  }
}

export async function removePageFromSearch(crowi: Crowi, page: PageLike): Promise<void> {
  const searcher = crowi.getSearcher();
  if (!searcher) return;

  const id = toStringId(page._id);
  try {
    if ((await readiness(searcher)) !== true) return;
    await searcher.remove(id);
  } catch (err) {
    debug('search remove failed for page %s: %s', id, reasonFor(err, 'SEARCH_INDEX_REMOVE_FAILED'));
  }
}

/**
 * R-B: the Page read fresh from the primary, and its revision populated from that same read's canonical pointer —
 * a staged row attached only when its stage names the Page — so the search document is built
 * from one snapshot of the Page.
 */
async function refetchPopulated(crowi: Crowi, id: string): Promise<PageLike | null> {
  const Page = crowi.model('Page');
  const page = await Page.findById(id).read('primary').populate('creator');
  if (!page) return null;
  const [populated] = await populateCanonicalRevisions(crowi, [page]);
  return populated as unknown as PageLike;
}

/**
 * Reindex-by-id, for callers that only have a page `_id` and want the FRESH
 * DB state indexed (the claim handler, `setPageGrant`, `deletePage`'s
 * soft-delete branch, which emits no page event). Same target rules as
 * `indexPageInSearch`.
 *
 * Every failure is swallowed into a `debug` call: every production call site
 * hands the promise to `crowi.trackSideEffect()`, which never handles a
 * rejection itself, so an escaping rejection would terminate the api process
 * on what is otherwise a transient Mongo / search error.
 */
export async function indexPageInSearchById(crowi: Crowi, id: string): Promise<void> {
  try {
    const searcher = crowi.getSearcher();
    if (!searcher) return;

    if (!(await readyForEventWrite(searcher, id))) return;

    const result = await syncPageInSearch(crowi, searcher, id, await refetchPopulated(crowi, id), 'event');
    if (!result.ok) debug('reindex-by-id failed for page %s: %s', id, result.reason);
  } catch (err) {
    debug('reindex-by-id failed for page %s: %s', id, (err as Error).message);
  }
}

/**
 * Reindex one page from a fresh read and report the outcome — the entry a
 * pointer-changing operation awaits before it removes its marker. `ok: true`
 * means the page was indexed or removed, or no index is built yet (nothing to
 * keep in sync). `ok: false` carries a fixed reason and means "keep the marker
 * and retry": the alias name is held by a concrete index, or a read, the
 * mapping / projection, the write or the removal failed. A page that is gone
 * or not an index target is removed, never reported as a failure. The index
 * keeps the snapshot read here.
 */
export async function indexPageInSearchByIdStrict(crowi: Crowi, id: string): Promise<SearchIndexSyncResult> {
  const searcher = crowi.getSearcher();
  if (!searcher) return OK;

  const ready = await readiness(searcher);
  if (ready === false) return OK;
  if (ready !== true) return ready;

  let fresh: PageLike | null;
  try {
    fresh = await refetchPopulated(crowi, id);
  } catch (err) {
    return fail(reasonFor(err, 'SEARCH_INDEX_FETCH_FAILED'));
  }
  return syncPageInSearch(crowi, searcher, id, fresh, 'strict');
}
