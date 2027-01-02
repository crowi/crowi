import { Types } from 'mongoose';
import * as evaluator from 'src/service/page-authorization-evaluator';
import * as readAdapter from 'src/service/page-authorization-read';
import { binding, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import * as bookmarkListResponse from 'src/util/bookmark-list-response';
import { authHeaders, createTestUser, createPageViaApi } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

/**
 * RFC-0006 Phase 4 Batch 3 — integration tests for the migrated
 * `bookmark` resource. Wire-format parity is the primary thing under
 * test: the legacy `{ bookmark: null }` fallback for missing / not-
 * granted pages, the `{ ok: true }` no-op delete, pager arithmetic,
 * and the 401 / 400 envelopes from the Hono middleware.
 */

const cleanupPathPrefix = async (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Bookmark = crowi.model('Bookmark');
  const filter = { path: { $regex: `^${prefix}` } };
  const pages = await Page.find(filter).select('_id').lean();
  const pageIds = pages.map((p: { _id: Types.ObjectId }) => p._id);
  await Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter), Bookmark.deleteMany({ page: { $in: pageIds } })]);
};

describe('Routes /api/bookmarks (Hono)', () => {
  const PATH_PREFIX = '/hono-bookmark-test/';
  let accessToken: string;
  let otherAccessToken: string;
  let userId: string;

  beforeAll(async () => {
    const owner = await createTestUser({
      name: 'Bookmark Test',
      username: 'honoBookmarkTester',
      email: 'hono-bookmark-tester@example.com',
    });
    accessToken = owner.accessToken;
    userId = owner.user._id.toString();

    const other = await createTestUser({
      name: 'Bookmark Other',
      username: 'honoBookmarkOther',
      email: 'hono-bookmark-other@example.com',
    });
    otherAccessToken = other.accessToken;
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('GET /api/bookmarks', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/bookmarks').query({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when page_id is not a valid ObjectId', async () => {
      const res = await request(app).get('/api/bookmarks').set(authHeaders(accessToken)).query({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns { bookmark: null } when the user has not bookmarked the page', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}unbookmarked`, '# nope');

      const res = await request(app).get('/api/bookmarks').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark).toBeNull();
    });

    it('returns the bookmark when the user has bookmarked the page', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}bookmarked`, '# yep');

      const addRes = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(addRes.status).toBe(200);
      expect(addRes.body.bookmark).not.toBeNull();

      const res = await request(app).get('/api/bookmarks').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark).not.toBeNull();
      // feature-page-relations-collections D-2 — `Bookmark.findByPageIdAndUserId`
      // never populates `page`, so GET /api/bookmarks returns it as a bare id
      // string (its own response schema), unlike POST /api/bookmarks / GET
      // /api/bookmarks/me which return a populated `PageSchema` object.
      expect(res.body.bookmark.page).toBe(page._id);
      expect(res.body.bookmark.user).toBe(userId);
    });

    // AC-4 — GET /api/bookmarks (unpopulated) never carries likerCount /
    // seenUsersCount / isLiked; it does not route through `pageToResponse`.
    it('AC-4: does not include likerCount / seenUsersCount / isLiked (page is a bare id, D-2)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}bare-id-shape`, '# bare');
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      const res = await request(app).get('/api/bookmarks').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(typeof res.body.bookmark.page).toBe('string');
      expect(res.body.bookmark.likerCount).toBeUndefined();
      expect(res.body.bookmark.seenUsersCount).toBeUndefined();
      expect(res.body.bookmark.isLiked).toBeUndefined();
    });

    it('answers null for a bookmarked page the caller can no longer read', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}lost-read`, '# shared');
      expect((await request(app).post('/api/bookmarks').set(authHeaders(otherAccessToken)).send({ page_id: page._id })).body.bookmark).not.toBeNull();
      expect((await request(app).put('/api/pages/grant').set(authHeaders(accessToken)).send({ page_id: page._id, grant: 4 })).status).toBe(200);

      const res = await request(app).get('/api/bookmarks').set(authHeaders(otherAccessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ bookmark: null });
      expect(await crowi.model('Bookmark').countDocuments({ page: new Types.ObjectId(page._id) })).toBe(1);
    });

    it.each(['draft', 'deleted'])("still returns the bookmark of the caller's own %s page", async (status) => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}own-${status}`, '# own');
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });
      await crowi.model('Page').updateOne({ _id: page._id }, { $set: { status } });

      const res = await request(app).get('/api/bookmarks').set(authHeaders(accessToken)).query({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark.page).toBe(page._id);
    });
  });

  describe('POST /api/bookmarks', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).post('/api/bookmarks').send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when page_id is malformed', async () => {
      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('returns { bookmark: null } when page does not exist (legacy parity)', async () => {
      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: '000000000000000000000000' });

      expect(res.status).toBe(200);
      expect(res.body.bookmark).toBeNull();
    });

    it('creates a bookmark for an accessible page and returns it', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}create`, '# add');

      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark).not.toBeNull();
      expect(res.body.bookmark._id).toBeDefined();
      expect(res.body.bookmark.page._id).toBe(page._id);
      expect(res.body.bookmark.page.path).toBe(page.path);
      expect(res.body.bookmark.page.contentType).toBe('markdown');
      expect(res.body.bookmark.user).toBe(userId);

      const Bookmark = crowi.model('Bookmark');
      const stored = await Bookmark.findOne({ page: page._id, user: userId });
      expect(stored).not.toBeNull();
    });

    it('does not return the page body', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}no-body`, '# body-marker-9f2c');

      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark.page.path).toBe(page.path);
      expect(res.body.bookmark.page.revision).not.toHaveProperty('body');
      expect(JSON.stringify(res.body)).not.toContain('body-marker-9f2c');
    });

    it('returns the page as the same list row GET /bookmarks/me serves', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}same-row`, '# row');

      const added = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });
      const listed = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken));

      const row = listed.body.bookmarks.find((b: { page: { _id: string } }) => b.page._id === page._id).page;
      const addedPage = added.body.bookmark.page;
      // The by-id load also resolves `latestRevision` (a bare id, an optional list-row field); the list query does not.
      expect(
        Object.keys(addedPage)
          .filter((key) => key !== 'latestRevision')
          .sort(),
      ).toEqual(Object.keys(row).sort());
      expect(addedPage.revision).not.toHaveProperty('meta');
      expect(addedPage.revision).not.toHaveProperty('renderedAst');
      const pick = ({ _id, path, contentType, likerCount, isLiked, seenUsersCount }: Record<string, unknown>) => ({
        _id,
        path,
        contentType,
        likerCount,
        isLiked,
        seenUsersCount,
      });
      expect(pick(addedPage)).toEqual(pick(row));
    });

    // AC-4/D-2 — the enriched Page (likerCount/seenUsersCount/isLiked) must
    // survive into the response through `bookmarkToListRowResponse`'s second
    // argument, not `bookmark.toObject().page` (which re-serializes the
    // populated Page sub-document by schema and drops the in-place
    // Object.assign-mutated enrichment fields).
    it('AC-4: the created bookmark carries the enriched Page (likerCount/seenUsersCount/isLiked), not a re-serialized bare page', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}enriched-add`, '# add');
      const Like = crowi.model('Like');
      await Like.add(new Types.ObjectId(page._id), new Types.ObjectId(userId));

      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark.page.likerCount).toBe(1);
      expect(res.body.bookmark.page.isLiked).toBe(true);
      expect(res.body.bookmark.page.seenUsersCount).toBe(0);
    });

    it('AC-SC-6: the nested Page carries the artifact hint (RFC-0020 §1)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}artifact-hint`, '<html></html>');
      const Page = crowi.model('Page');
      await Page.updateOne({ _id: page._id }, { $set: { contentType: 'artifact' } });

      const res = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.bookmark.page.contentType).toBe('artifact');
    });

    it('returns { bookmark: null } when user has no grant on the page', async () => {
      const ownerCreate = await request(app)
        .post('/api/pages')
        .set(authHeaders(accessToken))
        .send({ path: `${PATH_PREFIX}private`, body: '# secret', grant: 4 });
      expect(ownerCreate.status).toBe(200);
      const pageId = ownerCreate.body.page._id;

      const res = await request(app).post('/api/bookmarks').set(authHeaders(otherAccessToken)).send({ page_id: pageId });

      expect(res.status).toBe(200);
      expect(res.body.bookmark).toBeNull();
    });
  });

  describe('DELETE /api/bookmarks', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).delete('/api/bookmarks').send({ page_id: '000000000000000000000000' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when page_id is malformed', async () => {
      const res = await request(app).delete('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: 'not-an-objectid' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_PAGE_ID');
    });

    it('removes an existing bookmark and returns { ok: true }', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}remove`, '# rm');
      const addRes = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });
      expect(addRes.status).toBe(200);
      expect(addRes.body.bookmark).not.toBeNull();

      const res = await request(app).delete('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      const Bookmark = crowi.model('Bookmark');
      const stored = await Bookmark.findOne({ page: page._id, user: userId });
      expect(stored).toBeNull();
    });

    it('returns { ok: true } even when no bookmark existed (legacy parity)', async () => {
      const page = await createPageViaApi(accessToken, `${PATH_PREFIX}remove-noop`, '# rm-noop');

      const res = await request(app).delete('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: page._id });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });
  });

  describe('GET /api/bookmarks/me', () => {
    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/bookmarks/me');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns the current user bookmarks paginated', async () => {
      const pageA = await createPageViaApi(accessToken, `${PATH_PREFIX}list-a`, '# a');
      const pageB = await createPageViaApi(accessToken, `${PATH_PREFIX}list-b`, '# b');
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: pageA._id });
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: pageB._id });

      const res = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.bookmarks.length).toBeGreaterThanOrEqual(2);
      expect(res.body.total).toBeGreaterThanOrEqual(2);
      const paths = res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path);
      expect(paths).toContain(pageA.path);
      expect(paths).toContain(pageB.path);
      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
    });

    // AC-4/D-2 — same as the POST /api/bookmarks case: the batch-enriched
    // Page for each bookmark row must carry real likerCount/seenUsersCount/
    // isLiked, resolved via the id-keyed Map (never `bookmark.toObject().page`).
    it('AC-4: each listed bookmark carries its OWN enriched Page (likerCount/seenUsersCount/isLiked)', async () => {
      const likedPage = await createPageViaApi(accessToken, `${PATH_PREFIX}me-enriched-liked`, '# liked');
      const plainPage = await createPageViaApi(accessToken, `${PATH_PREFIX}me-enriched-plain`, '# plain');
      const Like = crowi.model('Like');
      await Like.add(new Types.ObjectId(likedPage._id), new Types.ObjectId(userId));
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: likedPage._id });
      await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: plainPage._id });

      const res = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      const byPath = new Map<string, { likerCount: number; isLiked: boolean }>(
        res.body.bookmarks.map((b: { page: { path: string; likerCount: number; isLiked: boolean } }) => [b.page.path, b.page]),
      );
      expect(byPath.get(likedPage.path)?.likerCount).toBe(1);
      expect(byPath.get(likedPage.path)?.isLiked).toBe(true);
      expect(byPath.get(plainPage.path)?.likerCount).toBe(0);
      expect(byPath.get(plainPage.path)?.isLiked).toBe(false);
    });

    it('honors limit / offset and computes pager.next correctly', async () => {
      const pageA = await createPageViaApi(accessToken, `${PATH_PREFIX}page-a`, '# a');
      const pageB = await createPageViaApi(accessToken, `${PATH_PREFIX}page-b`, '# b');
      const pageC = await createPageViaApi(accessToken, `${PATH_PREFIX}page-c`, '# c');
      for (const p of [pageA, pageB, pageC]) {
        const addRes = await request(app).post('/api/bookmarks').set(authHeaders(accessToken)).send({ page_id: p._id });
        expect(addRes.status).toBe(200);
      }

      const res = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken)).query({ limit: 2, offset: 0 });

      expect(res.status).toBe(200);
      expect(res.body.bookmarks).toHaveLength(2);
      expect(res.body.total).toBeGreaterThanOrEqual(3);
      expect(res.body.pager.prev).toBeNull();
      expect(res.body.pager.next).toBe(2);
      expect(res.body.pager.offset).toBe(0);

      const second = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken)).query({ limit: 2, offset: 2 });
      expect(second.status).toBe(200);
      expect(second.body.pager.prev).toBe(0);
      expect(second.body.pager.offset).toBe(2);
    });
  });

  it('adding a bookmark and listing them return page rows, so both also need pages:read', async () => {
    const tokenWith = (...scopes: ('bookmarks:read' | 'bookmarks:write' | 'pages:read')[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ user: { _id: userId } as never, scopes, clientId: 'crowi-cli' });
    const page = await createPageViaApi(accessToken, `${PATH_PREFIX}scopes`, '# scopes');
    const add = (token: string) => request(app).post('/api/bookmarks').set(authHeaders(token)).send({ page_id: page._id });
    const list = (token: string) => request(app).get('/api/bookmarks/me').set(authHeaders(token));

    for (const refused of [await add(tokenWith('bookmarks:write')), await list(tokenWith('bookmarks:read'))]) {
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatchObject({ code: 'INSUFFICIENT_SCOPE', details: { requiredScope: 'pages:read' } });
    }
    expect(await crowi.model('Bookmark').countDocuments({ page: new Types.ObjectId(page._id) })).toBe(0);
    expect((await add(tokenWith('bookmarks:write', 'pages:read'))).status).toBe(200);
    expect((await list(tokenWith('bookmarks:read', 'pages:read'))).status).toBe(200);
    // Neither returns anything of the page.
    const own = tokenWith('bookmarks:write');
    expect((await request(app).get('/api/bookmarks').set(authHeaders(own)).query({ page_id: page._id })).status).toBe(200);
    expect((await request(app).delete('/api/bookmarks').set(authHeaders(own)).send({ page_id: page._id })).status).toBe(200);
  });

  describe('GET /api/bookmarks/me — readable public Pages only (RFC-0026 B-2 / B-3)', () => {
    const pages = () => crowi.model('Page').collection;
    const bookmarks = () => crowi.model('Bookmark').collection;
    let n = 0;

    /** A raw Page shaped by `fields`, bookmarked by the tester at a distinct time (later rows list first). */
    const bookmarked = async (fields: Record<string, unknown>, opts: { page?: boolean } = {}) => {
      n += 1;
      const pageId = new Types.ObjectId();
      const path = `${PATH_PREFIX}b2-${n}`;
      if (opts.page !== false) {
        await pages().insertOne({ _id: pageId, path, status: 'published', grant: 1, creator: new Types.ObjectId(userId), redirectTo: null, ...fields });
      }
      await bookmarks().insertOne({ page: pageId, user: new Types.ObjectId(userId), createdAt: new Date(Date.UTC(2030, 0, 1) + n * 1000) });
      return { pageId, path };
    };

    afterEach(async () => {
      await bookmarks().deleteMany({ user: new Types.ObjectId(userId) });
    });

    describe('B-2 / B-3 の自分の一覧・publicOnly・dangling・raw total・D-4(9)(10)', () => {
      describe('keeps own drafts and trashed Pages, drops stubs, foreign drafts, marked, private and dangling bookmarks, and counts the stored rows', () => {
        it('B-2 / B-3 の自分の一覧・publicOnly・dangling・raw total・D-4(9)(10)', async () => {
          const ownDraft = await bookmarked({ status: 'draft' });
          const trashed = await bookmarked({ status: 'deleted' });
          const plain = await bookmarked({});
          await bookmarked({ redirectTo: `${PATH_PREFIX}elsewhere` });
          await bookmarked({ status: 'draft', creator: new Types.ObjectId() });
          await bookmarked({ accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
          await bookmarked({ grant: 4 });
          await bookmarked({}, { page: false });

          const res = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken)).query({ limit: 20, offset: 0 });
          expect(res.status).toBe(200);
          expect(res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([plain.path, trashed.path, ownDraft.path]);
          // `total` is the stored bookmark rows, not the readable Pages.
          expect(res.body.total).toBe(8);
        });
      });

      describe('pages over the stored rows, so a page of results may come back short without refilling it', () => {
        it('B-2 / B-3 の自分の一覧・publicOnly・dangling・raw total・D-4(9)(10)', async () => {
          await bookmarked({});
          await bookmarked({ grant: 4 });
          const newest = await bookmarked({});
          const res = await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken)).query({ limit: 2, offset: 0 });
          expect(res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([newest.path]);
          expect(res.body.total).toBe(3);
        });
      });
    });

    const listMine = async () =>
      (await request(app).get('/api/bookmarks/me').set(authHeaders(accessToken)).query({ limit: 20, offset: 0 })).body.bookmarks.map(
        (b: { page: { path: string } }) => b.page.path,
      );

    describe('drops a bookmarked redirect stub and keeps the readable Page next to it', () => {
      it('D-4(9) の自分のbookmark一覧のstub除外', async () => {
        const plain = await bookmarked({});
        const stub = await bookmarked({ redirectTo: `${PATH_PREFIX}elsewhere` });
        const listed = await listMine();
        expect(listed).toContain(plain.path);
        expect(listed).not.toContain(stub.path);
      });
    });

    describe('drops a public foreign draft, keeps a public own draft, and drops an own private Page by publicOnly', () => {
      it('D-4(10) のpublic foreign draft除外、own draftとpublicOnlyの対比', async () => {
        const ownDraft = await bookmarked({ status: 'draft' });
        const foreignDraft = await bookmarked({ status: 'draft', creator: new Types.ObjectId() });
        const ownPrivate = await bookmarked({ grant: 4 });
        const listed = await listMine();
        expect(listed).toContain(ownDraft.path);
        expect(listed).not.toContain(foreignDraft.path);
        expect(listed).not.toContain(ownPrivate.path);
      });
    });
  });
  describe('GET /api/bookmarks/me — window, authority and failure boundaries', () => {
    const ROOT = `${PATH_PREFIX}boundaries`;
    const pages = () => collectionOf('pages');
    const bookmarks = () => collectionOf('bookmarks');
    const mine = () => ({ user: new Types.ObjectId(userId) });
    const get = (query: Record<string, unknown> = { limit: 50, offset: 0 }, token = accessToken) =>
      request(app).get('/api/bookmarks/me').set(authHeaders(token)).query(query);
    let n = 0;
    const store = async (fields: Record<string, unknown>) => {
      n += 1;
      const _id = new Types.ObjectId();
      await pages().insertOne({ _id, path: `${ROOT}/p-${n}`, status: 'published', grant: 1, creator: new Types.ObjectId(userId), redirectTo: null, ...fields });
      await bookmarks().insertOne({ page: _id, user: new Types.ObjectId(userId), createdAt: new Date(Date.UTC(2031, 0, 1) + n * 1000) });
      return { _id, path: `${ROOT}/p-${n}` };
    };

    afterEach(async () => {
      jest.restoreAllMocks();
      await pages().deleteMany({ path: { $regex: `^${ROOT}` } });
      await bookmarks().deleteMany(mine());
    });

    it('keeps the stored window arithmetic at the edges: 0, negative, fractional and out-of-range inputs', async () => {
      await store({});
      await store({});
      await store({});
      const probe = async (query: Record<string, unknown>) => {
        const res = await get(query);
        return { status: res.status, rows: res.body.bookmarks?.length, total: res.body.total, pager: res.body.pager, code: res.body.error?.code };
      };
      // limit and offset fall back to their defaults (50, 0) in the stored read when they are 0, and the pager keeps the validated values.
      expect(await probe({})).toEqual({ status: 200, rows: 3, total: 3, pager: { prev: null, next: null, offset: 0 }, code: undefined });
      expect((await probe({ limit: 0 })).rows).toBe(3);
      expect(await probe({ limit: 2, offset: 5 })).toMatchObject({ status: 200, rows: 0, total: 3, pager: { prev: 3, next: null, offset: 5 } });
      expect((await probe({ limit: 'abc' })).status).toBe(400);
      // Nothing is clamped or rounded: the stored read takes the values as given (a negative limit is a single-batch limit, a negative skip is refused).
      expect(await probe({ limit: -1 })).toMatchObject({ status: 200, rows: 1, total: 3, pager: { prev: null, next: null, offset: 0 } });
      expect(await probe({ offset: -1 })).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
      expect(await probe({ limit: 1.5 })).toMatchObject({ status: 200, rows: 1, total: 3, pager: { prev: null, next: 1.5, offset: 0 } });
      expect(await probe({ offset: 1.5 })).toMatchObject({ status: 200, rows: 2, total: 3, pager: { prev: 0, next: null, offset: 1.5 } });
      expect(await probe({ limit: 0, offset: 1 })).toMatchObject({ status: 200, rows: 2, total: 3, pager: { prev: 1, next: null, offset: 1 } });
    });

    it('lists the healthy Pages and drops only the one whose policy cannot be resolved, under model authority', async () => {
      await helpers.enableArmsForTest('model-authority');
      evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
          const actor = { _id: new Types.ObjectId(userId) };
          const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
          const healthy = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', actor._id, 'manage')]);
          const broken = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', actor._id, 'manage')]);
          await collectionOf('pageaccessgrants').updateOne({ policyId: broken._id, principalType: 'user' }, { $set: { level: 'read' } });
          const good = await hierarchy.readyPage(`${ROOT}/good`, actor, { head: healthy });
          await bookmarks().insertOne({ page: good._id, user: actor._id, createdAt: new Date(Date.UTC(2031, 0, 1)) });
          expect((await get()).body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([`${ROOT}/good`]);

          const bad = await hierarchy.readyPage(`${ROOT}/bad`, actor, { head: broken });
          await bookmarks().insertOne({ page: bad._id, user: actor._id, createdAt: new Date(Date.UTC(2031, 0, 2)) });
          const res = await get();
          expect(res.status).toBe(200);
          expect(res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([`${ROOT}/good`]);
          expect(res.body.total).toBe(2);
        });
      } finally {
        evaluator.setRequestAuthorityForTests(crowi, null);
        await cutover.resetCutover(crowi);
        await helpers.resetArmsForTest();
        await resetNonRootPolicies();
      }
    });

    it('drops a row whose stored user or id is unusable when its Page is not readable or not public, and lists the rest', async () => {
      const ok = await store({});
      const priv = await hierarchy.readyPage(`${ROOT}/priv`, { _id: new Types.ObjectId(userId) }, { grant: crowi.model('Page').GRANT_OWNER });
      const foreign = { _id: new Types.ObjectId() };
      await pages().insertOne({ _id: foreign._id, path: `${ROOT}/foreign`, status: 'draft', grant: 1, creator: new Types.ObjectId(), redirectTo: null });
      await bookmarks().insertOne({ page: priv._id, user: [new Types.ObjectId(userId), new Types.ObjectId()], createdAt: new Date(Date.UTC(2032, 0, 1)) });
      await bookmarks().insertOne({
        _id: 'not-an-object-id' as never,
        page: foreign._id,
        user: new Types.ObjectId(userId),
        createdAt: new Date(Date.UTC(2032, 0, 2)),
      });
      const res = await get();
      expect(res.status).toBe(200);
      expect(res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([ok.path]);
      expect(res.body.total).toBe(3);
    });

    it('is the same fixed 500 whichever read fails, without the failure text', async () => {
      await store({});
      const Bookmark = crowi.model('Bookmark');
      // The count goes last: a failure there leaves the read it ran beside finishing in the background, which would
      // otherwise consume the next injected failure.
      const failures: Array<[string, () => jest.SpyInstance]> = [
        [
          'the window read',
          () =>
            jest.spyOn(Bookmark, 'find').mockImplementationOnce(() => {
              throw new Error('secret failure');
            }),
        ],
        ['the authorization', () => jest.spyOn(readAdapter, 'authorizeCandidatePagesRead').mockRejectedValueOnce(new Error('secret failure'))],
        ['the relation counts', () => jest.spyOn(crowi.model('Like'), 'getCountsByPageIds').mockRejectedValueOnce(new Error('secret failure'))],
        [
          'the row mapper',
          () =>
            jest.spyOn(bookmarkListResponse, 'toBookmarkListRowResponse').mockImplementationOnce(() => {
              throw new Error('secret failure');
            }),
        ],
        [
          'the count',
          () =>
            jest.spyOn(Bookmark, 'countDocuments').mockImplementationOnce(() => {
              throw new Error('secret failure');
            }),
        ],
      ];
      for (const [name, inject] of failures) {
        const spy = inject();
        try {
          const res = await get();
          expect({ name, status: res.status }).toEqual({ name, status: 500 });
          expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
          expect(JSON.stringify(res.body)).not.toContain('secret');
        } finally {
          spy.mockRestore();
        }
      }
    });

    it('answers 500 when the model authority is unstable for the Pages, an empty 200 when it is denied, and the legacy answer when only the shadow is unstable', async () => {
      const shown = await store({});
      const realResolve = evaluator.resolveModelAccessContext;
      const resolveWith = (answer: unknown) =>
        jest
          .spyOn(evaluator, 'resolveModelAccessContext')
          .mockImplementation(async (...args) => (args[2].kind === 'page' ? (answer as never) : realResolve(...args)));

      await helpers.enableArmsForTest('model-authority');
      evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
          const unstable = resolveWith({ kind: 'unstable' });
          const failed = await get();
          expect(failed.status).toBe(500);
          expect(failed.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
          unstable.mockRestore();

          const denied = resolveWith({ kind: 'denied' });
          const empty = await get();
          expect(empty.status).toBe(200);
          expect(empty.body.bookmarks).toEqual([]);
          expect(empty.body.total).toBe(1);
          denied.mockRestore();
        });
        await cutover.withCutoverSnapshot(crowi, { mode: 'compare' }, async () => {
          evaluator.setRequestAuthorityForTests(crowi, null);
          resolveWith({ kind: 'unstable' });
          const res = await get();
          expect(res.status).toBe(200);
          expect(res.body.bookmarks.map((b: { page: { path: string } }) => b.page.path)).toEqual([shown.path]);
        });
      } finally {
        evaluator.setRequestAuthorityForTests(crowi, null);
        await cutover.resetCutover(crowi);
        await helpers.resetArmsForTest();
      }
    });

    it('needs both bookmarks:read and pages:read, or the umbrella read scope', async () => {
      const sign = (scopes: string[]) =>
        createJwtUtil(crowi).signOauthAccessToken({
          apiCredentialVersion: 1,
          user: { _id: new Types.ObjectId(userId) } as never,
          scopes: scopes as never,
          clientId: 'crowi-cli',
        });
      expect((await get({}, sign(['pages:read']))).status).toBe(403);
      expect((await get({}, sign(['bookmarks:read']))).status).toBe(403);
      expect((await get({}, sign(['bookmarks:read', 'pages:read']))).status).toBe(200);
      expect((await get({}, sign(['read']))).status).toBe(200);
    });
  });
});

describe('Routes /api/bookmarks — removal from a Page no longer readable (RFC-0026 mutation leaf)', () => {
  const PATH_PREFIX = '/hono-bookmark-levels/';

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

  describe('M-8 の読めなくなったPageから自分のBookmarkを削除可能', () => {
    it("removes the actor's own bookmark of a Page they can no longer read, and nobody else's", async () => {
      const Bookmark = crowi.model('Bookmark');
      const owner = await createTestUser({ name: 'Bookmark Levels Owner', username: 'bookmarkLevelsOwner', email: 'bookmark-levels-owner@example.com' });
      const reader = await createTestUser({ name: 'Bookmark Levels Reader', username: 'bookmarkLevelsReader', email: 'bookmark-levels-reader@example.com' });
      const page = await createPageViaApi(owner.accessToken, `${PATH_PREFIX}shared`, '# shared');
      expect((await request(app).post('/api/bookmarks').set(authHeaders(reader.accessToken)).send({ page_id: page._id })).status).toBe(200);
      expect((await request(app).post('/api/bookmarks').set(authHeaders(owner.accessToken)).send({ page_id: page._id })).status).toBe(200);
      // The owner makes the Page private: the reader can no longer read it, nor add a bookmark.
      expect((await request(app).put('/api/pages/grant').set(authHeaders(owner.accessToken)).send({ page_id: page._id, grant: 4 })).status).toBe(200);
      // (The add endpoint answers a refused Page with an empty bookmark, as it always has.)
      expect((await request(app).post('/api/bookmarks').set(authHeaders(reader.accessToken)).send({ page_id: page._id })).body.bookmark).toBeNull();
      // Removing their own bookmark is still allowed; only their own relation row goes.
      expect((await request(app).delete('/api/bookmarks').set(authHeaders(reader.accessToken)).send({ page_id: page._id })).status).toBe(200);
      expect(await Bookmark.countDocuments({ page: new Types.ObjectId(page._id), user: reader.user._id })).toBe(0);
      expect(await Bookmark.countDocuments({ page: new Types.ObjectId(page._id), user: owner.user._id })).toBe(1);
    });
  });
});
