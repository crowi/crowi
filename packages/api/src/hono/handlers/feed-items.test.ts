import { FeedItemsResponseSchema, FeedPreviewResponseSchema } from '@crowi/api-contract';
import type { FeedServices } from 'src/service/feed';
import { FEED_SEARCH_MAX_CALLS } from 'src/service/feed-search';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { SEARCH_RECORDING_ENABLED_KEY } from 'src/service/search-miss-recording';
import { binding, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import { withSearchDriver } from 'src/test/feed-services';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

import { createHonoApp } from '../app';
import { registerFeedRoutes } from './feed';

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/feed-items'] }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('feed items and preview', () => {
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let token: string;
  let otherToken: string;
  let feedId: string;

  beforeAll(async () => {
    owner = await createTestUser({ name: 'Item Owner', username: 'feedItemOwner', email: 'feed-item-owner@example.com' });
    token = owner.accessToken;
    otherToken = (await createTestUser({ name: 'Item Other', username: 'feedItemOther', email: 'feed-item-other@example.com' })).accessToken;
    await crowi.model('Feed').deleteMany({});
    await createPageViaApi(token, '/feed-items/one', 'one');
    await createPageViaApi(token, '/feed-items/two', 'two');
    const res = await request(app).post('/api/feeds').set(authHeaders(token)).send({ name: 'items', definition });
    feedId = res.body.feed.id;
  });

  const items = (query = '', as = token) => request(app).get(`/api/feeds/${feedId}/items${query}`).set(authHeaders(as));
  const preview = (body: object) => request(app).post('/api/feeds/preview').set(authHeaders(token)).send(body);
  const paths = (res: request.Response) => res.body.items.map((item: { path: string }) => item.path);

  it('returns list rows with the caller access, pages them and passes since through', async () => {
    const first = await items('?limit=1');
    expect(first.status).toBe(200);
    expect(FeedItemsResponseSchema.safeParse(first.body).success).toBe(true);
    expect(first.body.items[0]).toHaveProperty('access');
    expect(paths(first)).toEqual(['/feed-items/two']);
    const second = await items(`?limit=1&cursor=${first.body.nextCursor}`);
    expect(paths(second)).toEqual(['/feed-items/one']);

    const since = first.body.newestCursor as string;
    expect(paths(await items(`?since=${since}`))).toEqual([]);
    await createPageViaApi(token, '/feed-items/three', 'three');
    expect(paths(await items(`?since=${since}`))).toEqual(['/feed-items/three']);
  });

  // The projection finds each row in the repository that returned it; a second Page repository would answer null.
  it('projects the caller access of each row under model authority', async () => {
    try {
      const page = await hierarchy.readyPage('/feed-access/one', owner.user);
      const head = await publishPolicy(crowi, [binding('user', owner.user._id, 'manage')], { kind: 'page', anchorPageId: page._id });
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
      await helpers.enableArmsForTest('model-authority');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });

      const res = await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () =>
        preview({ definition: { ...definition, match: [{ field: 'path', op: 'exact', values: ['/feed-access/one'] }] } }),
      );
      expect(res.body.items[0].access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'manage' });
    } finally {
      setRequestAuthorityForTests(crowi, null);
      await cutover.resetCutover(crowi);
      await helpers.resetArmsForTest();
      await collectionOf('pages').deleteMany({ path: '/feed-access/one' });
      await resetNonRootPolicies();
    }
  });

  it('previews an unsaved definition without writing a feed, and takes no since', async () => {
    const before = await crowi.model('Feed').find({}).lean();
    const res = await preview({ definition: { ...definition, match: [{ field: 'path', op: 'exact', values: ['/feed-items/one'] }] } });
    expect(res.status).toBe(200);
    expect(FeedItemsResponseSchema.safeParse(res.body).success).toBe(true);
    expect(paths(res)).toEqual(['/feed-items/one']);
    expect(await crowi.model('Feed').find({}).lean()).toEqual(before);

    const withSince = await preview({ definition, since: 'abc' });
    expect([withSince.status, withSince.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('counts on the first request of a preview only, and never on items', async () => {
    const first = await preview({ definition, limit: 1 });
    expect(FeedPreviewResponseSchema.safeParse(first.body).success).toBe(true);
    const total = (await preview({ definition })).body.items.length;
    expect(first.body.count).toEqual({ value: total, capped: false });
    expect(first.body.items).toHaveLength(1);
    const next = await preview({ definition, limit: 1, cursor: first.body.nextCursor });
    expect(next.status).toBe(200);
    expect(next.body).not.toHaveProperty('count');
    expect((await items()).body).not.toHaveProperty('count');
  });

  it('serves the preview without a count when counting the Pages fails', async () => {
    const Page = crowi.model('Page');
    const spy = jest.spyOn(Page, 'countDocuments').mockImplementationOnce((() => {
      throw new Error('connection lost');
    }) as never);
    try {
      const res = await preview({ definition });
      expect(spy).toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeGreaterThan(0);
      expect(res.body).not.toHaveProperty('count');
    } finally {
      spy.mockRestore();
    }
  });

  it('decides visibility before reading the cursor, while a malformed cursor is refused regardless', async () => {
    expect((await items('?cursor=abc', otherToken)).status).toBe(404);
    expect((await items('?cursor=***', otherToken)).status).toBe(400);
    expect((await items('?cursor=***')).status).toBe(400);

    const undecodable = await items('?cursor=abc');
    expect([undecodable.status, undecodable.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
    expect(undecodable.body.error.details.fieldErrors.cursor[0]).toMatch(/^cursor:/);
  });

  it('answers 503 when the evaluation times out', async () => {
    const services = {
      listFeedItems: async () => ({ kind: 'unavailable' }),
      previewFeed: async () => ({ kind: 'unavailable' }),
    } as unknown as FeedServices;
    const hono = createHonoApp();
    registerFeedRoutes(hono, crowi, services, { hasEnabledSlackNotification: async () => false, removeByFeed: async () => {} });

    const responses = [
      await hono.request(`/feeds/${feedId}/items`, { headers: authHeaders(token) }),
      await hono.request('/feeds/preview', { method: 'POST', headers: authHeaders(token), body: JSON.stringify({ definition }) }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          feature: 'feed',
          message:
            'Feed evaluation is unavailable. Try again. If the problem persists, contact an administrator to check the search engine and inspect search work with crowi-admin rebuild search-work.',
        },
      });
    }
  });

  describe('a keyword condition', () => {
    const text = { ...definition, match: [...definition.match, { field: 'text', query: 'Needle' }] };
    const recording = (enabled: boolean) => crowi.getConfigService().saveConfigValue('crowi', SEARCH_RECORDING_ENABLED_KEY, enabled);
    let keywordFeedId: string;

    const writes = async () => {
      await crowi.drainSideEffects();
      return Promise.all(['SearchQueryRecord', 'PageHistoryEvent', 'Notification', 'Feed'].map((model) => crowi.model(model as 'Feed').countDocuments({})));
    };
    const keywordItems = (query = '', as = token) => request(app).get(`/api/feeds/${keywordFeedId}/items${query}`).set(authHeaders(as));

    beforeAll(async () => {
      await createPageViaApi(token, '/feed-items/needle-in-path', 'nothing');
      await createPageViaApi(token, '/feed-items/in-body', 'a needle in the body');
      const res = await request(app).post('/api/feeds').set(authHeaders(token)).send({ name: 'keyword', definition: text });
      keywordFeedId = res.body.feed.id;
      await recording(true);
    });

    afterAll(async () => {
      await recording(false);
    });

    it('pages and polls the matches of the path or body without writing anything', async () => {
      const before = await writes();
      const first = await keywordItems('?limit=1');
      expect(first.status).toBe(200);
      expect(FeedItemsResponseSchema.safeParse(first.body).success).toBe(true);
      expect(paths(first)).toEqual(['/feed-items/in-body']);
      expect(first.body.items[0]).toHaveProperty('access');
      expect(paths(await keywordItems(`?limit=1&cursor=${first.body.nextCursor}`))).toEqual(['/feed-items/needle-in-path']);
      expect(paths(await keywordItems(`?since=${first.body.newestCursor}`))).toEqual([]);
      const previewed = await preview({ definition: text });
      expect(paths(previewed)).toEqual(['/feed-items/in-body', '/feed-items/needle-in-path']);
      expect(previewed.body.count).toEqual({ value: 2, capped: false });
      const short = await preview({ definition: text, limit: 1 });
      expect(short.body.count).toEqual({ value: 2, capped: false });
      expect((await keywordItems('', otherToken)).status).toBe(404);
      expect(await writes()).toEqual(before);
    });

    it('bounds the search calls of a preview count whose walk never reaches the end', async () => {
      const page = await crowi.model('Page').findOne({ path: '/feed-items/in-body' }).orFail();
      const match = { id: String(page._id), updatedAt: page.updatedAt.toISOString() };
      // One matching Page, then older hits that match nothing, always with more to read.
      const query = jest.fn(async ({ after }: { after?: { updatedAt: string } }) => {
        const hit = after ? { id: '0'.repeat(24), updatedAt: new Date(Date.parse(after.updatedAt) - 1000).toISOString() } : match;
        return { total: 1000, hits: [hit], next: hit };
      });
      const driver = { supportsAuthorizationFilter: true, capabilities: async () => ({ timeSort: true }), query };

      const res = await withSearchDriver(driver, async () => preview({ definition: text, limit: 1 }));

      expect(res.body.count).toEqual({ value: 1, capped: true });
      // One call fills the single row of the items; the count walks on until the call limit.
      expect(query).toHaveBeenCalledTimes(1 + FEED_SEARCH_MAX_CALLS);
    });

    it('marks the clause when the driver cannot serve it, and answers 503 with no rows when the search fails', async () => {
      const unsupported = await withSearchDriver({ supportsAuthorizationFilter: true }, () => keywordItems());
      expect([unsupported.status, unsupported.body]).toEqual([200, { items: [], degraded: { clauses: ['match.1'] } }]);

      const failing = {
        supportsAuthorizationFilter: true,
        capabilities: async () => ({ timeSort: true }),
        query: async () => {
          throw new Error('secret engine detail');
        },
      };
      for (const res of await withSearchDriver(failing, async () => [await keywordItems(), await preview({ definition: text })])) {
        expect(res.status).toBe(503);
        expect(res.body.error.keywordUnavailableCode).toBe('unreachable');
        expect(res.body).not.toHaveProperty('items');
        expect(res.text).not.toContain('secret');
      }
    });
  });
});
