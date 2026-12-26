/**
 * `createMongoSearchDriver` — the `'mongo'` SearchDriver. It searches live
 * data (`Page` + the page's current `Revision`) with a case-insensitive
 * `$regex`, so there is NO separate search index to maintain:
 *
 *   - `index()` / `remove()` are no-ops. The page body already lives in
 *     Page / Revision, so the page-saved event hook has nothing extra to
 *     persist. They never throw, so wiring the driver into the save path
 *     can never fail a page write.
 *   - `rebuild()` is omitted (there is no index to rebuild).
 *   - `query()` runs the actual search.
 *
 * `sort: 'updatedAtDesc'` is a separate, bounded walk (see `queryTimeSorted`).
 *
 * Query strategy of the ranked search: two passes over the authorized candidate pages, each read
 * to the end in `_id`-ordered keyset batches of SEARCH_BATCH_SIZE so that
 * `total` is the exact number of matching pages, never a capped count:
 *   1. PATH pass — pages whose `path` matches the keyword. These are the
 *      strongest hits (the page title is its path) and come first.
 *   2. BODY pass — the remaining pages (path does not match, not an
 *      artifact), whose current revisions are matched against the keyword in
 *      one bulk `Revision.find` per batch, returning ids only. The bodies of
 *      the hits in the requested window are read once, after both passes.
 * Only the counts and the requested window of hits are kept, so memory is
 * bounded by one batch plus the window regardless of the result size. A page
 * appears in at most one pass, so the two counts add up without de-dup.
 *
 * Ranking / score (spec open questions 3 & 4): a simple 2-value score —
 * path/title hits score 2, body-only hits score 1 — expressed by ordering
 * path hits ahead of body hits. No function score / field boosting.
 *
 * Snippet (spec open question 3): best-effort substring around the first
 * match, with the matched span wrapped in `<mark>`. NOT HTML-escaped — the
 * search route passes snippets through verbatim and the web client
 * sanitises before render (same contract as the ES driver's highlight).
 */

import type {
  PluginContext,
  SearchableDoc,
  SearchDriver,
  SearchDriverCapabilities,
  SearchHit,
  SearchHits,
  SearchPosition,
  SearchQuery,
} from '@crowi/plugin-api';

import { buildPageFilter, buildTimeSortedPageFilter, clampLimit, keywordRegex, pageToSkip } from './query-builder';

/**
 * Pages read per keyset batch. Bounds the Page / Revision documents held at
 * once; it is not a limit on how many pages are searched or counted.
 */
export const SEARCH_BATCH_SIZE = 5000;

/** Pages the time-sorted walk examines in one query before it hands back a continuation. */
export const TIME_SORT_CANDIDATE_CAP = 5000;

/** Candidates read per batch of the time-sorted walk. */
export const TIME_SORT_BATCH_SIZE = 200;

/** Time the database reads of one time-sorted query may take in total. */
export const TIME_SORT_MAX_TIME_MS = 2000;

/** MongoDB's `MaxTimeMSExpired`. */
const MAX_TIME_MS_EXPIRED = 50;

/** Characters of context to include on each side of a snippet match. */
const SNIPPET_RADIUS = 60;

interface PageDoc {
  _id: { toString(): string };
  path: string;
  revision?: { toString(): string } | null;
}

/** A candidate of the time-sorted walk, as stored: nothing here is cast. */
interface TimeSortedPageDoc extends PageDoc {
  updatedAt: Date;
  contentType?: unknown;
}

/** A Revision row as stored; `page` and `authorizationStage` are checked before the row is trusted. */
interface MatchedRevisionRow {
  _id: { toString(): string };
  page?: unknown;
  authorizationStage?: unknown;
}

/** The read options every time-sorted query carries. */
interface PinnedQuery<T> {
  read(preference: 'primary'): {
    maxTimeMS(ms: number): {
      lean(): { exec(): Promise<T[]> };
    };
  };
}

/**
 * Minimal Mongoose model surface the driver touches. `ctx.model()` returns
 * `unknown`; we narrow to just the query methods we call.
 */
interface PageModelLike {
  find(filter: Record<string, unknown>): {
    sort(spec: Record<string, 1 | -1>): {
      select(projection: string): {
        limit(n: number): {
          lean(): { exec(): Promise<PageDoc[]> };
        } & PinnedQuery<TimeSortedPageDoc>;
      };
    };
    select(projection: string): PinnedQuery<PageDoc>;
  };
}

interface RevisionModelLike {
  find(filter: Record<string, unknown>): {
    select(projection: string): {
      lean(): { exec(): Promise<Array<{ _id: { toString(): string }; body: string }>> };
    } & PinnedQuery<MatchedRevisionRow>;
  };
}

const isObjectIdValue = (value: unknown): value is { toString(): string } =>
  typeof value === 'object' && value !== null && (value as { _bsontype?: unknown })._bsontype === 'ObjectId';

/**
 * Whether a Revision read by `pageId`'s own pointer may be used for that Page.
 * The same rule as the API's `isCanonicalPointerRow`, restated here because the
 * plugin must not import from `@crowi/api`: the row must not name another Page
 * (a row naming none predates that field, and the pointer is its ownership),
 * and a staged row is used only when its stage is well formed and names this
 * Page.
 */
function isCanonicalRevisionRow(row: { page?: unknown; authorizationStage?: unknown }, pageId: string): boolean {
  if (row.page !== undefined && row.page !== null && !(isObjectIdValue(row.page) && row.page.toString() === pageId)) return false;
  if (row.authorizationStage === undefined) return true;
  const stage = row.authorizationStage as { id?: unknown; pageId?: unknown; accessVectorDigest?: unknown } | null;
  return (
    !!stage && isObjectIdValue(stage.id) && isObjectIdValue(stage.pageId) && stage.pageId.toString() === pageId && typeof stage.accessVectorDigest === 'string'
  );
}

/** The deadline of a time-sorted query passed before its next read could start. */
class DeadlineReached extends Error {}

const isTimeLimit = (err: unknown): boolean => err instanceof DeadlineReached || (err as { code?: unknown } | null)?.code === MAX_TIME_MS_EXPIRED;

/**
 * Build a best-effort snippet: a window around the first case-insensitive
 * match of `keyword` in `text`, with the match wrapped in `<mark>`.
 * Returns undefined when the text has no match (e.g. a path-only hit).
 */
export function buildSnippet(text: string, keyword: RegExp): string | undefined {
  const match = keyword.exec(text);
  if (!match) return undefined;
  const start = Math.max(0, match.index - SNIPPET_RADIUS);
  const end = Math.min(text.length, match.index + match[0].length + SNIPPET_RADIUS);
  const before = text.slice(start, match.index);
  const hit = text.slice(match.index, match.index + match[0].length);
  const after = text.slice(match.index + match[0].length, end);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${before}<mark>${hit}</mark>${after}${suffix}`;
}

export function createMongoSearchDriver(ctx: PluginContext): SearchDriver {
  const Page = ctx.model('Page') as PageModelLike;
  const Revision = ctx.model('Revision') as RevisionModelLike;

  /**
   * `sort: 'updatedAtDesc'`: walk the authorized candidate pages newest first,
   * one bounded batch at a time, and keep those whose path or current revision
   * matches. A batch counts only once every read it needs has finished, so a
   * continuation never skips a page that was not checked. Every read goes to
   * the primary: a lagging secondary would let the caller's position pass a
   * page it cannot yet see.
   */
  async function queryTimeSorted(q: SearchQuery): Promise<SearchHits> {
    const startedAt = Date.now();
    const deadline = startedAt + TIME_SORT_MAX_TIME_MS;
    const keyword = keywordRegex(q.q);
    const limit = Math.floor(clampLimit(q.limit));
    const scope = {
      viewer: q.viewer,
      authorization: q.authorization,
      type: q.grants?.types?.[0],
      pathPrefix: q.pathPrefix,
    };
    // Built before the empty-query shortcut so an unusable authorization input
    // is rejected the same way whatever the keyword.
    const baseFilter = buildPageFilter({ ...scope, keyword: null, matchPath: false });
    if (!keyword) {
      return { total: 0, hits: [], took: Date.now() - startedAt };
    }

    const updatedAtMax = q.updatedAtMax === undefined ? undefined : new Date(q.updatedAtMax);
    const remainingMs = (): number => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DeadlineReached();
      return remaining;
    };

    const hits: SearchHit[] = [];
    const done = (next?: SearchPosition): SearchHits => ({ total: 0, hits, ...(next ? { next } : {}), took: Date.now() - startedAt });
    let position = q.after ? { updatedAt: new Date(q.after.updatedAt), id: q.after.id } : undefined;
    let consumed: SearchPosition | undefined;
    let examined = 0;

    for (;;) {
      const size = Math.min(TIME_SORT_BATCH_SIZE, TIME_SORT_CANDIDATE_CAP - examined);
      let batch: TimeSortedPageDoc[];
      let pathIds: Set<string>;
      let revisions: Map<string, MatchedRevisionRow>;
      try {
        batch = await Page.find(buildTimeSortedPageFilter({ ...scope, updatedAtMax, after: position }))
          .sort({ updatedAt: -1, _id: -1 })
          .select('_id path revision contentType updatedAt')
          .limit(size)
          .read('primary')
          .maxTimeMS(remainingMs())
          .lean()
          .exec();

        pathIds = new Set();
        if (batch.length > 0) {
          const matches = await Page.find({ $and: [baseFilter, { _id: { $in: batch.map((page) => page._id) } }, { path: { $regex: keyword } }] })
            .select('_id')
            .read('primary')
            .maxTimeMS(remainingMs())
            .lean()
            .exec();
          pathIds = new Set(matches.map((page) => page._id.toString()));
        }

        const revisionIds = batch.flatMap((page) =>
          !pathIds.has(page._id.toString()) && page.contentType !== 'artifact' && isObjectIdValue(page.revision) ? [page.revision] : [],
        );
        revisions = new Map();
        if (revisionIds.length > 0) {
          const rows = await Revision.find({ _id: { $in: revisionIds }, body: { $regex: keyword } })
            .select('_id page authorizationStage')
            .read('primary')
            .maxTimeMS(remainingMs())
            .lean()
            .exec();
          revisions = new Map(rows.map((row) => [row._id.toString(), row]));
        }
      } catch (err) {
        if (isTimeLimit(err) && consumed) return done(consumed);
        throw err;
      }

      for (const page of batch) {
        const id = page._id.toString();
        consumed = { updatedAt: page.updatedAt.toISOString(), id };
        position = { updatedAt: page.updatedAt, id };
        examined++;
        const row = isObjectIdValue(page.revision) ? revisions.get(page.revision.toString()) : undefined;
        if (!pathIds.has(id) && !(row && isCanonicalRevisionRow(row, id))) continue;
        hits.push({ id, path: page.path, updatedAt: consumed.updatedAt });
        if (hits.length === limit) return done(consumed);
      }

      if (batch.length < size) return done();
      if (examined >= TIME_SORT_CANDIDATE_CAP) return done(consumed);
    }
  }

  return {
    supportsAuthorizationFilter: true,

    async capabilities(): Promise<SearchDriverCapabilities> {
      return { timeSort: true, indexLagMs: 0 };
    },

    // Live-regex driver: nothing to index. Kept as resolved no-ops so the
    // page-saved hook can call them unconditionally without error.
    async index(_doc: SearchableDoc): Promise<void> {
      // no-op
    },
    async remove(_id: string): Promise<void> {
      // no-op
    },

    async query(q: SearchQuery): Promise<SearchHits> {
      if (q.sort === 'updatedAtDesc') return queryTimeSorted(q);
      const startedAt = Date.now();
      const keyword = keywordRegex(q.q);
      const limit = clampLimit(q.limit);
      const skip = pageToSkip(q.page, limit);

      const type = q.grants?.types && q.grants.types.length > 0 ? q.grants.types[0] : undefined;
      const scope = { keyword, viewer: q.viewer, authorization: q.authorization, type, pathPrefix: q.pathPrefix } as const;
      // Built before the empty-query shortcut so an unusable authorization
      // input is rejected the same way whatever the keyword.
      const pathFilter = buildPageFilter({ ...scope, matchPath: true });
      const bodyFilter = buildPageFilter({ ...scope, matchPath: false });

      // Empty / whitespace-only query: no hits (avoid a full scan).
      if (!keyword) {
        return { total: 0, hits: [], took: Date.now() - startedAt };
      }

      const window: Array<{ page: PageDoc; score: number }> = [];
      const readBatch = (filter: Record<string, unknown>, afterId: PageDoc['_id'] | null): Promise<PageDoc[]> =>
        Page.find(afterId ? { $and: [filter, { _id: { $gt: afterId } }] } : filter)
          .sort({ _id: 1 })
          .select('_id path revision')
          .limit(SEARCH_BATCH_SIZE)
          .lean()
          .exec();

      // PATH pass.
      let pathTotal = 0;
      for (let afterId: PageDoc['_id'] | null = null; ; ) {
        const batch = await readBatch(pathFilter, afterId);
        for (const page of batch) {
          if (pathTotal >= skip && window.length < limit) window.push({ page, score: 2 });
          pathTotal++;
        }
        if (batch.length < SEARCH_BATCH_SIZE) break;
        afterId = batch[batch.length - 1]._id;
      }

      // BODY pass. Path matches are excluded in the query itself so they are
      // never counted twice, and so are artifact pages (an artifact's body is
      // HTML, not prose); `$ne` also admits rows without `contentType`.
      // The Revision read stays directly in this loop: the revision-read
      // registry keys this site by its lexical position in `query`.
      const bodyCandidates = { $and: [bodyFilter, { path: { $not: keyword } }, { contentType: { $ne: 'artifact' } }] };
      const bodySkip = Math.max(0, skip - pathTotal);
      let bodyTotal = 0;
      for (let afterId: PageDoc['_id'] | null = null; ; ) {
        const batch = await readBatch(bodyCandidates, afterId);
        const revisionIds = batch.flatMap((page) => (page.revision ? [page.revision.toString()] : []));
        const matched = new Set<string>();
        if (revisionIds.length > 0) {
          const revisions = await Revision.find({ _id: { $in: revisionIds }, body: { $regex: keyword } })
            .select('_id')
            .lean()
            .exec();
          for (const rev of revisions) matched.add(rev._id.toString());
        }
        for (const page of batch) {
          if (!page.revision || !matched.has(page.revision.toString())) continue;
          if (bodyTotal >= bodySkip && window.length < limit) window.push({ page, score: 1 });
          bodyTotal++;
        }
        if (batch.length < SEARCH_BATCH_SIZE) break;
        afterId = batch[batch.length - 1]._id;
      }

      // Bodies are read only now, for the hits actually returned. One that has gone since the match keeps its hit
      // and loses only the snippet.
      const bodies = new Map<string, string>();
      const bodyHitIds = window.flatMap(({ page, score }) => (score === 1 && page.revision ? [page.revision.toString()] : []));
      if (bodyHitIds.length > 0) {
        const revisions = await Revision.find({ _id: { $in: bodyHitIds } })
          .select('_id body')
          .lean()
          .exec();
        for (const rev of revisions) bodies.set(rev._id.toString(), rev.body);
      }

      const hits: SearchHit[] = window.map(({ page, score }) => {
        const body = page.revision ? bodies.get(page.revision.toString()) : undefined;
        // Prefer a path snippet (the match is in the title); fall back to
        // the body for body-only hits.
        const snippet = buildSnippet(page.path, keyword) ?? (body ? buildSnippet(body, keyword) : undefined);
        return {
          id: page._id.toString(),
          path: page.path,
          score,
          ...(snippet ? { snippet } : {}),
        };
      });

      return { total: pathTotal + bodyTotal, hits, took: Date.now() - startedAt };
    },

    // rebuild intentionally omitted — there is no persistent index.
  };
}
