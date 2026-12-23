/**
 * RFC-0006 Phase 4 Batch 7 — `search` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/search.ts`. Single endpoint:
 *
 *   GET /search — full-text search over indexed pages
 *
 * Auth:
 *   - `/search` is a singleton literal path OUTSIDE the revision-owned
 *     `/pages/*` jwtAuth apply. This handler installs
 *     `createJwtAuth(crowi)` on the path itself — same single-route
 *     install pattern as `autocomplete`'s `/users/autocomplete`.
 *   - No other handler owns `/search`, so there is no risk of double-apply.
 *
 * Rate limiting:
 *   - None. The legacy `/api/search` had no `withRateLimit` wrapping —
 *     driver latency (Elasticsearch / Mongo regex) naturally throttles
 *     bursts and the RFC does not require an explicit budget here.
 *
 * Search backend availability (`isSearchAvailable`, shared with the
 * `/app/info` capability probe):
 *   - `crowi.getSearcher()` returns `null` when no `@crowi/plugin-search-*`
 *     is installed in the runner project, and a driver that does not declare
 *     `supportsAuthorizationFilter` cannot be trusted to filter hits or
 *     count totals by authorization. Both return 503 `SERVICE_UNAVAILABLE`
 *     with `feature: 'search'`, with distinct messages, before any
 *     authorization is resolved or the driver is queried.
 *
 * The `data[].snippet` field carries the driver-supplied highlight string
 * verbatim (typically with `<mark>` tokens). The handler does NOT escape
 * it; the web client is responsible for sanitising before HTML render.
 *
 * Authorization:
 *   - The driver receives the viewer and the authorization the request runs
 *     under (`SearchQuery.authorization`: the authority and the policy /
 *     claim sets `readSearchViewer` resolved together for the request), and
 *     applies it to both its hits and its `total`. There is no
 *     administrator exception.
 *   - SEC-SEARCH-DELEGATED defense-in-depth: the driver is a pluggable
 *     (possibly third-party) implementation, so this handler does not trust
 *     it blindly: `Page.findListByPageIds` is called with the requesting
 *     user's read viewer, which re-applies its read filter at the
 *     Mongo query level, so any hit the viewer isn't authorized to read
 *     is dropped before it reaches `data[]`.
 *   - feature-restricted-grant-share-banner §7 — grant is not the only
 *     dimension a stale/third-party-filtered index hit can leak: a
 *     soft-deleted / `wip` / `deprecated` / redirect-stub page can still
 *     be sitting in the index (reindex gaps, landing-order inversion — see
 *     `util/page-search-index.ts`). The hydration loop below re-checks
 *     `status` / `redirectTo` against the freshly-populated Mongo document
 *     for every hit, one-for-one with the boundary `visiblePageStatusOr`
 *     already enforces for list visibility — uniformly for admin and
 *     non-admin viewers alike (no admin bypass; `isGrantedFor`'s admin
 *     posture doesn't special-case status either). Grant itself is NOT
 *     re-checked in this loop — that's already the populate filter's job
 *     immediately above, so an in-loop `isGrantedFor` would be redundant.
 */
import { PAGE_OPERATION_REQUIREMENTS, type SearchHit as SearchHitResponse, searchPagesRoute } from '@crowi/api-contract';
import type { SearchDriver, SearchHits, SearchQuery } from '@crowi/plugin-api';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageDocument } from 'src/models/page';
import type { SearchQuerySource } from 'src/models/search-query-record';
import { compareSearchAuthorization } from 'src/service/page-access/cutover-compare';
import { projectViewerCallerAccess, readSearchViewer, readViewer } from 'src/service/page-authorization-read';
import { recordSearch } from 'src/service/search-miss-recording';
import { PAGE_LIST_PAGE_SELECT } from 'src/util/page-list-projection';
import { pageToListRowResponse, populatePageRelationData } from 'src/util/page-response';
import { isDraftHiddenFrom } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';
import { callerCredentialOf } from './_helpers/caller-credential';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:search');

/**
 * 503 envelope returned when `crowi.getSearcher()` is `null`. Message
 * literal preserved verbatim from the ts-rest era so any client
 * pattern-matching on it (we know of none, but the legacy parity
 * promise covers it) keeps working.
 */
const SEARCH_UNAVAILABLE_BODY = {
  error: {
    code: 'SERVICE_UNAVAILABLE' as const,
    feature: 'search',
    message: 'No search driver registered. Install a @crowi/plugin-search-* package in the runner project to enable search.',
  },
};

/** 503 envelope for a registered driver that cannot apply the authorization filter. */
const SEARCH_AUTHORIZATION_UNSUPPORTED_BODY = {
  error: {
    code: 'SERVICE_UNAVAILABLE' as const,
    feature: 'search',
    message: 'The registered search driver does not support authorization filtering. Update the search plugin to enable search.',
  },
};

/** The one gate for running a search, also read by the `/app/info` capability probe. Memory only. */
export const isSearchAvailable = (searcher: SearchDriver | null | undefined): searcher is SearchDriver =>
  searcher != null && searcher.supportsAuthorizationFilter === true;

/** The kind of client a search came from, as far as the server can tell. */
export const resolveSearchSource = (c: Context<CrowiHonoBindings>): SearchQuerySource => {
  if (c.get('dispatchAuth')) return 'mcp';
  if (c.get('authContext').kind === 'web') return 'web';
  if (c.req.header('user-agent')?.startsWith('crowi-cli/')) return 'cli';
  return 'api';
};

export const registerSearchRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const Page = crowi.model('Page');
  const Bookmark = crowi.model('Bookmark');

  // `/search` is OUTSIDE the revision-owned `/pages/*` apply — install
  // jwtAuth on the singleton path here. No other handler owns
  // `/search`, so this is a single-route install with no double-apply
  // risk.
  app.use('/search', createJwtAuth(crowi));

  // RFC-0010 — search is a page read.
  applyScope(app, searchPagesRoute, PAGE_OPERATION_REQUIREMENTS.readContent.scope);

  return app.openapi(searchPagesRoute, async (c) => {
    const user = c.get('user');
    const { q, tree, type, page, limit, preview } = c.req.valid('query');

    debug('searchPages called with:', { q, tree, type, page, limit, userId: user._id.toString() });

    const search = crowi.getSearcher();
    if (!search) {
      return c.json(SEARCH_UNAVAILABLE_BODY, 503);
    }
    if (!isSearchAvailable(search)) {
      return c.json(SEARCH_AUTHORIZATION_UNSUPPORTED_BODY, 503);
    }

    // Fire and forget: the response never waits for the record, and `recordSearch` cannot reject.
    // Tracked only so that shutdown (and the test harness) can drain the write.
    const record = (resultCount: number) =>
      crowi.trackSideEffect(recordSearch(crowi, { query: q, resultCount, source: resolveSearchSource(c), preview, page, tree, type }));

    try {
      // Resolved once and carried with the request: the driver filters under the
      // authority the sets were resolved for, never one re-read afterwards.
      const searchViewer = await readSearchViewer(crowi, user._id, 'read', { lifecycle: 'any' });
      const { authorization, authority } = searchViewer;
      const searchQuery: SearchQuery = {
        q,
        page,
        limit,
        ...(tree ? { pathPrefix: tree } : {}),
        viewer: {
          id: user._id.toString(),
          username: user.username,
        },
        authorization: { level: 'read', authority, ...authorization },
        ...(type ? { grants: { types: [type] } } : {}),
      };

      const driverResult: SearchHits = await search.query(searchQuery);
      const { total, hits, took } = driverResult;
      // While the cutover compares: the same query once more under this request's model sets, reported only.
      if (searchViewer.shadow) {
        await compareSearchAuthorization(crowi, {
          driver: search,
          query: searchQuery,
          legacyResult: driverResult,
          actorId: user._id,
          legacyFilter: searchViewer.viewer.readFilter,
          shadowViewer: searchViewer.shadow.viewer,
          shadowAuthorization: searchViewer.shadow.authorization,
        });
      }

      // Fast path: nothing to populate. Skipping the Mongo round-trip
      // matters for "no hits" queries which are the common case for
      // typo'd / mid-typing search input.
      if (hits.length === 0) {
        record(total);
        return c.json(
          {
            meta: {
              ...(took !== undefined ? { took } : {}),
              total,
              results: 0,
            },
            data: [],
          },
          200,
        );
      }

      const objectIds = hits.map((hit) => new Types.ObjectId(hit.id));

      // Run the two Mongo joins in parallel: Page populate (creator +
      // revision.author) and bulk bookmark counts. Both are bounded by
      // `limit` (max 100) so the parallel work is small.
      //
      // `findListByPageIds` is given the caller's read viewer so it
      // re-applies the read filter (SEC-SEARCH-DELEGATED
      // defense-in-depth): the driver should already have filtered by
      // grant, but a stale index or a third-party driver's filtering bug
      // can outrun it — the API boundary re-checks rather than trusting
      // the driver's hits unconditionally. The viewer admits every status a
      // reader can reach; the status filter below narrows that to what a
      // search result may show.
      // Built on the search viewer's snapshot when that is a model one, so the request resolves the actor once.
      const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'any' }, searchViewer.viewer);
      // The re-check runs under the authority the driver filtered with; a process authority never moves mid-request.
      if (viewer.authority !== authority) return c.json(INTERNAL_ERROR_BODY, 500);
      const [pages, bookmarkCounts] = await Promise.all([
        Page.findListByPageIds(objectIds, { limit: hits.length, select: PAGE_LIST_PAGE_SELECT }, viewer) as Promise<PageDocument[]>,
        Bookmark.getCountsByPageIds(objectIds),
      ]);

      const pageById = new Map<string, PageDocument>();
      for (const p of pages) {
        pageById.set(p._id.toString(), p);
      }

      const authorizedHits: { hit: (typeof hits)[number]; page: PageDocument }[] = [];
      for (const hit of hits) {
        const populated = pageById.get(hit.id);
        // Drop hits whose Page document didn't come back from
        // `findListByPageIds` — either it no longer exists (e.g.
        // concurrently deleted between the index hit and the populate
        // query) or the viewer isn't authorized to see it (grant
        // re-filter above). Both cases fall through the same `pageById`
        // lookup, keeping `data` consistent with `meta.results`.
        if (!populated) continue;
        // Redirect stub — a different document left behind by a rename;
        // the indexer excludes these (`shouldIndex`), so a hit here is
        // always stale index garbage regardless of viewer.
        if (populated.redirectTo != null) continue;
        // Same status boundary as `visiblePageStatusOr` (list visibility):
        // published / legacy-null always visible, a draft only to its own
        // creator. `deleted` (and any other status) falls outside this and
        // is dropped — soft-deleted pages must never surface in search
        // results even if a reindex gap left them in the index.
        const isVisibleByStatus = populated.isDraft() ? !isDraftHiddenFrom(populated, user) : populated.isPublished();
        if (!isVisibleByStatus) continue;
        authorizedHits.push({ hit, page: populated });
      }

      // F-2/D-2 — one batched enrichment call for the fully authorized set,
      // AFTER grant/status re-filtering, never per-hit. `enrichedPages`
      // mirrors `authorizedHits` 1:1 in order (populatePageRelationData's
      // contract), so a positional zip here is safe — it is the SAME array
      // re-derived, not two independently sourced arrays being paired up.
      const enrichedPages = await populatePageRelationData(
        crowi,
        authorizedHits.map(({ page }) => page),
        user,
      );
      // Projected with the hydration viewer, on the hits it returned; a null never drops a hit nor counts as dropped.
      const accessById = await projectViewerCallerAccess(
        crowi,
        viewer,
        authorizedHits.map(({ page }) => page),
        callerCredentialOf(c),
      );
      const data: SearchHitResponse[] = authorizedHits.map(({ hit, page }, i) => ({
        pageId: hit.id,
        path: hit.path,
        score: hit.score,
        snippet: hit.snippet,
        bookmarkCount: bookmarkCounts.get(hit.id) ?? 0,
        page: pageToListRowResponse(enrichedPages[i], accessById.get(page._id.toHexString()) ?? null),
      }));

      // `total` is the driver's count under the authorization filter. The
      // hits this page dropped at hydration are subtracted so `data: []`
      // never pairs with a positive total for this page (a private-page
      // existence oracle, CROWI-SEC-REVIEW-003). Hits outside this page are
      // never hydrated, so the total can still be off: a stale index
      // (missed or failed reindex, concurrent writes, a page in an access
      // transition) over- or under-counts until a rebuild after writes
      // settle, and a page whose stored read evidence is malformed by a
      // direct DB edit or import still counts until an administrator repairs
      // the page or its authorization data.
      const dropped = hits.length - data.length;
      const visibleTotal = Math.max(0, total - dropped);
      record(visibleTotal);
      return c.json(
        {
          meta: {
            ...(took !== undefined ? { took } : {}),
            total: visibleTotal,
            results: data.length,
          },
          data,
        },
        200,
      );
    } catch (err) {
      const error = err as Error;
      debug('Search request failed:', error.message);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
