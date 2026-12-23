import { Types } from 'mongoose';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  insertRawPage,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

/**
 * The related reads of one page (viewers, watch state, likers) over HTTP: one authorization, the same 404 for every
 * refusal, no write, and the query counts after authorization.
 */
describe('page relation reads over HTTP', () => {
  type Tester = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Tester;
  let reader: Tester;
  let suspended: Tester;
  let stranger: Tester;
  let publicPage: Types.ObjectId;
  let privatePage: Types.ObjectId;

  const scoped = (tester: Tester, scopes: string[]) =>
    createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: { _id: tester.user._id, email: tester.user.email },
      scopes,
      clientId: 'page-relations-test',
    });
  const get = (path: string, token: string, query: Record<string, string | number> = {}) => request(app).get(path).query(query).set(authHeaders(token));

  const ROUTES = [
    ['seen-users', (id: string) => `/api/pages/seen-users?page_id=${id}`],
    ['watch', (id: string) => `/api/pages/watch?page_id=${id}`],
    ['likers', (id: string) => `/api/pages/${id}/likers`],
  ] as const;
  const NOT_FOUND = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };

  const seed = async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const User = crowi.model('User');
    await User.collection.updateOne({ _id: suspended.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
    // Distinct account times, so the newest-first order of the viewer list is fully determined.
    await User.collection.updateOne({ _id: owner.user._id }, { $set: { createdAt: day(1) } });
    await User.collection.updateOne({ _id: reader.user._id }, { $set: { createdAt: day(2) } });
    // Rows are written in the order that makes ascending `_id` differ from the user creation order.
    const rowId = (n: number) => new Types.ObjectId(`${(0x7a0000 + n).toString(16).padStart(8, '0')}0000000000000000`);
    await crowi.model('Seen').collection.insertMany([
      { _id: rowId(1), page: publicPage, user: suspended.user._id },
      { _id: rowId(2), page: publicPage, user: reader.user._id },
      { _id: rowId(3), page: publicPage, user: owner.user._id },
    ] as never);
    await crowi.model('Like').collection.insertMany([
      { page: publicPage, user: reader.user._id, createdAt: day(5) },
      { page: publicPage, user: suspended.user._id, createdAt: day(9) },
      { page: publicPage, user: owner.user._id, createdAt: null },
    ] as never);
    await crowi
      .model('Activity')
      .collection.insertMany(
        [day(2), day(7), day(3)].map((createdAt) => ({ user: owner.user._id, targetModel: 'Page', target: publicPage, action: 'LIKE', createdAt })) as never,
      );
    await crowi.model('Watcher').collection.insertMany([
      { user: reader.user._id, target: publicPage, targetModel: 'Page', status: 'WATCH' },
      { user: owner.user._id, target: publicPage, targetModel: 'Page', status: 'IGNORE' },
    ] as never);
  };

  beforeAll(async () => {
    [owner, reader, suspended, stranger] = await Promise.all(
      ['owner', 'reader', 'suspended', 'stranger'].map((name) =>
        createTestUser({ name: `Rel ${name}`, username: `relhttp${name}`, email: `relhttp-${name}@example.com` }),
      ),
    );
    publicPage = await insertRawPage({ status: 'published', grant: 1, creator: owner.user._id, redirectTo: null });
    privatePage = await insertRawPage({ status: 'published', grant: 4, creator: owner.user._id, redirectTo: null });
    await seed();
  });

  afterAll(async () => {
    await clearCollections('pages');
    await Promise.all(['Seen', 'Like', 'Watcher', 'Activity'].map((name) => crowi.model(name as 'Seen').deleteMany({})));
  });

  afterEach(() => jest.restoreAllMocks());

  describe('before authorization', () => {
    it.each(ROUTES)('%s: 401 without a token, 403 without the pages:read scope, 400 for a bad id, none of them touching the page', async (_name, url) => {
      const capture = captureQueries();
      try {
        const anonymous = await request(app).get(url(hexOf(publicPage)));
        expect(anonymous.status).toBe(401);
        const wrongScope = await get(url(hexOf(publicPage)), scoped(owner, ['comments:read']));
        expect(wrongScope.status).toBe(403);
        capture.records.length = 0;
        const bad = await get(url('not-an-id'), owner.accessToken);
        expect(bad.status).toBe(400);
        expect(bad.body.error.code).toBe('INVALID_PAGE_ID');
        expect(capture.records.filter((record) => ['Page', 'Seen', 'Like', 'Watcher', 'Activity'].includes(record.model))).toEqual([]);
      } finally {
        capture.restore();
      }
    });
  });

  describe('refusals', () => {
    const missing = hexOf(new Types.ObjectId());

    it.each(ROUTES)('%s: an unreadable page, a missing page and a failed authorization answer the same 404 and read no relation', async (_name, url) => {
      const Page = crowi.model('Page');
      const capture = captureQueries();
      try {
        const refused = await get(url(hexOf(privatePage)), stranger.accessToken);
        const absent = await get(url(missing), stranger.accessToken);
        jest.spyOn(Page, 'findPageByIdAndGrantedUser').mockRejectedValueOnce(new Error('authorization store down'));
        const failed = await get(url(hexOf(publicPage)), owner.accessToken);
        for (const res of [refused, absent, failed]) {
          expect(res.status).toBe(404);
          expect(res.body).toEqual(NOT_FOUND);
        }
        expect(capture.records.filter((record) => ['Seen', 'Like', 'Watcher', 'Activity', 'Comment'].includes(record.model))).toEqual([]);
      } finally {
        capture.restore();
      }
    });
  });

  describe('responses', () => {
    it('seen-users: lists active viewers newest account first with the full count, and limit counts seen rows before the active filter', async () => {
      const all = await get('/api/pages/seen-users', owner.accessToken, { page_id: hexOf(publicPage) });
      expect(all.status).toBe(200);
      expect(all.body.seenUsersCount).toBe(3);
      expect(all.body.seenUsers.map((user: { id: string }) => user.id)).toEqual([reader.user._id.toString(), owner.user._id.toString()]);

      // The first seen row belongs to the suspended user, so limit 1 shows nobody while the count stays 3.
      const limited = await get('/api/pages/seen-users', owner.accessToken, { page_id: hexOf(publicPage), limit: 1 });
      expect(limited.body).toEqual({ seenUsers: [], seenUsersCount: 3 });
    });

    it("watch: true only for the caller's own WATCH row", async () => {
      const watching = await get('/api/pages/watch', reader.accessToken, { page_id: hexOf(publicPage) });
      const ignoring = await get('/api/pages/watch', owner.accessToken, { page_id: hexOf(publicPage) });
      const none = await get('/api/pages/watch', stranger.accessToken, { page_id: hexOf(publicPage) });
      expect([watching.body, ignoring.body, none.body]).toEqual([{ watching: true }, { watching: false }, { watching: false }]);
    });

    it('likers: a like row keeps its own time, a timeless one takes the newest activity, inactive users are dropped before limit', async () => {
      const res = await get(`/api/pages/${hexOf(publicPage)}/likers`, stranger.accessToken);
      expect(res.status).toBe(200);
      expect(res.body.totalCount).toBe(3);
      expect(res.body.users.map((user: { id: string; likedAt: string }) => [user.id, user.likedAt])).toEqual([
        [owner.user._id.toString(), '2026-01-07T00:00:00.000Z'],
        [reader.user._id.toString(), '2026-01-05T00:00:00.000Z'],
      ]);
      const limited = await get(`/api/pages/${hexOf(publicPage)}/likers`, stranger.accessToken, { limit: 1 });
      expect(limited.body.users).toHaveLength(1);
      expect(limited.body.totalCount).toBe(3);
    });

    it('a token with only pages:read reads all three', async () => {
      const token = scoped(reader, ['pages:read']);
      for (const [, url] of ROUTES) expect((await get(url(hexOf(publicPage)), token)).status).toBe(200);
    });

    it('writes nothing to the related collections while reading', async () => {
      const native = captureNativeCalls([
        'insertOne',
        'insertMany',
        'updateOne',
        'updateMany',
        'replaceOne',
        'deleteOne',
        'deleteMany',
        'findOneAndUpdate',
        'findOneAndReplace',
        'findOneAndDelete',
        'bulkWrite',
      ]);
      try {
        for (const [, url] of ROUTES) expect((await get(url(hexOf(publicPage)), reader.accessToken)).status).toBe(200);
      } finally {
        native.restore();
      }
      const touched = ['pages', 'revisions', 'seens', 'likes', 'watchers', 'activities', 'comments', 'users'];
      expect(native.calls.filter((call) => touched.includes(call.collection))).toEqual([]);
    });
  });

  describe('failures after authorization', () => {
    it.each([
      ['seen-users', ROUTES[0][1], 'Seen'],
      ['watch', ROUTES[1][1], 'Watcher'],
    ] as const)('%s: a read failure is the generic 500 with nosniff', async (_name, url, model) => {
      const failure = failQueriesOf(model);
      try {
        const res = await get(url(hexOf(publicPage)), owner.accessToken);
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
        expect(res.headers['x-content-type-options']).toBe('nosniff');
      } finally {
        failure.restore();
      }
    });

    it.each(['Like', 'Activity', 'User'] as const)('likers: a %s read failure is the 500 INTERNAL_ERROR body', async (model) => {
      const failure = failQueriesOf(model);
      try {
        // The Activity fallback and the User read both run for this page, which has a like without a time.
        const res = await get(`/api/pages/${hexOf(publicPage)}/likers`, owner.accessToken);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      } finally {
        failure.restore();
      }
    });
  });

  describe.each(['legacy', 'model'] as const)('queries after authorization (%s authority)', (authority) => {
    let readable: Types.ObjectId;
    let emptyPage: Types.ObjectId;
    let timedPage: Types.ObjectId;

    beforeAll(async () => {
      if (authority === 'model') {
        const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
        const head = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', owner.user._id, 'manage')]);
        readable = await pageUnder(head, { creator: owner.user._id });
        emptyPage = await pageUnder(head, { creator: owner.user._id });
        timedPage = await pageUnder(head, { creator: owner.user._id });
      } else {
        readable = publicPage;
        emptyPage = await insertRawPage({ status: 'published', grant: 1, creator: owner.user._id, redirectTo: null });
        timedPage = await insertRawPage({ status: 'published', grant: 1, creator: owner.user._id, redirectTo: null });
      }
      await crowi.model('Like').collection.insertOne({ page: timedPage, user: reader.user._id, createdAt: new Date() } as never);
      if (authority === 'model') {
        // The seeded rows of the legacy page are copied onto the model page.
        for (const name of ['Seen', 'Like', 'Watcher', 'Activity'] as const) {
          const model = crowi.model(name);
          const rows = await model.collection.find({ [name === 'Watcher' || name === 'Activity' ? 'target' : 'page']: publicPage }).toArray();
          if (rows.length > 0) {
            await model.collection.insertMany(
              rows.map(({ _id, ...row }) => ({ ...row, ...(name === 'Watcher' || name === 'Activity' ? { target: readable } : { page: readable }) })) as never,
            );
          }
        }
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      }
    });
    afterAll(async () => {
      setRequestAuthorityForTests(crowi, null);
      await resetNonRootPolicies();
    });

    /** Query counts per model for what runs after the authorized page read has finished. */
    const countedAfterAuthorization = async (url: string, token: string): Promise<{ status: number; counts: Record<string, number> }> => {
      const Page = crowi.model('Page');
      const capture = captureQueries();
      let boundary = 0;
      const original = Page.findPageByIdAndGrantedUser.bind(Page);
      jest.spyOn(Page, 'findPageByIdAndGrantedUser').mockImplementation((async (...args: Parameters<typeof original>) => {
        try {
          return await original(...args);
        } finally {
          boundary = capture.records.length;
        }
      }) as never);
      try {
        const res = await get(url, token);
        const counts: Record<string, number> = {};
        for (const record of capture.records.slice(boundary)) counts[record.model] = (counts[record.model] ?? 0) + 1;
        return { status: res.status, counts };
      } finally {
        capture.restore();
        jest.restoreAllMocks();
      }
    };

    it('seen-users: one Seen read and at most one User read, none for an unseen page', async () => {
      const seen = await countedAfterAuthorization(`/api/pages/seen-users?page_id=${hexOf(readable)}`, reader.accessToken);
      expect(seen).toEqual({ status: 200, counts: { Seen: 1, User: 1 } });
      const none = await countedAfterAuthorization(`/api/pages/seen-users?page_id=${hexOf(emptyPage)}`, reader.accessToken);
      expect(none).toEqual({ status: 200, counts: { Seen: 1 } });
    });

    it('watch: one Watcher read and no User read', async () => {
      expect(await countedAfterAuthorization(`/api/pages/watch?page_id=${hexOf(readable)}`, reader.accessToken)).toEqual({
        status: 200,
        counts: { Watcher: 1 },
      });
    });

    it('likers: Like once; Activity only for a like without a time; User once; nothing else for an empty page', async () => {
      const timeless = await countedAfterAuthorization(`/api/pages/${hexOf(readable)}/likers`, reader.accessToken);
      expect(timeless).toEqual({ status: 200, counts: { Like: 1, Activity: 1, User: 1 } });
      const timed = await countedAfterAuthorization(`/api/pages/${hexOf(timedPage)}/likers`, reader.accessToken);
      expect(timed).toEqual({ status: 200, counts: { Like: 1, User: 1 } });
      const empty = await countedAfterAuthorization(`/api/pages/${hexOf(emptyPage)}/likers`, reader.accessToken);
      expect(empty).toEqual({ status: 200, counts: { Like: 1 } });
    });

    it('a refused page costs no relation query at all', async () => {
      const refused = await countedAfterAuthorization(`/api/pages/${hexOf(new Types.ObjectId())}/likers`, reader.accessToken);
      expect(refused.status).toBe(404);
      expect(refused.counts).toEqual({});
    });
  });
});
