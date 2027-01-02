import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import * as evaluator from 'src/service/page-authorization-evaluator';
import * as readAdapter from 'src/service/page-authorization-read';
import { binding, captureQueries, collectionOf, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as pageWriteHelpers from 'src/test/page-write-helpers';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { memberListFixture, memberListLegacyFixture, memberListUnicodeFixture, MEMBER_LIST_ORDER } from 'src/test/member-list-repository-contract';
import { seedMemberListFixture } from 'src/test/member-list-seed';
import { app, crowi, Fixture } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { creationFor } from 'src/test/page-write-helpers';
import * as bookmarkListResponse from 'src/util/bookmark-list-response';
import request from 'supertest';

/**
 * RFC-0006 Phase 4 Batch 2 — integration tests for the migrated `user`
 * resource (4 endpoints behind `createJwtAuth`).
 *
 * The legacy ts-rest handler returned 401 manually; the Hono port lets
 * the middleware do it uniformly, so we verify both shapes here. The
 * 404 envelope (`USER_NOT_FOUND`) covers "no document" and non-viewable
 * accounts (deleted / invited / registered). Active and suspended users
 * are shown, since a suspended author's pages stay browseable — we test
 * both branches.
 *
 * `GET /user/:username/subpages` (feature-user-page-subpages-tab) is a
 * path-rooted, fully-recursive listing under `/user/:username/` — distinct
 * from the creator-rooted `pages` above. Every route that returns page rows
 * requires BOTH `profile:read` and `pages:read`, and is exercised against the
 * real, parameter-expanded URL so the AND-stacked `applyScope` calls actually
 * match — see the "scope boundary" describe block and the profile one after it.
 */

const seedActiveUser = async (info: { name: string; username: string; email: string; password: string }) => {
  const User = crowi.model('User');
  await User.deleteMany({ $or: [{ email: info.email }, { username: info.username }] });
  return new Promise<{ user: UserDocument; accessToken: string }>((resolve, reject) => {
    User.createUserByEmailAndPassword(info.name, info.username, info.email, info.password, 'en', async (err, user) => {
      if (err) return reject(err);
      user.status = User.STATUS_ACTIVE;
      await user.save();
      const accessToken = createJwtUtil(crowi).generateTokens(user).accessToken;
      resolve({ user, accessToken });
    });
  });
};

describe('Routes /api/user (Hono)', () => {
  const Config = () => crowi.model('Config');
  const User = () => crowi.model('User');
  const Page = () => crowi.model('Page');
  const Bookmark = () => crowi.model('Bookmark');

  const TARGET_EMAIL = 'user-target@example.com';
  const TARGET_USERNAME = 'user-target';
  const VIEWER_EMAIL = 'user-viewer@example.com';
  const VIEWER_USERNAME = 'user-viewer';

  let targetUser: UserDocument;
  let viewerToken: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    // Snapshot the shared crowi config before wiping it (afterAll restores it
    // to the as-discovered installed state rather than leaving it empty).
    configSnapshot = await snapshotCrowiConfig(crowi);
    await Config().deleteMany({ ns: 'crowi' });
    await Config().applicationInstall();
    await crowi.getConfigService().load();

    const target = await seedActiveUser({ name: 'Target', username: TARGET_USERNAME, email: TARGET_EMAIL, password: 'Password!1' });
    targetUser = target.user;
    const viewer = await seedActiveUser({ name: 'Viewer', username: VIEWER_USERNAME, email: VIEWER_EMAIL, password: 'Password!1' });
    viewerToken = viewer.accessToken;

    // Create a single public page owned by the target user so the
    // counts / lists are non-empty.
    await Page().createPage(`/user/${TARGET_USERNAME}/notes`, 'hello world', targetUser, { creation: creationFor(targetUser) });

    // Create one bookmark owned by the target user (any page is fine).
    await Bookmark().add(await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` }), targetUser);
  });

  afterAll(async () => {
    await Page().deleteMany({ creator: targetUser._id });
    await Bookmark().deleteMany({ user: targetUser._id });
    await User().deleteMany({ $or: [{ email: TARGET_EMAIL }, { email: VIEWER_EMAIL }] });
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  describe('GET /user/:username', () => {
    it('returns the target user profile with counts and recent activity', async () => {
      const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ username: TARGET_USERNAME, name: 'Target' });
      expect(res.body.createdPagesCount).toBeGreaterThanOrEqual(1);
      expect(res.body.bookmarksCount).toBeGreaterThanOrEqual(1);
      // feature-profile-stats-and-page-total — the fixture user in this
      // outer describe block never likes/comments, so both are exactly 0
      // here; the dedicated describe block below pins non-zero exact counts.
      expect(res.body.likesCount).toBe(0);
      expect(res.body.commentsCount).toBe(0);
      expect(Array.isArray(res.body.recentPages)).toBe(true);
      expect(Array.isArray(res.body.recentBookmarks)).toBe(true);
    });

    // AC-4/D-2 — `isLiked` on `recentPages` / `recentBookmarks[].page` must
    // reflect the REQUESTING VIEWER's own membership, never the profile
    // owner's (a `targetUser`-scoped helper call would flip this).
    it('AC-4: recentPages/recentBookmarks isLiked reflects the viewer, not the profile owner', async () => {
      const Like = crowi.model('Like');
      const notesPage = await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` });
      await Like.add(notesPage._id, targetUser._id); // the OWNER likes their own page
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);
        const recentPage = res.body.recentPages.find((p: { _id: string }) => p._id === notesPage._id.toString());
        expect(recentPage).toBeDefined();
        expect(recentPage.likerCount).toBe(1);
        // The VIEWER (not the owner) is asking — they have not liked it.
        expect(recentPage.isLiked).toBe(false);

        const bookmarkEntry = res.body.recentBookmarks.find((b: { page: { _id: string } }) => b.page._id === notesPage._id.toString());
        expect(bookmarkEntry?.page.isLiked).toBe(false);
        expect(bookmarkEntry?.page.likerCount).toBe(1);
      } finally {
        await Like.removeByPageId(notesPage._id);
      }
    });

    // AC-4/D-2 — each `recentBookmarks[i].page` must be resolved via the
    // id-keyed Map, never a positional zip against the (differently
    // ordered/sized) `recentPages` enrichment array. A same-page value
    // used across BOTH arrays with distinguishable likerCounts is what
    // makes an index-zip bug observable.
    it('AC-4: each recentBookmarks[i] carries its OWN page (not zipped by array position with recentPages)', async () => {
      const Like = crowi.model('Like');
      const notesPage = await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` });
      // A 2nd page owned by target, appearing in recentPages but NEVER
      // bookmarked — recentPages has 2 entries, recentBookmarks has 1, so
      // an index-based zip would misalign immediately.
      const secondPage = await Page().createPage(`/user/${TARGET_USERNAME}/second`, 'second page', targetUser, { creation: creationFor(targetUser) });
      await Like.add(notesPage._id, targetUser._id);
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);

        expect(res.body.recentBookmarks).toHaveLength(1);
        expect(res.body.recentBookmarks[0].page._id).toBe(notesPage._id.toString());
        expect(res.body.recentBookmarks[0].page.likerCount).toBe(1);

        const recentSecond = res.body.recentPages.find((p: { _id: string }) => p._id === secondPage._id.toString());
        expect(recentSecond?.likerCount).toBe(0);
      } finally {
        await Like.removeByPageId(notesPage._id);
        await Page().deleteOne({ _id: secondPage._id });
      }
    });

    it('AC-SC-6: recentPages / recentBookmarks[].page surface the artifact hint (RFC-0020 §1)', async () => {
      const seeded = await seedStoredArtifactPage({ path: `/user/${TARGET_USERNAME}/artifact-hint`, body: '<html></html>', userId: targetUser._id });
      const artifactPage = await Page().findById(seeded.pageId);
      await Bookmark().add(artifactPage, targetUser);
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);

        const recentPage = res.body.recentPages.find((p: { _id: string }) => p._id === artifactPage._id.toString());
        expect(recentPage?.contentType).toBe('artifact');

        const bookmarkEntry = res.body.recentBookmarks.find((b: { page: { _id: string } }) => b.page._id === artifactPage._id.toString());
        expect(bookmarkEntry?.page.contentType).toBe('artifact');

        const notesPage = await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` });
        const markdownRecent = res.body.recentPages.find((p: { _id: string }) => p._id === notesPage._id.toString());
        expect(markdownRecent?.contentType).toBe('markdown');
      } finally {
        await Bookmark().deleteOne({ page: artifactPage._id, user: targetUser._id });
        await Page().deleteOne({ _id: artifactPage._id });
      }
    });

    it('returns 404 USER_NOT_FOUND for an unknown username', async () => {
      const res = await request(app).get('/api/user/no-such-user').set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });

    it('shows the profile of a suspended user (their pages stay browseable)', async () => {
      // Suspend the target user, hit the endpoint, then restore — keeps
      // the rest of the suite's state intact.
      const original = targetUser.status;
      targetUser.status = User().STATUS_SUSPENDED;
      await targetUser.save();
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);
        expect(res.body.user).toMatchObject({ username: TARGET_USERNAME, name: 'Target' });
      } finally {
        targetUser.status = original;
        await targetUser.save();
      }
    });

    it('returns 404 USER_NOT_FOUND for a non-viewable (registered) user', async () => {
      // Registered/invited placeholders never had a real profile — they
      // stay hidden behind the same 404 envelope as an unknown username.
      const original = targetUser.status;
      targetUser.status = User().STATUS_REGISTERED;
      await targetUser.save();
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('USER_NOT_FOUND');
      } finally {
        targetUser.status = original;
        await targetUser.save();
      }
    });

    it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
      const res = await request(app).get(`/api/user/${TARGET_USERNAME}`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });
  });

  /**
   * feature-profile-stats-and-page-total — `likesCount` / `commentsCount`
   * are the target user's OWN actions (pages they liked, comments they
   * wrote), never activity their own pages received from others. A
   * dedicated fixture set is used here (rather than the outer describe's
   * shared `targetUser`) so the exact counts in the acceptance criteria
   * (2 likes, 3 comments) are pinned without coupling to other tests'
   * side effects on the shared fixture.
   */
  describe('GET /user/:username — likesCount / commentsCount (feature-profile-stats-and-page-total)', () => {
    const PATH_PREFIX = '/hono-user-profile-stats-test/';
    const STATS_USERNAME = 'profile-stats-user';
    const STATS_EMAIL = 'profile-stats-user@example.com';
    const OTHER_USERNAME = 'profile-stats-other';
    const OTHER_EMAIL = 'profile-stats-other@example.com';

    let statsUser: UserDocument;
    let statsToken: string;
    let otherToken: string;

    beforeAll(async () => {
      const stats = await seedActiveUser({ name: 'Stats User', username: STATS_USERNAME, email: STATS_EMAIL, password: 'Password!1' });
      statsUser = stats.user;
      statsToken = stats.accessToken;
      const other = await seedActiveUser({ name: 'Stats Other', username: OTHER_USERNAME, email: OTHER_EMAIL, password: 'Password!1' });
      otherToken = other.accessToken;
    });

    afterEach(async () => {
      const pages = await Page()
        .find({ path: { $regex: `^${PATH_PREFIX}` } })
        .select('_id');
      const pageIds = pages.map((p: { _id: unknown }) => p._id);
      const Comment = crowi.model('Comment');
      await Promise.all([Comment.deleteMany({ page: { $in: pageIds } }), Page().deleteMany({ path: { $regex: `^${PATH_PREFIX}` } })]);
    });

    afterAll(async () => {
      await User().deleteMany({ $or: [{ email: STATS_EMAIL }, { email: OTHER_EMAIL }] });
    });

    // Seeds a page (owned by `otherToken`, GRANT_PUBLIC by default) and
    // returns its id + latest revision id.
    const createStatsPage = async (name: string) => {
      const res = await request(app)
        .post('/api/pages')
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ path: `${PATH_PREFIX}${name}`, body: `# ${name}` });
      expect(res.status).toBe(200);
      return { id: res.body.page._id as string, revisionId: res.body.page.revision._id as string };
    };

    it("counts only the target user's own likes/comments: dedupes a repeat like, excludes an unliked page, and excludes another user's likes/comments", async () => {
      const pageA = await createStatsPage('a');
      const pageB = await createStatsPage('b');
      const pageC = await createStatsPage('c'); // liked then unliked — must not count
      const pageD = await createStatsPage('d'); // only `other` interacts with this one

      const statsAuth = { Authorization: `Bearer ${statsToken}` };
      const otherAuth = { Authorization: `Bearer ${otherToken}` };

      // statsUser likes 2 distinct pages; a repeat like on pageA must not double-count.
      await request(app).post('/api/pages/like').set(statsAuth).send({ page_id: pageA.id });
      await request(app).post('/api/pages/like').set(statsAuth).send({ page_id: pageB.id });
      await request(app).post('/api/pages/like').set(statsAuth).send({ page_id: pageA.id });

      // statsUser likes pageC, then unlikes it — must not count.
      const likeC = await request(app).post('/api/pages/like').set(statsAuth).send({ page_id: pageC.id });
      expect(likeC.status).toBe(200);
      const unlikeC = await request(app).post('/api/pages/unlike').set(statsAuth).send({ page_id: pageC.id });
      expect(unlikeC.status).toBe(200);

      // `other` likes pageD — must never count toward statsUser.
      const otherLike = await request(app).post('/api/pages/like').set(otherAuth).send({ page_id: pageD.id });
      expect(otherLike.status).toBe(200);

      // statsUser writes 3 comments (one on each of pageA/B/C).
      for (const page of [pageA, pageB, pageC]) {
        const res = await request(app)
          .post('/api/comments')
          .set(statsAuth)
          .send({ page_id: page.id, revision_id: page.revisionId, comment: `stats comment on ${page.id}` });
        expect(res.status).toBe(200);
      }
      // `other` writes a comment on pageD — must never count toward statsUser.
      const otherComment = await request(app)
        .post('/api/comments')
        .set(otherAuth)
        .send({ page_id: pageD.id, revision_id: pageD.revisionId, comment: 'other comment' });
      expect(otherComment.status).toBe(200);

      const res = await request(app).get(`/api/user/${STATS_USERNAME}`).set(statsAuth);
      expect(res.status).toBe(200);
      expect(res.body.likesCount).toBe(2);
      expect(res.body.commentsCount).toBe(3);
      // Existing counts still return as before (shape parity).
      expect(typeof res.body.createdPagesCount).toBe('number');
      expect(typeof res.body.bookmarksCount).toBe('number');
    });

    it('computes likesCount via Like.countByUserId (D-6 existence-filtered aggregate) / commentsCount via Comment.countDocuments({ creator }) — DB-side counts, never an app-side scan', async () => {
      const Like = crowi.model('Like');
      const likeCountSpy = jest.spyOn(Like, 'countByUserId');
      const Comment = crowi.model('Comment');
      const commentCountSpy = jest.spyOn(Comment, 'countDocuments');
      try {
        const res = await request(app).get(`/api/user/${STATS_USERNAME}`).set('Authorization', `Bearer ${statsToken}`);
        expect(res.status).toBe(200);

        expect(likeCountSpy).toHaveBeenCalledWith(statsUser._id);
        expect(commentCountSpy).toHaveBeenCalledWith({ creator: statsUser._id });
      } finally {
        likeCountSpy.mockRestore();
        commentCountSpy.mockRestore();
      }
    });

    it("counts a like/comment on a page the REQUESTING viewer cannot read — likesCount/commentsCount are the target user's own actions, never re-filtered by the current viewer's own grants", async () => {
      const before = await request(app).get(`/api/user/${STATS_USERNAME}`).set('Authorization', `Bearer ${statsToken}`);
      expect(before.status).toBe(200);
      const likesBefore = before.body.likesCount as number;
      const commentsBefore = before.body.commentsCount as number;

      // Restricted to statsUser only — no third party (creator or
      // grantedUsers) can read it via GET /pages(/list).
      const [restrictedPage] = await Fixture.generate('Page', [
        {
          path: `${PATH_PREFIX}viewer-cannot-read`,
          grant: Page().GRANT_RESTRICTED,
          grantedUsers: [statsUser._id],
          creator: statsUser._id,
          status: 'published',
        },
      ]);
      const Like = crowi.model('Like');
      await Like.add(restrictedPage._id, statsUser._id);
      await Fixture.generate('Comment', [{ page: restrictedPage._id, creator: statsUser._id, comment: 'stats comment on a page the viewer cannot read' }]);

      const stranger = await createTestUser({
        name: 'Profile Stats Stranger',
        username: 'profile-stats-stranger',
        email: 'profile-stats-stranger@example.com',
      });

      // `stranger` is neither the creator nor in `grantedUsers` — the page
      // above is invisible to them. likesCount/commentsCount must still
      // include it: they describe statsUser's OWN actions, independent of
      // who is asking (spec §プロフィール統計の主語).
      const res = await request(app).get(`/api/user/${STATS_USERNAME}`).set('Authorization', `Bearer ${stranger.accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body.likesCount).toBe(likesBefore + 1);
      expect(res.body.commentsCount).toBe(commentsBefore + 1);
    });

    // AC-7/D-6 — a `likes` row surviving a failed post-delete Like cleanup
    // (orphan: its Page no longer exists) must not inflate `likesCount`.
    it('AC-7: an orphan Like row pointing at a non-existent Page is excluded from likesCount (D-6 existence filter)', async () => {
      const before = await request(app).get(`/api/user/${STATS_USERNAME}`).set('Authorization', `Bearer ${statsToken}`);
      expect(before.status).toBe(200);
      const likesBefore = before.body.likesCount as number;

      const Like = crowi.model('Like');
      const orphanPageId = new Types.ObjectId();
      await Like.collection.insertOne({ page: orphanPageId, user: statsUser._id, createdAt: new Date() });
      try {
        const res = await request(app).get(`/api/user/${STATS_USERNAME}`).set('Authorization', `Bearer ${statsToken}`);
        expect(res.status).toBe(200);
        expect(res.body.likesCount).toBe(likesBefore);
      } finally {
        await Like.deleteOne({ page: orphanPageId, user: statsUser._id });
      }
    });
  });

  describe('GET /user/:username/bookmarks', () => {
    it('returns paginated bookmarks with pager + total', async () => {
      const res = await request(app)
        .get(`/api/user/${TARGET_USERNAME}/bookmarks`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBeGreaterThanOrEqual(1);
      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
      expect(res.body.bookmarks.length).toBeGreaterThanOrEqual(1);

      // The bookmarked page's creator must be populated (not a bare id) so
      // the page-row avatar renders instead of an empty placeholder.
      const bookmarkedPage = res.body.bookmarks[0].page;
      expect(bookmarkedPage).not.toBeNull();
      expect(typeof bookmarkedPage.creator).toBe('object');
      expect(bookmarkedPage.creator.username).toBe(TARGET_USERNAME);
    });

    it('returns 404 USER_NOT_FOUND for an unknown username', async () => {
      const res = await request(app).get('/api/user/no-such-user/bookmarks').set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });

    it('AC-SC-6: the nested Page surfaces the artifact hint (RFC-0020 §1)', async () => {
      const seeded = await seedStoredArtifactPage({ path: `/user/${TARGET_USERNAME}/bookmarks-artifact-hint`, body: '<html></html>', userId: targetUser._id });
      const artifactPage = await Page().findById(seeded.pageId);
      await Bookmark().add(artifactPage, targetUser);
      try {
        const res = await request(app)
          .get(`/api/user/${TARGET_USERNAME}/bookmarks`)
          .query({ limit: 50, offset: 0 })
          .set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);
        const found = res.body.bookmarks.find((b: { page: { _id: string } }) => b.page._id === artifactPage._id.toString());
        expect(found?.page.contentType).toBe('artifact');
      } finally {
        await Bookmark().deleteOne({ page: artifactPage._id, user: targetUser._id });
        await Page().deleteOne({ _id: artifactPage._id });
      }
    });
  });

  describe('GET /user/:username/bookmarks — window, authority and failure boundaries', () => {
    const ROOT = `/user/${TARGET_USERNAME}/bl-`;
    let n = 0;
    const get = (query: Record<string, unknown> = { limit: 50, offset: 0 }, username = TARGET_USERNAME, token = viewerToken) =>
      request(app).get(`/api/user/${username}/bookmarks`).query(query).set('Authorization', `Bearer ${token}`);
    const seed = async (fields: Record<string, unknown> = {}) => {
      n += 1;
      const _id = new Types.ObjectId();
      await collectionOf('pages').insertOne({
        _id,
        path: `${ROOT}${n}`,
        status: 'published',
        grant: 1,
        creator: targetUser._id,
        redirectTo: null,
        ...fields,
      });
      await collectionOf('bookmarks').insertOne({ page: _id, user: targetUser._id, createdAt: new Date(Date.UTC(2033, 0, 1) + n * 1000) });
      return { _id, path: `${ROOT}${n}` };
    };
    const paths = (body: { bookmarks: { page: { path: string } }[] }) => body.bookmarks.map((b) => b.page.path);

    afterEach(async () => {
      jest.restoreAllMocks();
      await collectionOf('pages').deleteMany({ path: { $regex: `^${ROOT}` } });
      await collectionOf('bookmarks').deleteMany({
        user: targetUser._id,
        page: { $nin: [(await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` }))?._id] },
      });
    });

    it('lists the owner’s bookmarks for the viewer with the stored total, and keeps the stored window arithmetic', async () => {
      const first = await seed();
      const second = await seed();
      await seed({ grant: 4 });
      const all = await get();
      expect(paths(all.body).slice(0, 2)).toEqual([second.path, first.path]);
      const before = all.body.total;
      // The newest stored row is private, so the first window of 1 is empty yet has a next window.
      const short = await get({ limit: 1, offset: 0 });
      expect(short.body.bookmarks).toEqual([]);
      expect(short.body.total).toBe(before);
      expect(short.body.pager).toEqual({ prev: null, next: 1, offset: 0 });
      const past = await get({ limit: 5, offset: before + 10 });
      expect(past.body.bookmarks).toEqual([]);
      expect((await get({ limit: 'x' })).status).toBe(400);
    });

    it('answers 404 before reading anything for an unknown or non-viewable owner', async () => {
      const find = jest.spyOn(Bookmark(), 'find');
      expect((await get({}, 'no-such-user')).status).toBe(404);
      expect(find).not.toHaveBeenCalled();
    });

    it('drops a row with an unusable stored user or id when its Page is not readable, and still lists the rest', async () => {
      const ok = await seed();
      const priv = await seed({ grant: 4 });
      await collectionOf('bookmarks').deleteOne({ page: priv._id });
      await collectionOf('bookmarks').insertOne({ page: priv._id, user: [targetUser._id, new Types.ObjectId()], createdAt: new Date(Date.UTC(2034, 0, 1)) });
      const draft = new Types.ObjectId();
      await collectionOf('pages').insertOne({ _id: draft, path: `${ROOT}draft`, status: 'draft', grant: 1, creator: new Types.ObjectId(), redirectTo: null });
      await collectionOf('bookmarks').insertOne({
        _id: 'not-an-object-id' as never,
        page: draft,
        user: targetUser._id,
        createdAt: new Date(Date.UTC(2034, 0, 2)),
      });
      const res = await get();
      expect(res.status).toBe(200);
      expect(paths(res.body)).toContain(ok.path);
      expect(paths(res.body)).not.toContain(priv.path);
    });

    it('is the same fixed 500 whichever read fails, without the failure text', async () => {
      await seed();
      const failures: Array<[string, () => jest.SpyInstance]> = [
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
          'the window read',
          () =>
            jest.spyOn(Bookmark(), 'find').mockImplementationOnce(() => {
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

    it('answers 500 for the bookmark list and the profile when the model authority is unstable for the bookmarked Pages, and an empty list when denied', async () => {
      await seed();
      const realResolve = evaluator.resolveModelAccessContext;
      const resolveWith = (answer: unknown) =>
        jest
          .spyOn(evaluator, 'resolveModelAccessContext')
          .mockImplementation(async (...args) => (args[2].kind === 'page' ? (answer as never) : realResolve(...args)));
      await pageWriteHelpers.enableArmsForTest('model-authority');
      evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
          const unstable = resolveWith({ kind: 'unstable' });
          for (const res of [await get(), await request(app).get(`/api/user/${TARGET_USERNAME}`).set('Authorization', `Bearer ${viewerToken}`)]) {
            expect(res.status).toBe(500);
            expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
          }
          unstable.mockRestore();
          const denied = resolveWith({ kind: 'denied' });
          const empty = await get();
          expect(empty.status).toBe(200);
          expect(empty.body.bookmarks).toEqual([]);
          expect(empty.body.total).toBeGreaterThanOrEqual(1);
          denied.mockRestore();
        });
      } finally {
        evaluator.setRequestAuthorityForTests(crowi, null);
        await cutover.resetCutover(crowi);
        await pageWriteHelpers.resetArmsForTest();
        await resetNonRootPolicies();
      }
    });

    it('lists the healthy Pages and drops only the one whose policy cannot be resolved, under model authority', async () => {
      // The Pages are written before the model authority is armed: a protected write is refused once it is.
      const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
      const healthy = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', targetUser._id, 'manage')]);
      const broken = await publishPolicy(crowi, [binding('role', everyone, 'read'), binding('user', targetUser._id, 'manage')]);
      await collectionOf('pageaccessgrants').updateOne({ policyId: broken._id, principalType: 'user' }, { $set: { level: 'read' } });
      const good = await hierarchy.readyPage(`${ROOT}good`, targetUser, { head: healthy });
      const bad = await hierarchy.readyPage(`${ROOT}bad`, targetUser, { head: broken });
      await collectionOf('bookmarks').insertOne({ page: good._id, user: targetUser._id, createdAt: new Date(Date.UTC(2035, 0, 1)) });

      await pageWriteHelpers.enableArmsForTest('model-authority');
      evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
          expect(paths((await get()).body)).toContain(`${ROOT}good`);
          await collectionOf('bookmarks').insertOne({ page: bad._id, user: targetUser._id, createdAt: new Date(Date.UTC(2035, 0, 2)) });
          const res = await get();
          expect(res.status).toBe(200);
          expect(paths(res.body)).toContain(`${ROOT}good`);
          expect(paths(res.body)).not.toContain(`${ROOT}bad`);
        });
      } finally {
        evaluator.setRequestAuthorityForTests(crowi, null);
        await cutover.resetCutover(crowi);
        await pageWriteHelpers.resetArmsForTest();
        await resetNonRootPolicies();
      }
    });
  });

  describe('GET /user/:username/pages', () => {
    it('returns paginated pages with pager + total', async () => {
      const res = await request(app).get(`/api/user/${TARGET_USERNAME}/pages`).query({ limit: 10, offset: 0 }).set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBeGreaterThanOrEqual(1);
      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
      expect(res.body.pages.length).toBeGreaterThanOrEqual(1);
      expect(res.body.pages[0]).toMatchObject({ path: expect.stringContaining(TARGET_USERNAME) });
    });

    it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
      const res = await request(app).get(`/api/user/${TARGET_USERNAME}/pages`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('AC-SC-6: surfaces the artifact hint (RFC-0020 §1)', async () => {
      const seeded = await seedStoredArtifactPage({ path: `/user/${TARGET_USERNAME}/pages-artifact-hint`, body: '<html></html>', userId: targetUser._id });
      const artifactPage = await Page().findById(seeded.pageId);
      try {
        const res = await request(app).get(`/api/user/${TARGET_USERNAME}/pages`).query({ limit: 50, offset: 0 }).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(200);
        const found = res.body.pages.find((p: { _id: string }) => p._id === artifactPage._id.toString());
        expect(found?.contentType).toBe('artifact');
      } finally {
        await Page().deleteOne({ _id: artifactPage._id });
      }
    });
  });

  describe('GET /user/:username/pages and /subpages — shared failure, status and scope behavior', () => {
    const routes = ['pages', 'subpages'] as const;
    const get = (route: (typeof routes)[number], username: string, token = viewerToken, query: Record<string, unknown> = {}) =>
      request(app).get(`/api/user/${username}/${route}`).query(query).set('Authorization', `Bearer ${token}`);

    it.each(routes)('answers 404 USER_NOT_FOUND on %s for an unknown, a registered and an invited user, and lists a suspended one', async (route) => {
      expect((await get(route, 'no-such-user')).body.error).toEqual({ code: 'USER_NOT_FOUND', message: 'User not found' });
      const original = targetUser.status;
      try {
        targetUser.status = User().STATUS_REGISTERED;
        await targetUser.save();
        expect((await get(route, TARGET_USERNAME)).status).toBe(404);
        targetUser.status = User().STATUS_INVITED;
        await targetUser.save();
        expect((await get(route, TARGET_USERNAME)).status).toBe(404);
        targetUser.status = User().STATUS_SUSPENDED;
        await targetUser.save();
        expect((await get(route, TARGET_USERNAME)).status).toBe(200);
      } finally {
        targetUser.status = original;
        await targetUser.save();
      }
    });

    it.each([
      ['pages', 'findListByCreator'],
      ['subpages', 'findSubpagesByUserNamespace'],
    ] as const)('answers 500 INTERNAL_ERROR on %s when the list read fails', async (route, method) => {
      const spy = jest.spyOn(Page(), method).mockRejectedValueOnce(new Error('boom'));
      try {
        const res = await get(route, TARGET_USERNAME);
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
        expect(JSON.stringify(res.body)).not.toContain('boom');
      } finally {
        spy.mockRestore();
      }
    });

    it.each(routes)('answers 500 INTERNAL_ERROR on %s when the relation counts fail, without a partial body', async (route) => {
      const spy = jest.spyOn(crowi.model('Like'), 'getCountsByPageIds').mockRejectedValueOnce(new Error('boom'));
      try {
        await Page().createPage(`/user/${TARGET_USERNAME}/relations-failure-${route}`, 'x', targetUser, { creation: creationFor(targetUser) });
        const res = await get(route, TARGET_USERNAME);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
      } finally {
        spy.mockRestore();
        await Page().deleteMany({ path: `/user/${TARGET_USERNAME}/relations-failure-${route}` });
      }
    });

    it.each(routes)('requires both profile:read and pages:read on %s', async (route) => {
      const sign = (scopes: string[]) =>
        createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: targetUser, scopes, clientId: 'crowi-cli' });
      expect((await get(route, TARGET_USERNAME, sign(['profile:read']))).status).toBe(403);
      expect((await get(route, TARGET_USERNAME, sign(['pages:read']))).status).toBe(403);
      expect((await get(route, TARGET_USERNAME, sign(['profile:read', 'pages:read']))).status).toBe(200);
    });

    it('applies the default window of each list and answers an offset past the end with an empty 200', async () => {
      const pages = await get('pages', TARGET_USERNAME);
      expect(pages.status).toBe(200);
      expect(pages.body.pager.offset).toBe(0);
      const subpages = await get('subpages', TARGET_USERNAME, viewerToken, { limit: 5, offset: 1000 });
      expect(subpages.body).toMatchObject({ pages: [], pager: { prev: 995, next: null, offset: 1000 } });
    });

    it("carries the viewer's own like and the relation counts on a listed row", async () => {
      const page = await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` });
      const viewer = await User().findOne({ username: VIEWER_USERNAME });
      await crowi.model('Like').collection.insertOne({ page: page?._id, user: viewer?._id, createdAt: new Date() } as never);
      try {
        for (const route of routes) {
          const res = await get(route, TARGET_USERNAME, viewerToken, { limit: 50 });
          const row = res.body.pages.find((candidate: { _id: string }) => candidate._id === String(page?._id));
          expect(row).toMatchObject({ isLiked: true, likerCount: 1, seenUsersCount: 0 });
          expect(Object.hasOwn(row, 'access')).toBe(false);
        }
      } finally {
        await crowi.model('Like').collection.deleteMany({ page: page?._id } as never);
      }
    });
  });

  describe('GET /user/:username — reach, failures and the bookmark window', () => {
    const getProfile = (username: string, token = viewerToken) => request(app).get(`/api/user/${username}`).set('Authorization', `Bearer ${token}`);

    it('answers 404 USER_NOT_FOUND for an unknown, a registered, an invited and a deleted user, and shows a suspended one', async () => {
      expect((await getProfile('no-such-user')).body.error).toEqual({ code: 'USER_NOT_FOUND', message: 'User not found' });
      const original = targetUser.status;
      try {
        for (const [status, expected] of [
          [User().STATUS_REGISTERED, 404],
          [User().STATUS_INVITED, 404],
          [User().STATUS_DELETED, 404],
          [User().STATUS_SUSPENDED, 200],
        ] as const) {
          targetUser.status = status;
          await targetUser.save();
          expect({ status, answered: (await getProfile(TARGET_USERNAME)).status }).toEqual({ status, answered: expected });
        }
      } finally {
        targetUser.status = original;
        await targetUser.save();
      }
    });

    it('counts every stored bookmark but lists only the newest ten readable ones, once each', async () => {
      const ids = Array.from({ length: 11 }, () => new Types.ObjectId());
      await crowi
        .model('Bookmark')
        .collection.insertMany(ids.map((page, i) => ({ page, user: targetUser._id, createdAt: new Date(Date.now() + 60_000 + i) })) as never);
      try {
        const res = await getProfile(TARGET_USERNAME);
        expect(res.status).toBe(200);
        expect(res.body.bookmarksCount).toBeGreaterThanOrEqual(12);
        // The ten newest stored rows name pages that do not exist, so nothing is listed and nothing fills the gap.
        expect(res.body.recentBookmarks).toEqual([]);
      } finally {
        await crowi.model('Bookmark').collection.deleteMany({ page: { $in: ids } } as never);
      }
    });

    it.each([
      ['a count', () => jest.spyOn(crowi.model('Comment'), 'countDocuments')],
      ['the like total', () => jest.spyOn(crowi.model('Like'), 'countByUserId')],
      [
        'the recent bookmarks',
        () =>
          jest.spyOn(Bookmark(), 'find').mockImplementationOnce(() => {
            throw new Error('secret failure');
          }),
      ],
      ['the relation counts', () => jest.spyOn(crowi.model('Like'), 'getCountsByPageIds')],
      ['the created pages', () => jest.spyOn(Page(), 'findListByCreator')],
    ] as const)('answers a fixed 500 without a partial body when %s fails', async (_name, spy) => {
      const failing = (spy() as jest.SpyInstance).mockRejectedValueOnce(new Error('secret failure'));
      try {
        const res = await getProfile(TARGET_USERNAME);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
        expect(JSON.stringify(res.body)).not.toContain('secret');
      } finally {
        failing.mockRestore();
      }
    });

    it('requires both profile:read and pages:read', async () => {
      const sign = (scopes: string[]) =>
        createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: targetUser, scopes, clientId: 'crowi-cli' });
      expect((await getProfile(TARGET_USERNAME, sign(['profile:read']))).status).toBe(403);
      expect((await getProfile(TARGET_USERNAME, sign(['pages:read']))).status).toBe(403);
      expect((await getProfile(TARGET_USERNAME, sign(['profile:read', 'pages:read']))).status).toBe(200);
    });

    it('answers 401 without a token', async () => {
      expect((await request(app).get(`/api/user/${TARGET_USERNAME}`)).status).toBe(401);
    });
  });

  describe('GET /user/:username/subpages', () => {
    const SUBPAGES_USERNAME = 'user-subpages-owner';
    const SUBPAGES_EMAIL = 'user-subpages-owner@example.com';
    const PREFIX = `/user/${SUBPAGES_USERNAME}`;

    let subpagesOwner: UserDocument;

    beforeAll(async () => {
      // Deliberately NOT `seedActiveUser`. That goes through
      // `User.createUserByEmailAndPassword`, which emits `activated` and then
      // calls back immediately without awaiting the handler — and
      // `events/user.ts`'s `onActivated` creates `/user/<username>`, exactly
      // the path this block's first fixture creates for itself. The two
      // writers race on the `path` unique index: the fixture usually wins, but
      // when the auto-creation lands first the fixture dies with E11000, which
      // is the intermittent failure this file kept producing under load. (And
      // when the fixture wins, `onActivated` renames it away to `/tmp/...`
      // instead — silently, so the failure looks like a missing page.)
      //
      // `createTestUser` seeds the document directly, so there is no
      // activation event and only one writer for the home page: this block's
      // own fixture, which is what it wants to assert on. No password is
      // needed — nothing here authenticates as the owner.
      const owner = await createTestUser({ name: 'Subpages Owner', username: SUBPAGES_USERNAME, email: SUBPAGES_EMAIL });
      subpagesOwner = owner.user;
    });

    afterEach(async () => {
      // Every fixture in this block lives under `/user/user-subpages-owner`
      // (self, exact) or `/user/user-subpages-owner...` (subtree + the
      // deliberate `2` cross-namespace probe) — a single prefix regex drops
      // them all between tests without touching the outer describe's fixtures.
      await Page().deleteMany({ path: { $regex: `^${PREFIX}` } });
    });

    afterAll(async () => {
      await User().deleteMany({ email: SUBPAGES_EMAIL });
    });

    it('lists subpages path-ascending, excluding the home page and a different namespace, including deep nesting', async () => {
      await Fixture.generate('Page', [
        { path: PREFIX, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' }, // home page (self, no trailing slash)
        { path: `${PREFIX}/notes`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
        // deep nesting: `/project` itself is never created, only the leaf.
        { path: `${PREFIX}/project/deep/nested`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
        { path: `${PREFIX}2/other`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' }, // different namespace
      ]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(2);
      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
      const paths = res.body.pages.map((p: { path: string }) => p.path);
      expect(paths).toEqual([`${PREFIX}/notes`, `${PREFIX}/project/deep/nested`]);
    });

    it('AC-SC-6: surfaces the artifact hint through the allowlist projection (RFC-0020 §1)', async () => {
      await Fixture.generate('Page', [
        { path: `${PREFIX}/markdown-note`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
        { path: `${PREFIX}/artifact-note`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published', contentType: 'artifact' },
      ]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      const byPath = new Map(res.body.pages.map((p: { path: string; contentType: string }) => [p.path, p.contentType]));
      expect(byPath.get(`${PREFIX}/markdown-note`)).toBe('markdown');
      expect(byPath.get(`${PREFIX}/artifact-note`)).toBe('artifact');
    });

    it('excludes the trailing-slash self-twin (a real, separate document from the home page) — regression for $ne: prefix', async () => {
      // No `/user/<username>` (no slash) document exists here — only the
      // twin at `/user/<username>/` itself, which the `^prefix` regex
      // would otherwise match (a string is always a prefix of itself).
      await Fixture.generate('Page', [
        { path: `${PREFIX}/`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
        { path: `${PREFIX}/real-child`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
      ]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      const paths = res.body.pages.map((p: { path: string }) => p.path);
      expect(paths).not.toContain(`${PREFIX}/`);
      expect(paths).toContain(`${PREFIX}/real-child`);
      expect(res.body.total).toBe(1);
    });

    it('excludes redirect and soft-deleted pages', async () => {
      await Fixture.generate('Page', [
        { path: `${PREFIX}/redirected`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published', redirectTo: `${PREFIX}/target` },
        { path: `${PREFIX}/removed`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'deleted' },
        { path: `${PREFIX}/visible`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
      ]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.pages.map((p: { path: string }) => p.path)).toEqual([`${PREFIX}/visible`]);
      expect(res.body.total).toBe(1);
    });

    it('excludes wip/deprecated pages even under GRANT_PUBLIC', async () => {
      await Fixture.generate('Page', [
        { path: `${PREFIX}/wip-page`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'wip' },
        { path: `${PREFIX}/deprecated-page`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'deprecated' },
        { path: `${PREFIX}/ok`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
      ]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.pages.map((p: { path: string }) => p.path)).toEqual([`${PREFIX}/ok`]);
      expect(res.body.total).toBe(1);
    });

    it('shows a draft page only to its own creator', async () => {
      await Fixture.generate('Page', [{ path: `${PREFIX}/draft-page`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'draft' }]);

      const asViewer = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(asViewer.body.total).toBe(0);
      expect(asViewer.body.pages).toEqual([]);

      const ownerToken = createJwtUtil(crowi).generateTokens(subpagesOwner).accessToken;
      const asOwner = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(asOwner.body.total).toBe(1);
      expect(asOwner.body.pages.map((p: { path: string }) => p.path)).toEqual([`${PREFIX}/draft-page`]);
    });

    it('a restricted-grant page is visible only to grantedUsers/creator, and total never leaks hidden rows', async () => {
      await Fixture.generate('Page', [
        { path: `${PREFIX}/public-a`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' },
        {
          path: `${PREFIX}/restricted`,
          grant: Page().GRANT_RESTRICTED,
          grantedUsers: [subpagesOwner],
          creator: subpagesOwner,
          status: 'published',
        },
      ]);

      const asViewer = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(asViewer.status).toBe(200);
      expect(asViewer.body.total).toBe(1);
      expect(asViewer.body.pages.map((p: { path: string }) => p.path)).toEqual([`${PREFIX}/public-a`]);

      const ownerToken = createJwtUtil(crowi).generateTokens(subpagesOwner).accessToken;
      const asOwner = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(asOwner.body.total).toBe(2);
    });

    it('wire-level: pages[] never carries a revision (or currentRevision/yjsState/extended) key', async () => {
      await Fixture.generate('Page', [{ path: `${PREFIX}/lean-row`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' }]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.pages.length).toBe(1);
      const row = res.body.pages[0];
      expect(row).not.toHaveProperty('revision');
      expect(row).not.toHaveProperty('currentRevision');
      expect(row).not.toHaveProperty('yjsState');
      expect(row).not.toHaveProperty('extended');
      expect(row.path).toBe(`${PREFIX}/lean-row`);
    });

    it('paginates via limit/offset without duplicates or gaps (no concurrent writes)', async () => {
      await Fixture.generate(
        'Page',
        Array.from({ length: 5 }, (_, i) => ({ path: `${PREFIX}/page-${i}`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' })),
      );

      const page1 = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 2, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      const page2 = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 2, offset: 2 })
        .set('Authorization', `Bearer ${viewerToken}`);
      const page3 = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 2, offset: 4 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(page1.body.pager).toEqual({ prev: null, next: 2, offset: 0 });
      expect(page2.body.pager).toEqual({ prev: 0, next: 4, offset: 2 });
      expect(page3.body.pager).toEqual({ prev: 2, next: null, offset: 4 });

      const allPaths = [...page1.body.pages, ...page2.body.pages, ...page3.body.pages].map((p: { path: string }) => p.path);
      expect(allPaths).toEqual([`${PREFIX}/page-0`, `${PREFIX}/page-1`, `${PREFIX}/page-2`, `${PREFIX}/page-3`, `${PREFIX}/page-4`]);
    });

    it('a create/delete race between two page-fetches never throws — the response stays well-formed and dedupe-able by _id', async () => {
      await Fixture.generate(
        'Page',
        Array.from({ length: 3 }, (_, i) => ({ path: `${PREFIX}/race-${i}`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' })),
      );

      const firstPage = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 2, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(firstPage.status).toBe(200);
      const firstIds = firstPage.body.pages.map((p: { _id: string }) => p._id);

      // Simulate a rename landing between the two page-fetches: a page that
      // would otherwise sort BEFORE the already-fetched rows is inserted,
      // shifting the offset boundary so the next fetch re-includes an
      // already-seen row.
      await Fixture.generate('Page', [{ path: `${PREFIX}/race-000-inserted`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' }]);

      const secondPage = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 2, offset: 2 })
        .set('Authorization', `Bearer ${viewerToken}`);
      // The response must not blow up even though the boundary shifted.
      expect(secondPage.status).toBe(200);
      expect(Array.isArray(secondPage.body.pages)).toBe(true);
      const secondIds = secondPage.body.pages.map((p: { _id: string }) => p._id);
      // Any overlap is a plain repeated `_id` — exactly the shape a
      // client-side `Set`-based dedupe (see `UserSubpages`) can absorb
      // without crashing or losing rows.
      for (const id of secondIds) {
        expect(typeof id).toBe('string');
      }
      // A follow-up fetch from the top (the tab's `refetchOnMount:
      // 'always'` behaviour) always converges on the true, current set.
      const refetch = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 0 })
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(refetch.status).toBe(200);
      expect(refetch.body.total).toBe(4);
      expect(new Set(refetch.body.pages.map((p: { _id: string }) => p._id)).size).toBe(4);
      // (unused but documents intent: the pre-race first page's ids are a
      // subset of the converged refetch)
      expect(firstIds.every((id: string) => refetch.body.pages.some((p: { _id: string }) => p._id === id))).toBe(true);
    });

    it('400 VALIDATION_ERROR for out-of-range or non-integer limit/offset', async () => {
      const cases = [{ limit: 0 }, { limit: 51 }, { offset: -1 }, { limit: 2.5 }];
      for (const query of cases) {
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).query(query).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('a large offset beyond total is not a validation error — 200 with an empty pages array and pager.next: null', async () => {
      await Fixture.generate('Page', [{ path: `${PREFIX}/only-one`, grant: Page().GRANT_PUBLIC, creator: subpagesOwner, status: 'published' }]);

      const res = await request(app)
        .get(`/api/user/${SUBPAGES_USERNAME}/subpages`)
        .query({ limit: 10, offset: 100000 })
        .set('Authorization', `Bearer ${viewerToken}`);

      expect(res.status).toBe(200);
      expect(res.body.pages).toEqual([]);
      expect(res.body.pager.next).toBeNull();
    });

    it('returns 404 USER_NOT_FOUND for an unknown username', async () => {
      const res = await request(app).get('/api/user/no-such-user/subpages').set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });

    it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
      const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 500 INTERNAL_ERROR when the model layer throws unexpectedly (no fold-to-empty-200)', async () => {
      const spy = jest.spyOn(Page(), 'findSubpagesByUserNamespace').mockRejectedValueOnce(new Error('boom'));
      try {
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).set('Authorization', `Bearer ${viewerToken}`);
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
      } finally {
        spy.mockRestore();
      }
    });

    describe('scope boundary (RFC-0010) — profile:read AND pages:read, tested against the real expanded URL', () => {
      it('403 INSUFFICIENT_SCOPE with a profile:read-only token', async () => {
        const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
          apiCredentialVersion: 1,
          user: subpagesOwner,
          scopes: ['profile:read'],
          clientId: 'crowi-cli',
        });
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).set('Authorization', `Bearer ${oauthToken}`);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
        expect(res.headers['www-authenticate']).toContain('insufficient_scope');
      });

      it('403 INSUFFICIENT_SCOPE with a pages:read-only token', async () => {
        const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
          apiCredentialVersion: 1,
          user: subpagesOwner,
          scopes: ['pages:read'],
          clientId: 'crowi-cli',
        });
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).set('Authorization', `Bearer ${oauthToken}`);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
        expect(res.headers['www-authenticate']).toContain('insufficient_scope');
      });

      it('200 with a token holding both profile:read and pages:read', async () => {
        const oauthToken = createJwtUtil(crowi).signOauthAccessToken({
          apiCredentialVersion: 1,
          user: subpagesOwner,
          scopes: ['profile:read', 'pages:read'],
          clientId: 'crowi-cli',
        });
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).set('Authorization', `Bearer ${oauthToken}`);
        expect(res.status).toBe(200);
      });

      it('200 with the umbrella read scope (implies both profile:read and pages:read)', async () => {
        const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: subpagesOwner, scopes: ['read'], clientId: 'crowi-cli' });
        const res = await request(app).get(`/api/user/${SUBPAGES_USERNAME}/subpages`).set('Authorization', `Bearer ${oauthToken}`);
        expect(res.status).toBe(200);
      });
    });
  });

  it('user page, bookmarks and created pages need profile:read and pages:read', async () => {
    const tokenWith = (...scopes: ('profile:read' | 'pages:read' | 'read')[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: targetUser, scopes, clientId: 'crowi-cli' });
    const get = (path: string, token: string) => request(app).get(path).set('Authorization', `Bearer ${token}`);

    for (const path of [`/api/user/${TARGET_USERNAME}`, `/api/user/${TARGET_USERNAME}/bookmarks`, `/api/user/${TARGET_USERNAME}/pages`]) {
      for (const token of [tokenWith('profile:read'), tokenWith('pages:read')]) {
        const refused = await get(path, token);
        expect({ path, status: refused.status, code: refused.body.error?.code }).toEqual({ path, status: 403, code: 'INSUFFICIENT_SCOPE' });
      }
      for (const token of [tokenWith('profile:read', 'pages:read'), tokenWith('read')]) {
        expect({ path, status: (await get(path, token)).status }).toEqual({ path, status: 200 });
      }
    }
    expect((await get('/api/users', tokenWith('profile:read'))).status).toBe(200);
  });

  describe('read surfaces of a profile (RFC-0026 B-2 / L-2)', () => {
    const pages = () => Page().collection;
    const bookmarks = () => Bookmark().collection;
    const PREFIX = `/user/${TARGET_USERNAME}/rs-`;
    let n = 0;
    const raw = async (fields: Record<string, unknown>) => {
      n += 1;
      const _id = new Types.ObjectId();
      await pages().insertOne({
        _id,
        path: `${PREFIX}${n}`,
        status: 'published',
        grant: 1,
        creator: targetUser._id,
        redirectTo: null,
        createdAt: new Date(Date.UTC(2031, 0, 1) + n * 1000),
        ...fields,
      });
      return { _id, path: `${PREFIX}${n}` };
    };
    const bookmark = (pageId: Types.ObjectId) =>
      bookmarks().insertOne({ page: pageId, user: targetUser._id, createdAt: new Date(Date.UTC(2031, 0, 1) + n * 1000) });
    const get = (suffix: string, query: Record<string, number> = {}) =>
      request(app).get(`/api/user/${TARGET_USERNAME}${suffix}`).query(query).set('Authorization', `Bearer ${viewerToken}`);

    afterEach(async () => {
      await pages().deleteMany({ path: { $regex: `^${PREFIX}` } });
      await bookmarks().deleteMany({ user: targetUser._id, page: { $nin: [(await Page().findOne({ path: `/user/${TARGET_USERNAME}/notes` }))?._id] } });
    });

    describe('lists and counts the same created pages: a marked, mid-move or malformed Page is in neither', () => {
      it('R-1 のcurrentUser、プロフィール・created pagesのfind/count', async () => {
        const before = await get('/pages', { limit: 50, offset: 0 });
        await raw({ accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
        await raw({ status: 'renaming' });
        await raw({ status: 'archived' });
        await raw({ grant: '1' });
        const visible = await raw({});
        const after = await get('/pages', { limit: 50, offset: 0 });
        expect(after.body.total).toBe(before.body.total + 1);
        expect(after.body.pages.map((p: { path: string }) => p.path)).toContain(visible.path);
        expect(after.body.pages).toHaveLength(after.body.total);

        const profile = await get('');
        expect(profile.body.createdPagesCount).toBe(after.body.total);
      });
    });

    const bookmarkedPaths = async () => {
      const profile = await get('');
      const listed = await get('/bookmarks', { limit: 50, offset: 0 });
      return {
        recent: profile.body.recentBookmarks.map((b: { page: { path: string } }) => b.page.path),
        listed: listed.body.bookmarks.map((b: { page: { path: string } }) => b.page.path),
      };
    };

    describe('shows a readable bookmarked Page on both the profile and the bookmark list', () => {
      it('B-2 のプロフィールとユーザーbookmark一覧', async () => {
        const shown = await raw({});
        await bookmark(shown._id);

        const { recent, listed } = await bookmarkedPaths();
        expect(recent).toContain(shown.path);
        expect(listed).toContain(shown.path);
      });
    });

    describe('never shows a bookmarked redirect stub on the profile or in the bookmark list', () => {
      it('D-4(9) のプロフィールrecentBookmarks・ユーザーbookmark一覧のstub除外', async () => {
        const stub = await raw({ redirectTo: '/somewhere' });
        await bookmark(stub._id);
        const shown = await raw({});
        await bookmark(shown._id);

        const { recent, listed } = await bookmarkedPaths();
        expect(recent).toContain(shown.path);
        expect(recent).not.toContain(stub.path);
        expect(listed).toContain(shown.path);
        expect(listed).not.toContain(stub.path);
      });
    });

    describe('never shows a bookmarked foreign draft on the profile or in the bookmark list', () => {
      it('D-4(10) のプロフィール・ユーザーbookmark一覧のforeign draft除外', async () => {
        const foreignDraft = await raw({ status: 'draft' });
        await bookmark(foreignDraft._id);
        const shown = await raw({});
        await bookmark(shown._id);

        const { recent, listed } = await bookmarkedPaths();
        expect(recent).toContain(shown.path);
        expect(recent).not.toContain(foreignDraft.path);
        expect(listed).toContain(shown.path);
        expect(listed).not.toContain(foreignDraft.path);
      });
    });
  });

  describe('GET /users (member directory)', () => {
    const SUSPENDED_EMAIL = 'user-suspended@example.com';
    const SUSPENDED_USERNAME = 'user-suspended';

    beforeAll(async () => {
      // A suspended user must never appear in the directory.
      const suspended = await seedActiveUser({ name: 'Suspended', username: SUSPENDED_USERNAME, email: SUSPENDED_EMAIL, password: 'Password!1' });
      suspended.user.status = User().STATUS_SUSPENDED;
      await suspended.user.save();
    });

    afterAll(async () => {
      await User().deleteMany({ email: SUSPENDED_EMAIL });
    });

    it('lists active users name-ascending with pager + total, excluding non-active users', async () => {
      const res = await request(app).get('/api/users').query({ limit: 50, offset: 0 }).set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.pager).toMatchObject({ offset: 0 });
      const usernames = res.body.users.map((u: { username: string }) => u.username);
      expect(usernames).toEqual(expect.arrayContaining([TARGET_USERNAME, VIEWER_USERNAME]));
      expect(usernames).not.toContain(SUSPENDED_USERNAME);

      // Directory items carry only the public shape — never email.
      const target = res.body.users.find((u: { username: string }) => u.username === TARGET_USERNAME);
      expect(target).toMatchObject({ username: TARGET_USERNAME, name: 'Target' });
      expect(target).not.toHaveProperty('email');

      // name-ascending: 'Target' < 'Viewer'.
      expect(usernames.indexOf(TARGET_USERNAME)).toBeLessThan(usernames.indexOf(VIEWER_USERNAME));
    });

    it('filters by q against username/name (case-insensitive)', async () => {
      const res = await request(app).get('/api/users').query({ q: 'target' }).set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      const usernames = res.body.users.map((u: { username: string }) => u.username);
      expect(usernames).toContain(TARGET_USERNAME);
      expect(usernames).not.toContain(VIEWER_USERNAME);
    });

    it('paginates via limit/offset and exposes a next cursor', async () => {
      const res = await request(app).get('/api/users').query({ limit: 1, offset: 0 }).set('Authorization', `Bearer ${viewerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.users.length).toBe(1);
      expect(res.body.total).toBeGreaterThanOrEqual(2);
      expect(res.body.pager.next).toBe(1);
      expect(res.body.pager.prev).toBeNull();
    });

    it('returns 401 AUTHENTICATION_REQUIRED without a bearer token', async () => {
      const res = await request(app).get('/api/users');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    describe('access, validation and failures', () => {
      const get = (token: string, query: Record<string, unknown> = {}) => request(app).get('/api/users').query(query).set('Authorization', `Bearer ${token}`);
      const oauth = (...scopes: ('profile:read' | 'pages:read' | 'read')[]) =>
        createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: targetUser, scopes, clientId: 'crowi-cli' });
      // Only the member-list repository's count and page query: populate and by-id reads are not list queries.
      const listQueries = (records: { op: string; model: string; filter: Record<string, unknown> }[]) =>
        records.filter(
          (r) => r.model === 'User' && (r.op === 'countDocuments' || r.op === 'find') && r.filter.status === User().STATUS_ACTIVE && !('_id' in r.filter),
        );

      it('accepts profile:read and read, refuses other scopes before any list query', async () => {
        const capture = captureQueries();
        try {
          expect((await get(oauth('profile:read'))).status).toBe(200);
          expect((await get(oauth('read'))).status).toBe(200);
          const ran = listQueries(capture.records).length;
          expect(ran).toBe(4);
          const refused = await get(oauth('pages:read'));
          expect(refused.status).toBe(403);
          expect(refused.body.error.code).toBe('INSUFFICIENT_SCOPE');
          expect(refused.headers['www-authenticate']).toContain('insufficient_scope');
          expect(listQueries(capture.records)).toHaveLength(ran);
        } finally {
          capture.restore();
        }
      });

      it('accepts a personal access token by its scopes', async () => {
        const web = (r: request.Test) => r.set('Authorization', `Bearer ${viewerToken}`);
        const make = async (scopes: string[]) =>
          (await web(request(app).post('/api/me/access-tokens')).send({ name: `ml-${scopes.join('-')}`, scopes })).body.token as string;
        try {
          expect((await get(await make(['profile:read']))).status).toBe(200);
          expect((await get(await make(['read']))).status).toBe(200);
          expect((await get(await make(['pages:read']))).status).toBe(403);
        } finally {
          await crowi.model('PersonalAccessToken').deleteMany({ name: { $regex: '^ml-' } });
        }
      });

      it('refuses a caller that is not active without running a list query', async () => {
        const User_ = User();
        const callers: { label: string; email: string; accessToken: string }[] = [];
        try {
          for (const [label, status] of [
            ['suspended', User_.STATUS_SUSPENDED],
            ['registered', User_.STATUS_REGISTERED],
            ['invited', User_.STATUS_INVITED],
          ] as const) {
            const email = `ml-caller-${label}@example.com`;
            const { user, accessToken } = await seedActiveUser({ name: `Caller ${label}`, username: `ml-caller-${label}`, email, password: 'Password!1' });
            user.status = status;
            await user.save();
            callers.push({ label, email, accessToken });
          }
          // Registering an active user creates its home page in the background, and that work loads users by id.
          await crowi.drainSideEffects();

          const outcomes: Record<string, number> = {};
          const capture = captureQueries();
          try {
            for (const { label, accessToken } of callers) outcomes[label] = (await get(accessToken)).status;
          } finally {
            capture.restore();
          }
          expect(outcomes).toEqual({ suspended: 403, registered: 403, invited: 403 });
          expect(listQueries(capture.records)).toEqual([]);
        } finally {
          await User_.deleteMany({ email: { $in: callers.map((c) => c.email) } });
        }
      });

      it('answers 400 VALIDATION_ERROR for out-of-range input without running a list query', async () => {
        const capture = captureQueries();
        try {
          for (const query of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: 'x' }, { offset: -1 }, { offset: 1.5 }, { offset: 'x' }]) {
            const res = await get(viewerToken, query);
            expect({ query, status: res.status, code: res.body.error?.code }).toEqual({ query, status: 400, code: 'VALIDATION_ERROR' });
          }
          expect(listQueries(capture.records)).toEqual([]);
        } finally {
          capture.restore();
        }
      });

      it('uses limit 24 and offset 0 by default and honors the 1 and 100 limits', async () => {
        const base = await get(viewerToken);
        expect(base.status).toBe(200);
        expect(base.body.pager.offset).toBe(0);
        expect(base.body.users.length).toBeLessThanOrEqual(24);
        expect((await get(viewerToken, { limit: 1 })).body.users).toHaveLength(1);
        expect((await get(viewerToken, { limit: 100 })).status).toBe(200);
      });

      it('treats an empty or whitespace-only q as no filter', async () => {
        const none = await get(viewerToken, { limit: 100 });
        for (const q of ['', '   ']) {
          const res = await get(viewerToken, { q, limit: 100 });
          expect({ q, total: res.body.total, ids: res.body.users.map((u: { _id: string }) => u._id) }).toEqual({
            q,
            total: none.body.total,
            ids: none.body.users.map((u: { _id: string }) => u._id),
          });
        }
      });

      it('returns 500 INTERNAL_ERROR when the count or the page query fails', async () => {
        const Query = crowi.model('User').base.Query;
        for (const failing of ['countDocuments', 'find']) {
          const original = Query.prototype.exec;
          const inflight: Promise<unknown>[] = [];
          const spy = jest.spyOn(Query.prototype, 'exec').mockImplementation(function (
            this: { op: string; model: { modelName: string }; getFilter: () => Record<string, unknown> },
            ...args: unknown[]
          ) {
            const isList = this.model.modelName === 'User' && (this.op === 'countDocuments' || this.op === 'find');
            if (isList && this.op === failing) return Promise.reject(new Error('secret db detail'));
            const run = (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
            if (isList) inflight.push(run.catch(() => undefined));
            return run;
          } as never);
          try {
            const res = await get(viewerToken);
            expect({ failing, status: res.status, body: res.body }).toEqual({
              failing,
              status: 500,
              body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
            });
            await Promise.all(inflight);
          } finally {
            spy.mockRestore();
          }
        }
      });
    });

    describe('search, order and legacy values', () => {
      const fixtures = [memberListFixture(), memberListUnicodeFixture(), memberListLegacyFixture()];
      const cleanups: Array<() => Promise<void>> = [];
      const get = (query: Record<string, unknown>) => request(app).get('/api/users').query(query).set('Authorization', `Bearer ${viewerToken}`);

      beforeAll(async () => {
        for (const fixture of fixtures) cleanups.push(await seedMemberListFixture(User(), fixture));
      });
      afterAll(async () => {
        await Promise.all(cleanups.map((cleanup) => cleanup()));
      });

      it('trims q, keeps literal matches, active members only, with the filtered total', async () => {
        const trimmed = await get({ q: '  ML Group Alpha  ' });
        expect(trimmed.body.users.map((u: { _id: string }) => u._id)).toEqual(MEMBER_LIST_ORDER.slice(0, 2));
        expect(trimmed.body.total).toBe(2);
        const literal = await get({ q: 'ML Group Literal .*(x)\\z' });
        expect(literal.body.users.map((u: { username: string }) => u.username)).toEqual(['ml-d']);
        expect((await get({ q: 'needle' })).body.users.map((u: { username: string }) => u.username)).toEqual(['ml-needle']);
      });

      it('orders by name then username and concatenates pages', async () => {
        const all = await get({ q: 'ML Group', limit: 100 });
        const ids = all.body.users.map((u: { _id: string }) => u._id);
        expect(ids).toEqual(MEMBER_LIST_ORDER);
        const first = await get({ q: 'ML Group', limit: 3, offset: 0 });
        const last = await get({ q: 'ML Group', limit: 3, offset: 6 });
        const beyond = await get({ q: 'ML Group', limit: 3, offset: 60 });
        expect(first.body.pager).toEqual({ prev: null, next: 3, offset: 0 });
        expect(last.body.pager).toEqual({ prev: 3, next: null, offset: 6 });
        expect(last.body.users.map((u: { _id: string }) => u._id)).toEqual(ids.slice(6));
        expect(beyond.body.users).toEqual([]);
        expect(beyond.body.total).toBe(8);
        expect(beyond.body.pager).toEqual({ prev: 57, next: null, offset: 60 });
      });

      it('preserves legacy missing/null fields and returns only the public fields', async () => {
        const rowFor = async (q: string) => (await get({ q })).body.users[0] as Record<string, unknown>;
        const one = await rowFor('ML Legacy one');
        const two = await rowFor('ML Legacy two');
        const three = await rowFor('ml-legacy-three');
        const four = await rowFor('ml-legacy-four');
        expect(one).toEqual({ _id: memberListLegacyFixture().users[0].id, name: 'ML Legacy one', image: 'https://img.test/legacy.png' });
        expect(Object.hasOwn(one, 'username')).toBe(false);
        expect(two).toEqual({ _id: memberListLegacyFixture().users[1].id, username: null, name: 'ML Legacy two', image: null });
        expect(three).toEqual({ _id: memberListLegacyFixture().users[2].id, username: 'ml-legacy-three', image: null });
        expect(Object.hasOwn(three, 'name')).toBe(false);
        expect(four).toEqual({ _id: memberListLegacyFixture().users[3].id, username: 'ml-legacy-four', name: null, image: null });
        const admin = await rowFor('ml-h');
        expect(Object.keys(admin).sort()).toEqual(['_id', 'image', 'name', 'username']);
      });

      it('keeps Unicode matches and ordering of the real database collation', async () => {
        const res = await get({ q: 'ML Unicode', limit: 100 });
        const index = (id: string) => fixtures[1].users.findIndex((user) => user.id === id);
        expect(res.body.users.map((u: { _id: string }) => index(u._id))).toEqual([7, 8, 1, 2, 0, 3, 4, 5, 6]);
      });
    });
  });
});

describe('OWNERのままpolicyをeveryone READに変えたPageが第三者のprofile recentPages/createdPagesCountとuser pages data/totalに含まれる、PUBLICのままmodel READ拒否なら除外、本人/第三者・draft/stubとlegacy/compareの回帰', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const reconcile = require('src/service/page-access/cutover-reconcile') as typeof import('src/service/page-access/cutover-reconcile');
  const evaluator = require('src/service/page-authorization-evaluator') as typeof import('src/service/page-authorization-evaluator');
  const policies = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const OWNER_NAME = 'ac12-list-owner';
  const THIRD_NAME = 'ac12-list-third';
  let owner: { user: UserDocument; accessToken: string };
  let third: { user: UserDocument; accessToken: string };
  const ids: Record<'ownerShared' | 'publicHidden' | 'draft' | 'stub', Types.ObjectId> = {} as never;

  beforeAll(async () => {
    owner = await seedActiveUser({ name: 'Ac12 Owner', username: OWNER_NAME, email: 'ac12-owner@example.com', password: 'Password!1' });
    third = await seedActiveUser({ name: 'Ac12 Third', username: THIRD_NAME, email: 'ac12-third@example.com', password: 'Password!1' });
    const everyone = new Types.ObjectId(await reconcile.readEveryoneHex(crowi));
    const root = await policies.readPolicyByScope(crowi, { kind: 'root' });
    const base = `/user/${OWNER_NAME}/ac12-${hierarchy.randomTag()}`;
    const anchored = async (path: string, grant: number, bindings: ReturnType<typeof fixtures.binding>[]) => {
      const page = await hierarchy.readyPage(path, owner.user, { grant });
      const head = await fixtures.publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
      await fixtures.collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: path } });
      return page._id;
    };
    // Owner-only in legacy, readable by everyone under its policy.
    ids.ownerShared = await anchored(`${base}/shared`, 4, [fixtures.binding('role', everyone, 'read'), fixtures.binding('user', owner.user._id, 'manage')]);
    // Public in legacy, readable by its owner only under its policy.
    ids.publicHidden = await anchored(`${base}/public-hidden`, 1, [fixtures.binding('user', owner.user._id, 'manage')]);
    ids.draft = (await hierarchy.readyPage(`${base}/draft`, owner.user, { head: root, grant: 1, status: 'draft' }))._id;
    ids.stub = await hierarchy.rawStub(`${base}/stub`, `${base}/shared`, { head: root, creator: owner.user._id });
  });

  afterAll(async () => {
    evaluator.setRequestAuthorityForTests(crowi, null);
    await fixtures.collectionOf('pages').deleteMany({ creator: { $in: [owner.user._id, third.user._id] } });
    await fixtures.resetNonRootPolicies();
    await crowi.model('User').deleteMany({ username: { $in: [OWNER_NAME, THIRD_NAME] } });
  });

  const listed = async (token: string) => {
    const profile = await request(app).get(`/api/user/${OWNER_NAME}`).set('Authorization', `Bearer ${token}`);
    const pages = await request(app).get(`/api/user/${OWNER_NAME}/pages`).query({ limit: 50, offset: 0 }).set('Authorization', `Bearer ${token}`);
    expect([profile.status, pages.status, profile.body.error ?? pages.body.error ?? null]).toEqual([200, 200, null]);
    const recent = new Set((profile.body.recentPages as { _id: string }[]).map((p) => p._id));
    const data = new Set((pages.body.pages as { _id: string }[]).map((p) => p._id));
    expect(profile.body.createdPagesCount).toBe(pages.body.total);
    expect(pages.body.total).toBe(data.size);
    const pick = (set: Set<string>) => Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, set.has(String(id))]));
    return { recent: pick(recent), data: pick(data) };
  };

  it('follows the model READ of each Page for a third party and the owner, and keeps the legacy grant rule in legacy and compare', async () => {
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const modelThird = await listed(third.accessToken);
    expect(modelThird.data).toEqual({ ownerShared: true, publicHidden: false, draft: false, stub: false });
    expect(modelThird.recent).toEqual(modelThird.data);
    const modelOwner = await listed(owner.accessToken);
    expect(modelOwner.data).toEqual({ ownerShared: true, publicHidden: true, draft: true, stub: false });
    evaluator.setRequestAuthorityForTests(crowi, null);

    for (const mode of ['legacy', 'compare'] as const) {
      const legacyThird = await cutover.withCutoverSnapshot(crowi, { mode }, () => listed(third.accessToken));
      expect({ mode, data: legacyThird.data }).toEqual({ mode, data: { ownerShared: false, publicHidden: true, draft: false, stub: false } });
    }
  });
});
