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

/** `GET /api/comments?page_id=` over HTTP: the same 404 for every refusal, the projection of creators, no write, and the query counts after authorization. */
describe('page comment list over HTTP', () => {
  type Tester = Awaited<ReturnType<typeof createTestUser>>;
  let author: Tester;
  let suspended: Tester;
  let deleted: Tester;
  let stranger: Tester;
  let publicPage: Types.ObjectId;
  let privatePage: Types.ObjectId;

  const scoped = (tester: Tester, scopes: string[]) =>
    createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: { _id: tester.user._id, email: tester.user.email },
      scopes,
      clientId: 'page-comments-test',
    });
  const list = (query: Record<string, string>, token: string) => request(app).get('/api/comments').query(query).set(authHeaders(token));
  const NOT_FOUND = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));

  const insertComments = async (page: Types.ObjectId, rows: ReadonlyArray<Record<string, unknown>>) => {
    await crowi
      .model('Comment')
      .collection.insertMany(rows.map((row, index) => ({ page, revision: new Types.ObjectId(), comment: `c${index}`, ...row })) as never);
  };

  beforeAll(async () => {
    [author, suspended, deleted, stranger] = await Promise.all(
      ['author', 'suspended', 'deleted', 'stranger'].map((name) =>
        createTestUser({ name: `Cmt ${name}`, username: `cmthttp${name}`, email: `cmthttp-${name}@example.com` }),
      ),
    );
    const User = crowi.model('User');
    await User.collection.updateOne({ _id: suspended.user._id }, { $set: { status: User.STATUS_SUSPENDED } });
    await User.collection.updateOne({ _id: deleted.user._id }, { $set: { status: User.STATUS_DELETED, username: '', email: '' } });
    publicPage = await insertRawPage({ status: 'published', grant: 1, creator: author.user._id, redirectTo: null });
    privatePage = await insertRawPage({ status: 'published', grant: 4, creator: author.user._id, redirectTo: null });
    await insertComments(publicPage, [
      { creator: author.user._id, createdAt: day(1), commentPosition: 2 },
      { creator: suspended.user._id, createdAt: day(2) },
      { creator: deleted.user._id, createdAt: day(3) },
      { createdAt: day(4) },
      { creator: new Types.ObjectId(), createdAt: day(5) },
    ]);
  });

  afterAll(async () => {
    await clearCollections('pages');
    await crowi.model('Comment').deleteMany({});
  });

  afterEach(() => jest.restoreAllMocks());

  it('validates before authorizing: 401, missing ids, an invalid id, and a revision id that takes priority over a valid page id', async () => {
    const capture = captureQueries();
    try {
      expect(
        (
          await request(app)
            .get('/api/comments')
            .query({ page_id: hexOf(publicPage) })
        ).status,
      ).toBe(401);
      expect((await list({ page_id: hexOf(publicPage) }, scoped(author, ['pages:read']))).status).toBe(403);
      expect((await list({}, author.accessToken)).body.error.message).toBe('page_id or revision_id is required');
      capture.records.length = 0;
      const badPage = await list({ page_id: 'nope' }, author.accessToken);
      expect([badPage.status, badPage.body]).toEqual([400, { error: { code: 'INVALID_REQUEST', message: 'Invalid page_id' } }]);
      const badRevision = await list({ page_id: hexOf(publicPage), revision_id: 'nope' }, author.accessToken);
      expect([badRevision.status, badRevision.body.error.message]).toEqual([400, 'Invalid revision_id']);
      expect(capture.records.filter((record) => ['Page', 'Comment'].includes(record.model))).toEqual([]);
    } finally {
      capture.restore();
    }
  });

  it('answers the same 404 for an unreadable page, a missing page and a failed authorization, reading no comment', async () => {
    const capture = captureQueries();
    try {
      const refused = await list({ page_id: hexOf(privatePage) }, stranger.accessToken);
      const absent = await list({ page_id: hexOf(new Types.ObjectId()) }, stranger.accessToken);
      jest.spyOn(crowi.model('Page'), 'findPageByIdAndGrantedUser').mockRejectedValueOnce(new Error('authorization store down'));
      const failed = await list({ page_id: hexOf(publicPage) }, author.accessToken);
      for (const res of [refused, absent, failed]) expect([res.status, res.body]).toEqual([404, NOT_FOUND]);
      expect(capture.records.filter((record) => record.model === 'Comment')).toEqual([]);
    } finally {
      capture.restore();
    }
  });

  it('lists every comment newest first with each kind of creator, for a token that only has comments:read', async () => {
    const res = await list({ page_id: hexOf(publicPage) }, scoped(stranger, ['comments:read']));
    expect(res.status).toBe(200);
    const creators = res.body.comments.map((comment: { creator: unknown }) => comment.creator);
    expect(res.body.comments.map((comment: { comment: string }) => comment.comment)).toEqual(['c4', 'c3', 'c2', 'c1', 'c0']);
    // No User row for the reference, no creator at all, a deleted user's marker, a suspended and an active user.
    expect(creators[0]).toBeNull();
    expect(creators[1]).toBeNull();
    expect(creators[2]).toMatchObject({ id: deleted.user._id.toString(), deleted: true, username: '', email: '' });
    expect(creators[3]).toMatchObject({ id: suspended.user._id.toString(), username: 'cmthttpsuspended' });
    expect(creators[4]).toMatchObject({ id: author.user._id.toString(), username: 'cmthttpauthor' });
    expect(res.body.comments[4].commentPosition).toBe(2);
  });

  it('keeps the old fallback for a creator row with partial profile fields: the String() of the populated object', async () => {
    const partial = await insertRawPage({ status: 'published', grant: 1, creator: author.user._id, redirectTo: null });
    const User = crowi.model('User');
    await User.collection.updateOne({ _id: stranger.user._id }, { $unset: { username: '', email: '' } });
    try {
      await insertComments(partial, [{ creator: stranger.user._id, createdAt: day(1) }]);
      const res = await list({ page_id: hexOf(partial) }, author.accessToken);
      expect(res.body.comments[0].creator).toBe('[object Object]');
    } finally {
      await User.collection.updateOne({ _id: stranger.user._id }, { $set: { username: 'cmthttpstranger', email: 'cmthttp-stranger@example.com' } });
    }
  });

  it('answers 400 with the error message when the read or the projection fails after authorization', async () => {
    const failure = failQueriesOf('Comment');
    try {
      const res = await list({ page_id: hexOf(publicPage) }, author.accessToken);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    } finally {
      failure.restore();
    }

    jest.spyOn(crowi.model('Comment'), 'getCommentsByPageId').mockRejectedValueOnce(new Error(''));
    const empty = await list({ page_id: hexOf(publicPage) }, author.accessToken);
    expect([empty.status, empty.body.error.message]).toEqual([400, 'Failed to list comments']);

    // A legacy row with no revision cannot be projected; the TypeError reaches the same 400.
    const broken = await insertRawPage({ status: 'published', grant: 1, creator: author.user._id, redirectTo: null });
    await crowi.model('Comment').collection.insertOne({ page: broken, comment: 'x', createdAt: day(1) } as never);
    const projected = await list({ page_id: hexOf(broken) }, author.accessToken);
    expect(projected.status).toBe(400);
    expect(projected.body.error.code).toBe('INVALID_REQUEST');
    expect(projected.body.error.message).toMatch(/toString/);
  });

  it('writes nothing to the related collections', async () => {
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
      expect((await list({ page_id: hexOf(publicPage) }, scoped(author, ['comments:read']))).status).toBe(200);
    } finally {
      native.restore();
    }
    const touched = ['pages', 'revisions', 'seens', 'likes', 'watchers', 'activities', 'comments', 'users'];
    expect(native.calls.filter((call) => touched.includes(call.collection))).toEqual([]);
  });

  describe.each(['legacy', 'model'] as const)('queries after authorization (%s authority)', (authority) => {
    let withComments: Types.ObjectId;
    let withoutComments: Types.ObjectId;

    beforeAll(async () => {
      if (authority === 'model') {
        const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
        const head = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', author.user._id, 'manage')]);
        withComments = await pageUnder(head, { creator: author.user._id });
        withoutComments = await pageUnder(head, { creator: author.user._id });
      } else {
        withComments = await insertRawPage({ status: 'published', grant: 1, creator: author.user._id, redirectTo: null });
        withoutComments = await insertRawPage({ status: 'published', grant: 1, creator: author.user._id, redirectTo: null });
      }
      await insertComments(withComments, [
        { creator: author.user._id, createdAt: day(1) },
        { creator: suspended.user._id, createdAt: day(2) },
        { creator: deleted.user._id, createdAt: day(3) },
      ]);
      if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    });
    afterAll(async () => {
      setRequestAuthorityForTests(crowi, null);
      await resetNonRootPolicies();
    });

    const countedAfterAuthorization = async (pageId: string) => {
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
        const res = await list({ page_id: pageId }, stranger.accessToken);
        const counts: Record<string, number> = {};
        for (const record of capture.records.slice(boundary)) counts[record.model] = (counts[record.model] ?? 0) + 1;
        return { status: res.status, counts, comments: res.body.comments?.length };
      } finally {
        capture.restore();
        jest.restoreAllMocks();
      }
    };

    it('reads the comments once and every distinct creator in a single User query', async () => {
      expect(await countedAfterAuthorization(hexOf(withComments))).toEqual({ status: 200, counts: { Comment: 1, User: 1 }, comments: 3 });
    });

    it('reads no User for a page without comments, and nothing for a refused page', async () => {
      expect(await countedAfterAuthorization(hexOf(withoutComments))).toEqual({ status: 200, counts: { Comment: 1 }, comments: 0 });
      expect(await countedAfterAuthorization(hexOf(new Types.ObjectId()))).toEqual({ status: 404, counts: {}, comments: undefined });
    });
  });
});
