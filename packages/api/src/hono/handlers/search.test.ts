import { Types } from 'mongoose';
import request from 'supertest';
import type { SearchDriver, SearchHits, SearchQuery, SearchableDoc } from '@crowi/plugin-api';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { app, crowi, responseBarrier } from 'src/test/setup';
import { authHeaders, createTestUser, createPageViaApi } from 'src/test/test-helpers';
import { SEARCH_RECORDING_ENABLED_KEY } from 'src/service/search-miss-recording';
import { createJwtUtil } from 'src/util/jwt';
import * as readAdapter from 'src/service/page-authorization-read';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as pageResponse from 'src/util/page-response';

/**
 * Compact wrapper for the `GET /api/search` request shape used in every
 * scenario below. Auth-less calls pass `null` for the token; query params
 * default to empty so 401 / validation tests can omit them.
 */
const search = (token: string | null, query: Record<string, string | number> = {}) => {
  const req = request(app).get('/api/search');
  if (token !== null) req.set(authHeaders(token));
  return req.query(query);
};

interface MockDriver extends SearchDriver {
  lastQuery: SearchQuery | null;
  nextResult: SearchHits;
}

const buildMockDriver = (initial: SearchHits = { total: 0, hits: [] }): MockDriver => {
  const driver: MockDriver = {
    supportsAuthorizationFilter: true,
    lastQuery: null,
    nextResult: initial,
    async index(_doc: SearchableDoc) {
      // no-op
    },
    async remove(_id: string) {
      // no-op
    },
    async query(q: SearchQuery): Promise<SearchHits> {
      driver.lastQuery = q;
      return driver.nextResult;
    },
  };
  return driver;
};

/**
 * Swap the active search driver for the duration of the test. The test
 * harness boots Crowi with no crowi.config.json (so `active.search` is
 * null by default); we mutate the registry slot in place and restore it
 * afterwards so other test files see no leakage.
 */
const withMockDriver = async (driver: SearchDriver | null, fn: () => Promise<void>) => {
  if (!crowi.pluginRegistries) {
    throw new Error('pluginRegistries not initialized — Crowi.init() must run first');
  }
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
};

describe('Routes /api/search (Hono)', () => {
  const PATH_PREFIX = '/hono-search-test/';
  let accessToken: string;
  let userId: string;
  let username: string;

  beforeAll(async () => {
    const owner = await createTestUser({
      name: 'Search Test',
      username: 'searchTester',
      email: 'search-tester@example.com',
    });
    accessToken = owner.accessToken;
    userId = owner.user._id.toString();
    username = owner.user.username;
  });

  afterEach(async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const Bookmark = crowi.model('Bookmark');
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    const pages = await Page.find(filter).select('_id').lean();
    const pageIds = pages.map((p: { _id: unknown }) => p._id);
    await Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter), Bookmark.deleteMany({ page: { $in: pageIds } })]);
  });

  describe('Authentication / validation', () => {
    it('returns 401 without auth', async () => {
      const res = await search(null, { q: 'foo' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when q is empty', async () => {
      await withMockDriver(buildMockDriver(), async () => {
        const res = await search(accessToken, { q: '' });
        expect(res.status).toBe(400);
      });
    });

    it('returns 400 when type is an invalid enum value', async () => {
      await withMockDriver(buildMockDriver(), async () => {
        const res = await search(accessToken, { q: 'foo', type: 'all' });
        expect(res.status).toBe(400);
      });
    });
  });

  describe('Search disabled (no driver registered)', () => {
    it('returns 503 SERVICE_UNAVAILABLE with feature=search', async () => {
      await withMockDriver(null, async () => {
        const res = await search(accessToken, { q: 'foo' });
        expect(res.status).toBe(503);
        expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
        expect(res.body.error.feature).toBe('search');
        expect(typeof res.body.error.message).toBe('string');
      });
    });
  });

  describe('Driver query forwarding', () => {
    it('forwards q / page / limit / pathPrefix and viewer to driver.query', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}forward`, '# forwarded');
      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: page._id, path: page.path, snippet: '<mark>foo</mark> bar', score: 1.5 }],
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'foo', tree: '/team/eng/', page: 2, limit: 10 });

        expect(res.status).toBe(200);
        expect(driver.lastQuery).not.toBeNull();
        expect(driver.lastQuery?.q).toBe('foo');
        expect(driver.lastQuery?.pathPrefix).toBe('/team/eng/');
        expect(driver.lastQuery?.page).toBe(2);
        expect(driver.lastQuery?.limit).toBe(10);
        expect(driver.lastQuery?.viewer).toEqual({ id: userId, username });
        expect(driver.lastQuery?.grants).toBeUndefined();
      });
    });

    it('uses defaults page=1 / limit=50 when page/limit are omitted', async () => {
      const driver = buildMockDriver();
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'foo' });
        expect(res.status).toBe(200);
        expect(driver.lastQuery?.page).toBe(1);
        expect(driver.lastQuery?.limit).toBe(50);
      });
    });

    it.each(['portal', 'public', 'user'] as const)('forwards type=%s as grants.types: [type]', async (type) => {
      const driver = buildMockDriver();
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'foo', type });
        expect(res.status).toBe(200);
        expect(driver.lastQuery?.grants).toEqual({ types: [type] });
      });
    });
  });

  describe('Successful response shape', () => {
    it('populates Page (path, creator) and joins Bookmark counts', async () => {
      const Bookmark = crowi.model('Bookmark');
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}hit-1`, '# hit');
      // Add a bookmark so the bulk count returns 1 for this page.
      const addRes = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(addRes.status).toBe(200);
      const expectedCount = await Bookmark.countByPageId(page._id);

      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: page._id, path: page.path, snippet: '<mark>hit</mark>', score: 2.0 }],
        took: 17,
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'hit' });

        expect(res.status).toBe(200);
        expect(res.body.meta.total).toBe(1);
        expect(res.body.meta.results).toBe(1);
        expect(res.body.meta.took).toBe(17);
        expect(res.body.data).toHaveLength(1);

        const hit = res.body.data[0];
        expect(hit.pageId).toBe(page._id);
        expect(hit.path).toBe(page.path);
        expect(hit.score).toBe(2.0);
        // Snippet is forwarded verbatim — no escaping.
        expect(hit.snippet).toBe('<mark>hit</mark>');
        expect(hit.bookmarkCount).toBe(expectedCount);
        expect(hit.page._id).toBe(page._id);
        expect(hit.page.path).toBe(page.path);
        expect(hit.page.creator).not.toBeNull();
        expect(hit.page.creator.username).toBe(username);
      });
    });

    it('keeps the creator and the deleted last updater apart: the updater is returned as the blank deleted user with its real id', async () => {
      const User = crowi.model('User');
      const gone = await createTestUser({ name: 'Search Gone', username: 'searchGone', email: 'search-gone@example.com' });
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}hit-deleted-updater`, '# hit');
      await crowi.model('Page').updateOne({ _id: page._id }, { $set: { lastUpdateUser: gone.user._id } });
      await User.collection.updateOne({ _id: gone.user._id }, { $set: { status: User.STATUS_DELETED } });

      const driver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path, snippet: 'hit', score: 1.0 }] });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'hit' });

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].page.creator.username).toBe(username);
        expect(res.body.data[0].page.lastUpdateUser).toMatchObject({ _id: String(gone.user._id), name: '', username: '', deleted: true });
      });
    });

    it('AC-SC-6: the nested Page surfaces the artifact hint (RFC-0020 §1)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}hit-artifact`, '<html></html>');
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: page._id }, { $set: { contentType: 'artifact' } });

      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: page._id, path: page.path, snippet: 'hit', score: 1.0 }],
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'hit' });
        expect(res.status).toBe(200);
        expect(res.body.data[0].page.contentType).toBe('artifact');
      });
    });

    // AC-4/D-2 — the authorized hit set is enriched in ONE batched call
    // (F-2), and each hit carries its own real likerCount/isLiked.
    it('AC-4: batch-enriches authorized hits with real likerCount/isLiked, in one call', async () => {
      const pageA = await createPageViaApi(accessToken, `${PATH_PREFIX}enriched-a`, '# a');
      const pageB = await createPageViaApi(accessToken, `${PATH_PREFIX}enriched-b`, '# b');
      const Like = crowi.model('Like');
      await Like.add(new Types.ObjectId(pageA._id), new Types.ObjectId(userId));

      const driver = buildMockDriver({
        total: 2,
        hits: [
          { id: pageA._id, path: pageA.path },
          { id: pageB._id, path: pageB.path },
        ],
      });

      const populatePageRelationDataSpy = jest.spyOn(pageResponse, 'populatePageRelationData');
      try {
        await withMockDriver(driver, async () => {
          const res = await search(accessToken, { q: 'enriched' });
          expect(res.status).toBe(200);
          expect(populatePageRelationDataSpy).toHaveBeenCalledTimes(1);

          const byId = new Map<string, { likerCount: number; isLiked: boolean }>(
            res.body.data.map((d: { pageId: string; page: { likerCount: number; isLiked: boolean } }) => [d.pageId, d.page]),
          );
          expect(byId.get(pageA._id)?.likerCount).toBe(1);
          expect(byId.get(pageA._id)?.isLiked).toBe(true);
          expect(byId.get(pageB._id)?.likerCount).toBe(0);
          expect(byId.get(pageB._id)?.isLiked).toBe(false);
        });
      } finally {
        populatePageRelationDataSpy.mockRestore();
      }
    });

    it('returns an empty data array (and skips Mongo) when the driver yields no hits', async () => {
      const driver = buildMockDriver({ total: 0, hits: [], took: 3 });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'no-match' });
        expect(res.status).toBe(200);
        expect(res.body.meta.total).toBe(0);
        expect(res.body.meta.results).toBe(0);
        expect(res.body.meta.took).toBe(3);
        expect(res.body.data).toEqual([]);
      });
    });

    it('drops hits whose Page document is missing (e.g. deleted between index and populate)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}hit-real`, '# real');
      const driver = buildMockDriver({
        total: 2,
        hits: [
          { id: page._id, path: page.path },
          // 24-hex but no matching Page doc
          { id: '0123456789abcdef01234567', path: '/missing' },
        ],
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'real' });
        expect(res.status).toBe(200);
        // total subtracts dropped hits (CROWI-SEC-REVIEW-003): the missing
        // doc was dropped, so the reported total shrinks with it.
        expect(res.body.meta.total).toBe(1);
        expect(res.body.meta.results).toBe(1);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].pageId).toBe(page._id);
      });
    });

    it('returns 500 INTERNAL_ERROR when the driver throws', async () => {
      const driver: SearchDriver = {
        supportsAuthorizationFilter: true,
        async index() {},
        async remove() {},
        async query() {
          throw new Error('boom');
        },
      };
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'foo' });
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
      });
    });
  });

  describe('L-4 のSEC-SEARCH-DELEGATED、post-filter、順序・total補正', () => {
    describe('keeps readable live hits in driver order and drops marked, creator-less, trashed and malformed ones, adjusting total by the dropped count', () => {
      it('L-4 のSEC-SEARCH-DELEGATED、post-filter、順序・total補正', async () => {
        const Page = crowi.model('Page');
        const insert = async (slug: string, fields: Record<string, unknown>) => {
          const _id = new Types.ObjectId();
          await Page.collection.insertOne({ _id, path: `${PATH_PREFIX}l4-${slug}`, status: 'published', grant: 1, redirectTo: null, ...fields });
          return { id: _id.toString(), path: `${PATH_PREFIX}l4-${slug}` };
        };
        const second = await insert('second', {});
        const marked = await insert('marked', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
        const creatorless = await insert('creatorless', { grant: 3, grantedUsers: [] });
        const trashed = await insert('trashed', { status: 'deleted' });
        const unknownStatus = await insert('unknown', { status: 'archived' });
        const first = await insert('first', {});
        const hits = [first, marked, creatorless, trashed, unknownStatus, second].map((page) => ({ id: page.id, path: page.path }));

        const driver = buildMockDriver({ total: 40, hits });
        await withMockDriver(driver, async () => {
          const res = await search(accessToken, { q: 'l4' });
          expect(res.status).toBe(200);
          expect(res.body.data.map((hit: { path: string }) => hit.path)).toEqual([first.path, second.path]);
          expect(res.body.meta.results).toBe(2);
          expect(res.body.meta.total).toBe(40 - (hits.length - 2));
        });
      });
    });

    describe('resolves the read viewer once, under the any lifecycle, and keeps the driver total when no hit came back', () => {
      it('L-4 のSEC-SEARCH-DELEGATED、post-filter、順序・total補正', async () => {
        const readAdapter = await import('src/service/page-authorization-read');
        const resolve = jest.spyOn(readAdapter, 'readViewer');
        const page = await createPageViaApi(accessToken, `${PATH_PREFIX}l4-once`, '# once');
        await withMockDriver(buildMockDriver({ total: 3, hits: [{ id: page._id, path: page.path }] }), async () => {
          expect((await search(accessToken, { q: 'once' })).status).toBe(200);
        });
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(resolve.mock.calls[0].slice(2, 4)).toEqual(['read', { lifecycle: 'any' }]);
        resolve.mockRestore();

        await withMockDriver(buildMockDriver({ total: 7, hits: [] }), async () => {
          const res = await search(accessToken, { q: 'nothing' });
          expect(res.body.meta.total).toBe(7);
        });
      });
    });
  });

  describe('D-1 search authorization input', () => {
    it('D-1のread・any・authority・全集合の転送、isAdminとMongo predicate不在', async () => {
      const resolve = jest.spyOn(readAdapter, 'readSearchViewer');
      try {
        const driver = buildMockDriver();
        await withMockDriver(driver, async () => {
          expect((await search(accessToken, { q: 'forward-auth' })).status).toBe(200);
        });
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(String(resolve.mock.calls[0][1])).toBe(userId);
        expect(resolve.mock.calls[0].slice(2)).toEqual(['read', { lifecycle: 'any' }]);
        const { authorization } = await resolve.mock.results[0].value;
        expect(driver.lastQuery?.authorization).toEqual({ level: 'read', authority: 'legacy', ...authorization });
        // The viewer is the identity only: no admin flag, and no Mongo predicate reaches the plugin.
        expect(driver.lastQuery?.viewer).toEqual({ id: userId, username });
        const wire = JSON.stringify(driver.lastQuery);
        expect(wire).not.toContain('isAdmin');
        expect(wire).not.toContain('readFilter');
        expect(wire).not.toContain('$and');
        expect(wire).not.toContain('$or');

        // The full sets are forwarded untouched under the authority the request runs with.
        const allowedPolicyIds = Array.from({ length: 2049 }, () => new Types.ObjectId().toString());
        const allowedClaims = Array.from({ length: 513 }, () => ({ pageId: new Types.ObjectId().toString(), policyId: new Types.ObjectId().toString() }));
        resolve.mockResolvedValueOnce({
          viewer: { id: new Types.ObjectId(userId), readFilter: {}, authority: 'model' },
          authorization: { allowedPolicyIds, allowedClaims, modelState: 'ready' },
          authority: 'model',
        });
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const modelDriver = buildMockDriver();
        await withMockDriver(modelDriver, async () => {
          expect((await search(accessToken, { q: 'forward-model' })).status).toBe(200);
        });
        expect(modelDriver.lastQuery?.authorization).toEqual({ level: 'read', authority: 'model', allowedPolicyIds, allowedClaims, modelState: 'ready' });
      } finally {
        setRequestAuthorityForTests(crowi, null);
        resolve.mockRestore();
      }
    });
  });

  describe('D-5 no administrator exception', () => {
    it('D-5の管理者について読める/読めないPage、driver入力と最終応答', async () => {
      const admin = await createTestUser({ name: 'Search D5 Admin', username: 'searchD5Admin', email: 'search-d5-admin@example.com', admin: true });
      const plain = await createTestUser({ name: 'Search D5 Plain', username: 'searchD5Plain', email: 'search-d5-plain@example.com' });
      const other = await createTestUser({ name: 'Search D5 Other', username: 'searchD5Other', email: 'search-d5-other@example.com' });
      const publicPage = await createPageViaApi(other.accessToken, `${PATH_PREFIX}d5-public`, '# d5');
      const othersPrivate = await createPageViaApi(other.accessToken, `${PATH_PREFIX}d5-others-private`, '# d5', 4);
      const ownPrivate = await createPageViaApi(admin.accessToken, `${PATH_PREFIX}d5-own-private`, '# d5', 4);
      const hits = [publicPage, othersPrivate, ownPrivate].map((page) => ({ id: page._id, path: page.path }));

      const asAdmin = buildMockDriver({ total: 3, hits });
      await withMockDriver(asAdmin, async () => {
        const res = await search(admin.accessToken, { q: 'd5' });
        expect(res.status).toBe(200);
        expect(res.body.data.map((d: { pageId: string }) => d.pageId)).toEqual([publicPage._id, ownPrivate._id]);
        expect(res.body.meta.total).toBe(2);
      });
      const asPlain = buildMockDriver({ total: 3, hits });
      await withMockDriver(asPlain, async () => {
        expect((await search(plain.accessToken, { q: 'd5' })).status).toBe(200);
      });
      // The administrator's driver input has the same shape as anyone else's: identity plus the same kind of authorization.
      expect(asAdmin.lastQuery?.viewer).toEqual({ id: admin.user._id.toString(), username: admin.user.username });
      expect(Object.keys(asAdmin.lastQuery?.viewer ?? {}).sort()).toEqual(Object.keys(asPlain.lastQuery?.viewer ?? {}).sort());
      expect(asAdmin.lastQuery?.authorization?.authority).toBe('legacy');
      expect(Object.keys(asAdmin.lastQuery?.authorization ?? {}).sort()).toEqual(Object.keys(asPlain.lastQuery?.authorization ?? {}).sort());
    });
  });

  describe('D-6 search gate and failure mapping', () => {
    it('D-6 の driver不在/未設定/falseで503と未登録/非対応 message の区別、trueは検索可能、code/feature維持、adapter/query未呼出、legacy unavailableは検索継続、model throwは500', async () => {
      const resolve = jest.spyOn(readAdapter, 'readSearchViewer');
      try {
        const res503 = async (driver: SearchDriver | null) => {
          let res: request.Response | undefined;
          await withMockDriver(driver, async () => {
            res = await search(accessToken, { q: 'gate' });
          });
          return res as request.Response;
        };

        const absent = await res503(null);
        expect(absent.status).toBe(503);
        expect(absent.body.error).toEqual({
          code: 'SERVICE_UNAVAILABLE',
          feature: 'search',
          message: 'No search driver registered. Install a @crowi/plugin-search-* package in the runner project to enable search.',
        });

        for (const supportsAuthorizationFilter of [undefined, false]) {
          const driver = buildMockDriver();
          const query = jest.spyOn(driver, 'query');
          if (supportsAuthorizationFilter === undefined) delete (driver as Partial<MockDriver>).supportsAuthorizationFilter;
          else driver.supportsAuthorizationFilter = false;
          const res = await res503(driver);
          expect(res.status).toBe(503);
          expect(res.body.error).toEqual({
            code: 'SERVICE_UNAVAILABLE',
            feature: 'search',
            message: 'The registered search driver does not support authorization filtering. Update the search plugin to enable search.',
          });
          expect(query).not.toHaveBeenCalled();
        }
        expect(resolve).not.toHaveBeenCalled();

        expect((await res503(buildMockDriver())).status).toBe(200);
        expect(resolve).toHaveBeenCalledTimes(1);

        // legacy + unavailable model sets: a normal degraded search.
        resolve.mockResolvedValueOnce({
          viewer: { id: new Types.ObjectId(userId), readFilter: {}, authority: 'legacy' },
          authorization: { allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' },
          authority: 'legacy',
        });
        const degraded = buildMockDriver();
        expect((await res503(degraded)).status).toBe(200);
        expect(degraded.lastQuery?.authorization).toEqual({
          level: 'read',
          authority: 'legacy',
          allowedPolicyIds: [],
          allowedClaims: [],
          modelState: 'unavailable',
        });

        // model authority: an adapter failure is a 500 before the driver runs.
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        resolve.mockRejectedValueOnce(Object.assign(new Error('authority unavailable'), { code: 'authority-unavailable' }));
        const failing = buildMockDriver();
        const failingQuery = jest.spyOn(failing, 'query');
        const failed = await res503(failing);
        expect(failed.status).toBe(500);
        expect(failed.body.error.code).toBe('INTERNAL_ERROR');
        expect(failingQuery).not.toHaveBeenCalled();
      } finally {
        setRequestAuthorityForTests(crowi, null);
        resolve.mockRestore();
      }
    });
  });

  describe('D-3 total contract', () => {
    it('T-1のtotal0、T-2の範囲外total>0、T-3の脱落0/一部/全部/clamp、T-4のページ外stale件数と S-2 の marker、T-5の不正read evidenceをleaf 3のhydrationで除外し取得ページ分だけ補正', async () => {
      const Page = crowi.model('Page');
      const hydrate = jest.spyOn(Page, 'findListByPageIds');
      const run = async (result: SearchHits) => {
        let res: request.Response | undefined;
        await withMockDriver(buildMockDriver(result), async () => {
          res = await search(accessToken, { q: 'totals' });
        });
        expect((res as request.Response).status).toBe(200);
        return (res as request.Response).body as { meta: { total: number; results: number }; data: { pageId: string }[] };
      };
      try {
        // T-1: nothing matched, no hydration query.
        expect(await run({ total: 0, hits: [] })).toMatchObject({ meta: { total: 0, results: 0 }, data: [] });
        expect(hydrate).not.toHaveBeenCalled();
        // T-2: a page past the end keeps the positive total.
        expect(await run({ total: 5, hits: [] })).toMatchObject({ meta: { total: 5, results: 0 }, data: [] });
        expect(hydrate).not.toHaveBeenCalled();

        const readable = await createPageViaApi(accessToken, `${PATH_PREFIX}totals-a`, '# totals');
        const readable2 = await createPageViaApi(accessToken, `${PATH_PREFIX}totals-b`, '# totals');
        const missing = { id: new Types.ObjectId().toString(), path: '/missing' };
        const missing2 = { id: new Types.ObjectId().toString(), path: '/missing-2' };
        const hitOf = (page: { _id: string; path: string }) => ({ id: page._id, path: page.path });

        // T-3: none / some / all dropped, and the clamp at 0.
        expect((await run({ total: 10, hits: [hitOf(readable), hitOf(readable2)] })).meta).toEqual({ total: 10, results: 2 });
        expect((await run({ total: 10, hits: [hitOf(readable), missing] })).meta).toEqual({ total: 9, results: 1 });
        expect((await run({ total: 10, hits: [missing, missing2] })).meta).toEqual({ total: 8, results: 0 });
        expect((await run({ total: 1, hits: [missing, missing2] })).meta).toEqual({ total: 0, results: 0 });

        // T-4 / S-2: a marked page on this page is dropped and subtracted; stale documents outside the page stay in the total.
        const marked = await createPageViaApi(accessToken, `${PATH_PREFIX}totals-marked`, '# totals');
        await Page.collection.updateOne(
          { _id: new Types.ObjectId(marked._id) },
          { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } } },
        );
        const stale = await run({ total: 30, hits: [hitOf(readable), hitOf(marked)] });
        expect(stale.data.map((d) => d.pageId)).toEqual([readable._id]);
        expect(stale.meta).toEqual({ total: 29, results: 1 });

        // T-5: malformed read evidence (a restricted Page with no creator that lists the viewer) is removed by the
        // hydration and corrected for this page only.
        const creatorless = new Types.ObjectId();
        await Page.collection.insertOne({
          _id: creatorless,
          path: `${PATH_PREFIX}totals-creatorless`,
          status: 'published',
          grant: 3,
          grantedUsers: [new Types.ObjectId(userId)],
          redirectTo: null,
        });
        const invalid = await run({ total: 12, hits: [{ id: creatorless.toString(), path: `${PATH_PREFIX}totals-creatorless` }, hitOf(readable)] });
        expect(invalid.data.map((d) => d.pageId)).toEqual([readable._id]);
        expect(invalid.meta).toEqual({ total: 11, results: 1 });
      } finally {
        hydrate.mockRestore();
      }
    });
  });

  describe('H-1 separate viewers', () => {
    it('H-1の別viewer、L-4の既存SEC-SEARCH-DELEGATED・後置きfilter・並び回帰', async () => {
      const readViewerSpy = jest.spyOn(readAdapter, 'readViewer');
      const searchViewerSpy = jest.spyOn(readAdapter, 'readSearchViewer');
      const hydrate = jest.spyOn(crowi.model('Page'), 'findListByPageIds');
      try {
        const owner = await createTestUser({ name: 'Search H1 Owner', username: 'searchH1Owner', email: 'search-h1-owner@example.com' });
        const second = await createPageViaApi(accessToken, `${PATH_PREFIX}h1-second`, '# h1');
        const hidden = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}h1-hidden`, '# h1', 4);
        const first = await createPageViaApi(accessToken, `${PATH_PREFIX}h1-first`, '# h1');
        const hits = [first, hidden, second].map((page) => ({ id: page._id, path: page.path }));
        await withMockDriver(buildMockDriver({ total: 3, hits }), async () => {
          const res = await search(accessToken, { q: 'h1' });
          expect(res.status).toBe(200);
          // Driver order kept, the ungranted hit dropped after the fact, the total corrected by one.
          expect(res.body.data.map((d: { pageId: string }) => d.pageId)).toEqual([first._id, second._id]);
          expect(res.body.meta).toMatchObject({ total: 2, results: 2 });
        });
        // Two separate resolutions: the hydration viewer comes from readViewer, never from the search adapter.
        expect(readViewerSpy).toHaveBeenCalledTimes(1);
        expect(searchViewerSpy).toHaveBeenCalledTimes(1);
        expect(readViewerSpy.mock.calls[0].slice(2, 4)).toEqual(['read', { lifecycle: 'any' }]);
        const hydrationViewer = await readViewerSpy.mock.results[0].value;
        const { viewer: searchViewer } = await searchViewerSpy.mock.results[0].value;
        expect(hydrate.mock.calls[0][2]).toBe(hydrationViewer);
        expect(hydrate.mock.calls[0][2]).not.toBe(searchViewer);
      } finally {
        readViewerSpy.mockRestore();
        searchViewerSpy.mockRestore();
        hydrate.mockRestore();
      }
    });

    it('states the access with the hydration viewer once, after the drops, keeping total, results and the creatorless correction', async () => {
      const readViewerSpy = jest.spyOn(readAdapter, 'readViewer');
      const searchViewerSpy = jest.spyOn(readAdapter, 'readSearchViewer');
      const project = jest.spyOn(readAdapter, 'projectViewerCallerAccess');
      const readable = await createPageViaApi(accessToken, `${PATH_PREFIX}access-readable`, '# access');
      const creatorless = new Types.ObjectId();
      await crowi.model('Page').collection.insertOne({
        _id: creatorless,
        path: `${PATH_PREFIX}access-creatorless`,
        status: 'published',
        grant: 3,
        grantedUsers: [new Types.ObjectId(userId)],
        redirectTo: null,
      });
      const hits = [
        { id: creatorless.toString(), path: `${PATH_PREFIX}access-creatorless` },
        { id: readable._id, path: readable.path },
      ];
      await withMockDriver(buildMockDriver({ total: 12, hits }), async () => {
        const res = await search(accessToken, { q: 'access' });
        expect(res.status).toBe(200);
        expect(res.body.meta).toEqual({ total: 11, results: 1 });
        expect(res.body.data.map((d: { pageId: string }) => d.pageId)).toEqual([readable._id]);
        // Legacy authority here: the access is stated, and unknown.
        expect(res.body.data[0].page).toHaveProperty('access', null);
      });
      expect(readViewerSpy).toHaveBeenCalledTimes(1);
      expect(searchViewerSpy).toHaveBeenCalledTimes(1);
      expect(project).toHaveBeenCalledTimes(1);
      expect(project.mock.calls[0][1]).toBe(await readViewerSpy.mock.results[0].value);
      expect((project.mock.calls[0][2] as { _id: Types.ObjectId }[]).map((page) => String(page._id))).toEqual([readable._id]);

      // Nothing to hydrate: nothing to project.
      await withMockDriver(buildMockDriver({ total: 0, hits: [] }), async () => {
        expect((await search(accessToken, { q: 'none' })).body.data).toEqual([]);
      });
      expect(project).toHaveBeenCalledTimes(1);
    });
  });

  describe('Grant refilter (SEC-SEARCH-DELEGATED defense-in-depth)', () => {
    it('drops a hit for a page the viewer has no grant for, even though the driver returned it', async () => {
      const owner = await createTestUser({
        name: 'Search Refilter Owner',
        username: 'searchRefilterOwner',
        email: 'search-refilter-owner@example.com',
      });
      // grant 4 = GRANT_OWNER — only `owner` (and grantedUsers) can read it.
      const privatePage = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}owner-only`, '# secret', 4);

      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: privatePage._id, path: privatePage.path, snippet: '<mark>secret</mark>' }],
      });
      await withMockDriver(driver, async () => {
        // Search as `accessToken`'s user, who is NOT in grantedUsers for privatePage.
        const res = await search(accessToken, { q: 'secret' });
        expect(res.status).toBe(200);
        // total subtracts the refiltered hit (CROWI-SEC-REVIEW-003):
        // `data: []` with `total: 1` would be a private-page existence
        // oracle, so the dropped hit shrinks the total too.
        expect(res.body.meta.total).toBe(0);
        expect(res.body.meta.results).toBe(0);
        expect(res.body.data).toEqual([]);
      });
    });

    it('keeps a hit for a page the viewer does have a grant for', async () => {
      const owner = await createTestUser({
        name: 'Search Refilter Owner 2',
        username: 'searchRefilterOwner2',
        email: 'search-refilter-owner-2@example.com',
      });
      const privatePage = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}owner-only-self`, '# secret', 4);

      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: privatePage._id, path: privatePage.path, snippet: '<mark>secret</mark>' }],
      });
      await withMockDriver(driver, async () => {
        // Search as the owner themself — is in grantedUsers.
        const res = await search(owner.accessToken, { q: 'secret' });
        expect(res.status).toBe(200);
        expect(res.body.meta.total).toBe(1);
        expect(res.body.meta.results).toBe(1);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].pageId).toBe(privatePage._id);
      });
    });

    it('composes grant-refilter with missing-doc drop: only the visible+existing hit survives', async () => {
      const owner = await createTestUser({
        name: 'Search Refilter Owner 3',
        username: 'searchRefilterOwner3',
        email: 'search-refilter-owner-3@example.com',
      });
      const privatePage = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}owner-only-mixed`, '# secret', 4);
      const publicPage = await createPageViaApi(accessToken, `${PATH_PREFIX}public-mixed`, '# secret too');

      const driver = buildMockDriver({
        total: 3,
        hits: [
          { id: privatePage._id, path: privatePage.path }, // no grant for accessToken's user
          { id: publicPage._id, path: publicPage.path }, // visible to everyone
          { id: '0123456789abcdef01234567', path: '/missing' }, // no backing doc
        ],
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'secret' });
        expect(res.status).toBe(200);
        // 2 of 3 hits dropped (ungranted + missing doc) -> total 3 - 2 = 1.
        expect(res.body.meta.total).toBe(1);
        expect(res.body.meta.results).toBe(1);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].pageId).toBe(publicPage._id);
      });
    });
  });

  // feature-restricted-grant-share-banner §7 — status / redirect hydration
  // boundary. Grant filtering (above) is populate-layer, pre-existing, and
  // uniform for admin/non-admin; this section is the NEW status/redirect
  // per-hit drop, which must be equally uniform (no admin bypass).
  describe('Status / redirect hydration boundary (feature-restricted-grant-share-banner §7)', () => {
    const setStatus = (pageId: string, status: string | null) => crowi.model('Page').updateOne({ _id: pageId }, { $set: { status } });

    it('regression pin: grant-refiltered hits never leak content (title/path/snippet/body) — pre-existing populate-layer behaviour, not new §7 code', async () => {
      const owner = await createTestUser({
        name: 'Search Status Grant Regression Owner',
        username: 'searchStatusGrantRegressionOwner',
        email: 'search-status-grant-regression-owner@example.com',
      });
      const page = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}grant-regression`, '# secret grant-regression-marker', 2 /* GRANT_RESTRICTED */);

      const driver = buildMockDriver({
        total: 1,
        hits: [{ id: page._id, path: page.path, snippet: '<mark>grant-regression-marker</mark>' }],
      });
      await withMockDriver(driver, async () => {
        // `accessToken`'s user is not in grantedUsers for this page — stale
        // ES `granted_users` (if any) doesn't matter, populate drops it.
        const res = await search(accessToken, { q: 'grant-regression-marker' });
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
        expect(JSON.stringify(res.body)).not.toContain('grant-regression-marker');
      });
    });

    it('drops a redirect-stub hit for both admin and non-admin viewers', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}redirect-stub-status`, '# redirect-stub-marker');
      await crowi.model('Page').updateOne({ _id: page._id }, { $set: { redirectTo: '/somewhere-else' } });
      const admin = await createTestUser({
        name: 'Search Status Admin Redirect',
        username: 'searchStatusAdminRedirect',
        email: 'search-status-admin-redirect@example.com',
        admin: true,
      });

      for (const token of [accessToken, admin.accessToken]) {
        const driver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path }] });
        await withMockDriver(driver, async () => {
          const res = await search(token, { q: 'redirect-stub-marker' });
          expect(res.status).toBe(200);
          expect(res.body.data).toEqual([]);
        });
      }
    });

    it.each(['deleted', 'wip', 'deprecated'] as const)('drops a stale-indexed %s page for both admin and non-admin viewers', async (status) => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}${status}-status`, `# ${status}-status-marker`);
      await setStatus(page._id, status);
      const admin = await createTestUser({
        name: `Search Status Admin ${status}`,
        username: `searchStatusAdmin${status}`,
        email: `search-status-admin-${status}@example.com`,
        admin: true,
      });

      for (const token of [accessToken, admin.accessToken]) {
        const driver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path }] });
        await withMockDriver(driver, async () => {
          const res = await search(token, { q: `${status}-status-marker` });
          expect(res.status).toBe(200);
          expect(res.body.data).toEqual([]);
        });
      }
    });

    it("keeps another user's draft out for both admin and non-admin viewers, but keeps the creator's own draft (list-visibility parity)", async () => {
      const draftOwner = await createTestUser({
        name: 'Search Status Draft Owner',
        username: 'searchStatusDraftOwner',
        email: 'search-status-draft-owner@example.com',
      });
      const page = await createPageViaApi(draftOwner.accessToken, `${PATH_PREFIX}draft-status`, '# draft-status-marker');
      await setStatus(page._id, 'draft');
      const admin = await createTestUser({
        name: 'Search Status Admin Draft',
        username: 'searchStatusAdminDraft',
        email: 'search-status-admin-draft@example.com',
        admin: true,
      });

      for (const token of [accessToken, admin.accessToken]) {
        const driver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path }] });
        await withMockDriver(driver, async () => {
          const res = await search(token, { q: 'draft-status-marker' });
          expect(res.status).toBe(200);
          expect(res.body.data).toEqual([]);
        });
      }

      const ownDriver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path }] });
      await withMockDriver(ownDriver, async () => {
        const res = await search(draftOwner.accessToken, { q: 'draft-status-marker' });
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].pageId).toBe(page._id);
      });
    });

    it('drops a stale-indexed creator-less draft instead of failing the whole search (RFC-0026 draft helper)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}creatorless-draft`, '# creatorless-draft-marker');
      await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(page._id) }, { $set: { status: 'draft' }, $unset: { creator: '' } });

      const driver = buildMockDriver({ total: 1, hits: [{ id: page._id, path: page.path }] });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'creatorless-draft-marker' });
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
      });
    });

    it('does not over-filter: a normal published page and a granted GRANT_RESTRICTED page still appear', async () => {
      const publicPage = await createPageViaApi(accessToken, `${PATH_PREFIX}ok-published-public`, '# ok-published-marker');
      const restrictedPage = await createPageViaApi(accessToken, `${PATH_PREFIX}ok-published-restricted`, '# ok-restricted-marker', 2);

      const driver = buildMockDriver({
        total: 2,
        hits: [
          { id: publicPage._id, path: publicPage.path },
          { id: restrictedPage._id, path: restrictedPage.path },
        ],
      });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'ok' });
        expect(res.status).toBe(200);
        const ids = (res.body.data as { pageId: string }[]).map((d) => d.pageId);
        expect(ids).toContain(publicPage._id);
        expect(ids).toContain(restrictedPage._id);
      });
    });
  });

  describe('Search recording', () => {
    let snapshot: ConfigRow[];
    const records = () => crowi.model('SearchQueryRecord').find().lean();
    const enable = (value: boolean) => crowi.getConfigService().saveConfigValue('crowi', SEARCH_RECORDING_ENABLED_KEY, value);

    beforeAll(async () => {
      snapshot = await snapshotCrowiConfig(crowi);
    });

    beforeEach(async () => {
      await enable(true);
    });

    afterEach(async () => {
      await crowi.model('SearchQueryRecord').deleteMany({});
    });

    afterAll(async () => {
      await restoreCrowiConfig(crowi, snapshot);
    });

    it('writes nothing while recording is off and answers the same', async () => {
      await enable(false);
      await withMockDriver(buildMockDriver(), async () => {
        const res = await search(accessToken, { q: 'nothing' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ meta: { total: 0, results: 0 }, data: [] });
      });
      expect(await records()).toHaveLength(0);
    });

    it('records a committed search with the result count of the response', async () => {
      await withMockDriver(buildMockDriver(), async () => {
        await search(accessToken, { q: 'Nothing Here' });
      });
      const rows = await records();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ query: 'Nothing Here', normalized: 'nothing here', resultCount: 0 });
    });

    it('records the count left after unreadable hits are dropped', async () => {
      const driver = buildMockDriver({ total: 1, hits: [{ id: new Types.ObjectId().toString(), path: `${PATH_PREFIX}gone`, snippet: 'x' }] });
      await withMockDriver(driver, async () => {
        const res = await search(accessToken, { q: 'hidden' });
        expect(res.body.meta.total).toBe(0);
      });
      expect((await records())[0]).toMatchObject({ resultCount: 0 });
    });

    it('records nothing for suggestions, later pages, filtered or blank searches', async () => {
      await withMockDriver(buildMockDriver(), async () => {
        for (const query of [
          { q: 'a', preview: 'true' },
          { q: 'a', preview: '1' },
          { q: 'a', page: 2 },
          { q: 'a', tree: '/team/' },
          { q: 'a', type: 'user' },
          { q: '   ' },
        ]) {
          expect((await search(accessToken, query)).status).toBe(200);
        }
      });
      expect(await records()).toHaveLength(0);
    });

    it('records nothing when search is unavailable or fails', async () => {
      await withMockDriver(null, async () => {
        expect((await search(accessToken, { q: 'a' })).status).toBe(503);
      });
      const failing = buildMockDriver();
      failing.query = async () => {
        throw new Error('driver down');
      };
      await withMockDriver(failing, async () => {
        expect((await search(accessToken, { q: 'a' })).status).toBe(500);
      });
      expect(await records()).toHaveLength(0);
    });

    it('tells the web, API, CLI clients apart', async () => {
      const user = await crowi.model('User').findById(userId);
      if (!user) throw new Error('missing user');
      const webToken = createJwtUtil(crowi).generateTokens(user).accessToken;
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const { token: patToken, tokenHash } = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'search-record', scopes: ['pages:read'] });

      await withMockDriver(buildMockDriver(), async () => {
        await search(webToken, { q: 'from-web' });
        await search(patToken, { q: 'from-api' });
        await search(patToken, { q: 'from-cli' }).set('User-Agent', 'crowi-cli/2.4.0');
      });

      const bySource = Object.fromEntries((await records()).map((r) => [r.query, r.source]));
      expect(bySource).toEqual({ 'from-web': 'web', 'from-api': 'api', 'from-cli': 'cli' });
    });

    it('answers without waiting for the record, and a failing insert changes nothing', async () => {
      const model = crowi.model('SearchQueryRecord');
      let fail: (error: Error) => void = () => {};
      const pending = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      const spy = jest.spyOn(model, 'insertOne').mockImplementationOnce(() => pending as never);
      responseBarrier.enabled = false;
      try {
        await withMockDriver(buildMockDriver({ total: 0, hits: [] }), async () => {
          const res = await search(accessToken, { q: 'slow' });
          expect(res.status).toBe(200);
          expect(res.body.meta).toEqual({ total: 0, results: 0 });
        });
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        responseBarrier.enabled = true;
        fail(new Error('write failed'));
        await crowi.drainSideEffects();
        spy.mockRestore();
      }
    });
  });
});
