import type Crowi from 'src/crowi';
import { requestPageSearchSync, strictPageSearchSync } from 'src/service/page-search-work';
import { createLogger } from './logger';
import type { PageLike } from './page-response';
import type { SearchIndexSyncResult } from './page-search-projection';
import { toStringId } from './ts-rest-helpers';

export type { SearchIndexFailureReason, SearchIndexSyncResult } from './page-search-projection';

const NAMESPACE = 'crowi:util:page-search-index';

/**
 * The four per-Page entries into the search index. Each one only requests that the Page's CURRENT state be written
 * and drives the shared work path (`service/page-search-work.ts`): a payload a caller hands in is used for its id
 * alone, the document is always built from a fresh read, and no entry writes the driver itself.
 */

/** Nobody waits for the result, so the log is the only place a missing search entry shows. */
async function requestAndWarn(crowi: Crowi, id: string, searcher: NonNullable<ReturnType<Crowi['getSearcher']>>): Promise<void> {
  try {
    const outcome = await requestPageSearchSync(crowi, id, searcher);
    // `held`: an earlier write of this page has not been confirmed, so the search keeps its old content.
    const reason = outcome.kind === 'held' ? (outcome.code ?? 'SEARCH_INDEX_NOT_CONFIRMED') : 'reason' in outcome ? outcome.reason : undefined;
    // An alias conflict has already been reported where the index was found not to be ready.
    if (reason && reason !== 'SEARCH_INDEX_ALIAS_CONFLICT') createLogger(NAMESPACE).warn('a page could not be indexed for search', { pageId: id, reason });
  } catch (err) {
    // The name only: a search backend's message may carry its URL and credentials.
    createLogger(NAMESPACE).warn('a page could not be indexed for search', { pageId: id, errorName: err instanceof Error ? err.name : 'unknown' });
  }
}

/** Fire-and-forget request after a save / rename / create. Every failure is swallowed: a search outage never breaks page CRUD. */
export async function indexPageInSearch(crowi: Crowi, page: PageLike): Promise<void> {
  const searcher = crowi.getSearcher();
  if (!searcher) return;
  const id = toStringId(page._id);
  await requestAndWarn(crowi, id, searcher);
}

/** The removal after a hard delete: the same request, which removes the entry because the Page is gone. */
export async function removePageFromSearch(crowi: Crowi, page: PageLike): Promise<void> {
  await indexPageInSearch(crowi, page);
}

/**
 * Reindex-by-id, for callers that only have a page `_id` and want the FRESH DB state indexed. Every failure is
 * swallowed into a warning: every production call site hands the promise to `crowi.trackSideEffect()`, which
 * never handles a rejection itself.
 */
export async function indexPageInSearchById(crowi: Crowi, id: string): Promise<void> {
  const searcher = crowi.getSearcher();
  if (!searcher) return;
  await requestAndWarn(crowi, id, searcher);
}

/**
 * Reindex one page from a fresh read and report the outcome — the entry a pointer-changing operation awaits before
 * it removes its marker. `ok: true` means this call's own request was written (indexed or removed), or no index is
 * built yet. `ok: false` carries a fixed reason and means "keep the marker and retry": the alias name is held by a
 * concrete index, a read / mapping failed, or a driver write failed or is still unresolved.
 */
export async function indexPageInSearchByIdStrict(crowi: Crowi, id: string): Promise<SearchIndexSyncResult> {
  const searcher = crowi.getSearcher();
  if (!searcher) return { ok: true };
  try {
    return await strictPageSearchSync(crowi, id, searcher);
  } catch {
    return { ok: false, reason: 'SEARCH_INDEX_FETCH_FAILED' };
  }
}
