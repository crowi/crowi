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
 * Query strategy: two passes over the authorized candidate pages, each read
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

import type { PluginContext, SearchableDoc, SearchDriver, SearchHit, SearchHits, SearchQuery } from '@crowi/plugin-api';

import { buildPageFilter, clampLimit, keywordRegex, pageToSkip } from './query-builder';

/**
 * Pages read per keyset batch. Bounds the Page / Revision documents held at
 * once; it is not a limit on how many pages are searched or counted.
 */
export const SEARCH_BATCH_SIZE = 5000;

/** Characters of context to include on each side of a snippet match. */
const SNIPPET_RADIUS = 60;

interface PageDoc {
  _id: { toString(): string };
  path: string;
  revision?: { toString(): string } | null;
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
        };
      };
    };
  };
}

interface RevisionModelLike {
  find(filter: Record<string, unknown>): {
    select(projection: string): {
      lean(): { exec(): Promise<Array<{ _id: { toString(): string }; body: string }>> };
    };
  };
}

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

  return {
    supportsAuthorizationFilter: true,

    // Live-regex driver: nothing to index. Kept as resolved no-ops so the
    // page-saved hook can call them unconditionally without error.
    async index(_doc: SearchableDoc): Promise<void> {
      // no-op
    },
    async remove(_id: string): Promise<void> {
      // no-op
    },

    async query(q: SearchQuery): Promise<SearchHits> {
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
