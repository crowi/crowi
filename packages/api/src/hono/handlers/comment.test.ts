import { Types } from 'mongoose';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';
import * as autoWatch from 'src/util/auto-watch';
import { trashPageCommand } from 'src/service/page-history/commands/trash';
import * as pageAuthorizationRead from 'src/service/page-authorization-read';
import * as pageAuthorizationWrite from 'src/service/page-authorization-write';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, pageUnder, publishPolicy } from 'src/test/authorization-fixtures';

/**
 * RFC-0006 Phase 4 Batch 3 — integration tests for the migrated
 * `comment` resource. The Hono port preserves the legacy 4xx
 * envelopes byte-for-byte (`PAGE_NOT_FOUND` / `PAGE_NOT_GRANTED` /
 * `COMMENT_NOT_FOUND` / `INVALID_REQUEST`), and the commentCount
 * post-save hook on the Comment model is exercised end-to-end.
 */

const cleanupPathPrefix = async (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const Comment = crowi.model('Comment');
  const filter = { path: { $regex: `^${prefix}` } };
  const pages = await Page.find(filter).select('_id').exec();
  const pageIds = pages.map((p: { _id: Types.ObjectId }) => p._id);
  await Promise.all([Comment.deleteMany({ page: { $in: pageIds } }), Page.deleteMany(filter), Revision.deleteMany(filter)]);
};

describe('Routes /api/comments (Hono)', () => {
  const PATH_PREFIX = '/hono-comment-test/';
  let Page: ReturnType<typeof crowi.model>;
  let Comment: ReturnType<typeof crowi.model>;
  let Watcher: ReturnType<typeof crowi.model>;
  let accessToken: string;
  let otherAccessToken: string;
  let otherUserId: Types.ObjectId;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Comment = crowi.model('Comment');
    Watcher = crowi.model('Watcher');

    const [tester, other] = await Promise.all([
      createTestUser({ name: 'Comment Tester', username: 'honoCommentTester', email: 'hono-comment-tester@example.com' }),
      createTestUser({ name: 'Comment Other', username: 'honoCommentOther', email: 'hono-comment-other@example.com' }),
    ]);
    accessToken = tester.accessToken;
    otherAccessToken = other.accessToken;
    otherUserId = other.user._id;
  });

  afterEach(async () => {
    await cleanupPathPrefix(PATH_PREFIX);
    await Watcher.deleteMany({});
  });

  const createTestPage = async (path: string, body = '# initial', grant?: number) => {
    const headers = authHeaders(accessToken);
    const payload: { path: string; body: string; grant?: number } = { path, body };
    if (grant !== undefined) payload.grant = grant;
    const res = await request(app).post('/api/pages').set(headers).send(payload);
    expect(res.status).toBe(200);
    return {
      pageId: res.body.page._id as string,
      revisionId: res.body.page.revision._id as string,
      path,
    };
  };

  /** Create a draft owned by `accessToken`'s user, with one comment on it. */
  const createDraftWithComment = async (slug: string) => {
    const headers = authHeaders(accessToken);
    const created = await request(app)
      .post('/api/pages/drafts')
      .set(headers)
      .send({ path: `${PATH_PREFIX}${slug}`, initialBody: '# unpublished' });
    expect(created.status).toBe(201);
    const pageId = created.body.pageId as string;
    const draft = await Page.findById(pageId);
    expect(draft?.isDraft()).toBe(true);
    const revisionId = draft?.revision?.toString() as string;
    const added = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'private note' });
    expect(added.status).toBe(200);
    return { pageId, revisionId, commentId: added.body.comment._id as string };
  };

  describe('draft comments are author-only (RFC-0004)', () => {
    // A draft carries GRANT_PUBLIC, so the grant check passes for everyone —
    // these routes have to apply the draft rule separately or they hand out
    // (and let anyone delete) comments on an unpublished page.
    it('does not list a draft’s comments for another user, by page_id', async () => {
      const { pageId } = await createDraftWithComment('draft-list-by-page');

      const mine = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(accessToken));
      expect(mine.status).toBe(200);
      expect(mine.body.comments).toHaveLength(1);

      const theirs = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(otherAccessToken));
      expect(theirs.status).toBe(404);
      expect(theirs.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('does not list a draft’s comments for another user, by revision_id', async () => {
      const { revisionId } = await createDraftWithComment('draft-list-by-revision');

      const theirs = await request(app).get('/api/comments').query({ revision_id: revisionId }).set(authHeaders(otherAccessToken));
      expect(theirs.status).toBe(404);
    });

    it('does not let another user delete a comment on a draft', async () => {
      const { pageId, commentId } = await createDraftWithComment('draft-delete');

      const theirs = await request(app).delete('/api/comments').set(authHeaders(otherAccessToken)).send({ comment_id: commentId, page_id: pageId });
      expect(theirs.status).toBe(404);
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(1);

      // The author can still delete their own.
      const mine = await request(app).delete('/api/comments').set(authHeaders(accessToken)).send({ comment_id: commentId, page_id: pageId });
      expect(mine.status).toBe(200);
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(0);
    });
  });

  describe('creator-less drafts (RFC-0026 draft helper)', () => {
    it('hides a creator-less restricted draft before invoking legacy grant or creator evaluation', async () => {
      // A restricted draft with no `creator`: `isGrantedFor` reaches `isCreator`, which throws on the missing ref.
      const pageId = new Types.ObjectId();
      await Page.collection.insertOne({ _id: pageId, path: `${PATH_PREFIX}creatorless`, status: 'draft', grant: 2, grantedUsers: [] });
      const commentId = new Types.ObjectId();
      await Comment.collection.insertOne({
        _id: commentId,
        page: pageId,
        creator: otherUserId,
        comment: 'orphan note',
        revision: new Types.ObjectId(),
        commentPosition: -1,
        createdAt: new Date(),
      });

      const grantSpy = jest.spyOn(Page.prototype, 'isGrantedFor');
      const creatorSpy = jest.spyOn(Page.prototype, 'isCreator');
      try {
        const listed = await request(app).get('/api/comments').query({ page_id: pageId.toString() }).set(authHeaders(accessToken));
        expect(listed.status).toBe(404);
        expect(listed.body.error.code).toBe('PAGE_NOT_FOUND');

        const deleted = await request(app)
          .delete('/api/comments')
          .set(authHeaders(accessToken))
          .send({ comment_id: commentId.toString(), page_id: pageId.toString() });
        expect(deleted.status).toBe(404);
        expect(await Comment.countDocuments({ _id: commentId })).toBe(1);

        // The hidden answer came from the draft rule alone: neither legacy evaluator ran.
        expect(grantSpy).not.toHaveBeenCalled();
        expect(creatorSpy).not.toHaveBeenCalled();
      } finally {
        grantSpy.mockRestore();
        creatorSpy.mockRestore();
      }

      // A normal restricted page keeps its list answers: the owner lists, another user is 404.
      const normal = await createTestPage(`${PATH_PREFIX}normal-restricted`, '# restricted', 2);
      expect((await request(app).get('/api/comments').query({ page_id: normal.pageId }).set(authHeaders(accessToken))).status).toBe(200);
      expect((await request(app).get('/api/comments').query({ page_id: normal.pageId }).set(authHeaders(otherAccessToken))).status).toBe(404);
    });
  });

  describe('D-3 のpage_id / revision_id / delete、D-4(1)(5)、不在page_idは404', () => {
    const mark = () => ({ operationId: new Types.ObjectId(), kind: 'move', fence: 'f', sourceDigestInputs: {} });

    /** A public page with one comment by the tester, then reshaped in place with `fields`. */
    const commentedPage = async (slug: string, fields: Record<string, unknown>, unset: Record<string, ''> = {}) => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}${slug}`);
      const added = await request(app).post('/api/comments').set(authHeaders(accessToken)).send({ page_id: pageId, revision_id: revisionId, comment: 'note' });
      expect(added.status).toBe(200);
      await Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: fields, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) });
      return { pageId, revisionId, commentId: added.body.comment._id as string };
    };

    describe('answers 404 for a page mid-move, mid-transition, with an unknown status or a private page naming no creator, on every route', () => {
      it('D-3 のpage_id / revision_id / delete、D-4(1)(5)、不在page_idは404', async () => {
        const hidden: [string, Record<string, unknown>, Record<string, ''>][] = [
          ['renaming', { status: 'renaming' }, {}],
          ['marked', { accessPolicyTransition: mark() }, {}],
          ['unknown-status', { status: 'archived' }, {}],
          ['creatorless', { grant: 2, grantedUsers: [] }, { creator: '' }],
        ];
        for (const [slug, fields, unset] of hidden) {
          const { pageId, revisionId, commentId } = await commentedPage(slug, fields, unset);
          const byPage = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(accessToken));
          expect({ slug, status: byPage.status, code: byPage.body.error?.code }).toEqual({ slug, status: 404, code: 'PAGE_NOT_FOUND' });
          const byRevision = await request(app).get('/api/comments').query({ revision_id: revisionId }).set(authHeaders(accessToken));
          expect({ slug, status: byRevision.status }).toEqual({ slug, status: 404 });
          const removed = await request(app).delete('/api/comments').set(authHeaders(accessToken)).send({ comment_id: commentId, page_id: pageId });
          expect({ slug, status: removed.status, code: removed.body.error?.code }).toEqual({ slug, status: 404, code: 'COMMENT_NOT_FOUND' });
          expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(1);
        }
      });
    });

    describe('keeps a trashed page readable and answers a forbidden marked page like a missing one on delete', () => {
      it('D-3 のpage_id / revision_id / delete、D-4(1)(5)、不在page_idは404', async () => {
        const trashed = await commentedPage('trashed', { status: 'deleted' });
        expect((await request(app).get('/api/comments').query({ page_id: trashed.pageId }).set(authHeaders(accessToken))).status).toBe(200);

        const forbidden = await commentedPage('forbidden-marked', { grant: 4, grantedUsers: [], accessPolicyTransition: mark() });
        const removed = await request(app)
          .delete('/api/comments')
          .set(authHeaders(otherAccessToken))
          .send({ comment_id: forbidden.commentId, page_id: forbidden.pageId });
        expect(removed.status).toBe(404);
        expect(removed.body.error.code).toBe('COMMENT_NOT_FOUND');
      });
    });

    describe('answers 404 for a page_id that names no page on the list route and on delete', () => {
      it('D-3 のpage_id / revision_id / delete、D-4(1)(5)、不在page_idは404', async () => {
        const missing = new Types.ObjectId().toString();
        const listed = await request(app).get('/api/comments').query({ page_id: missing }).set(authHeaders(accessToken));
        expect(listed.status).toBe(404);
        expect(listed.body.error.code).toBe('PAGE_NOT_FOUND');

        // A page the caller cannot read must be indistinguishable from one that does not exist.
        const restricted = await createTestPage(`${PATH_PREFIX}unreadable-list`, '# restricted', 2);
        const unreadable = await request(app).get('/api/comments').query({ page_id: restricted.pageId }).set(authHeaders(otherAccessToken));
        expect({ status: unreadable.status, body: unreadable.body }).toEqual({ status: listed.status, body: listed.body });

        const malformed = await request(app).get('/api/comments').query({ page_id: 'not-an-objectid' }).set(authHeaders(accessToken));
        expect(malformed.status).toBe(400);

        const removed = await request(app)
          .delete('/api/comments')
          .set(authHeaders(accessToken))
          .send({ comment_id: new Types.ObjectId().toString(), page_id: missing });
        expect(removed.status).toBe(404);
        expect(removed.body.error.code).toBe('COMMENT_NOT_FOUND');
      });
    });
  });

  describe('GET /api/comments', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).get('/api/comments').query({ page_id: '000000000000000000000000' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 when neither page_id nor revision_id is provided', async () => {
      const res = await request(app).get('/api/comments').set(authHeaders(accessToken));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 200 with empty array for a page that has no comments', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}empty`);
      const res = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.comments).toEqual([]);
    });

    it('returns 200 with comments after they are added', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}with-comments`);
      const headers = authHeaders(accessToken);

      const addRes = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'first comment' });
      expect(addRes.status).toBe(200);

      const listRes = await request(app).get('/api/comments').query({ page_id: pageId }).set(headers);
      expect(listRes.status).toBe(200);
      expect(listRes.body.comments).toHaveLength(1);
      expect(listRes.body.comments[0].comment).toBe('first comment');
      expect(listRes.body.comments[0].creator.username).toBe('honoCommentTester');
      expect(listRes.body.comments[0].revision).toBe(revisionId);
    });

    it('grant-checks the page: owner can list, others get 404 (crowi-review CLS-003)', async () => {
      // Owner-only page (grant 4) with a comment.
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}private-list`, '# private', 4);
      const addRes = await request(app)
        .post('/api/comments')
        .set(authHeaders(accessToken))
        .send({ page_id: pageId, revision_id: revisionId, comment: 'secret comment' });
      expect(addRes.status).toBe(200);

      // The owner can still read the comments.
      const ownerRes = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(accessToken));
      expect(ownerRes.status).toBe(200);
      expect(ownerRes.body.comments).toHaveLength(1);

      // A non-granted user cannot — 404 hides existence (not 200 with bodies).
      const otherRes = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(otherAccessToken));
      expect(otherRes.status).toBe(404);
      expect(otherRes.body.error.code).toBe('PAGE_NOT_FOUND');

      // Same boundary via revision_id.
      const otherByRev = await request(app).get('/api/comments').query({ revision_id: revisionId }).set(authHeaders(otherAccessToken));
      expect(otherByRev.status).toBe(404);
      expect(otherByRev.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('DC-5 (`feature-revision-page-ref`) regression: revision_id lookup does not leak a deleted private page’s comment through a path a different page later reused', async () => {
      // Page A: owner-only (grant 4) with a comment. Hard-deleted directly
      // (bypassing `Page.removePage`) so its revision + comment survive —
      // the same standard-lifecycle-deviation shape covered by
      // `revision-page-ref-backfill`'s orphan handling.
      const { pageId: pageAId, revisionId: revisionAId, path } = await createTestPage(`${PATH_PREFIX}reuse-path`, '# private A', 4);
      const addRes = await request(app)
        .post('/api/comments')
        .set(authHeaders(accessToken))
        .send({ page_id: pageAId, revision_id: revisionAId, comment: 'secret comment on A' });
      expect(addRes.status).toBe(200);
      await Page.deleteOne({ _id: pageAId });

      // Page B: an unrelated PUBLIC page later created at the SAME path.
      // Pre-fix, `listComments`'s revision_id branch resolved the owning
      // page via `Page.findOne({ path: revision.path })` — it would have
      // matched page B here and let ANY caller read A's private comment
      // through B's public grant.
      await createTestPage(path, '# public B');

      const asOwner = await request(app).get('/api/comments').query({ revision_id: revisionAId }).set(authHeaders(accessToken));
      const asStranger = await request(app).get('/api/comments').query({ revision_id: revisionAId }).set(authHeaders(otherAccessToken));

      // Both fail closed — page A is gone, so `revision.page` resolves to
      // nothing. Neither caller can read A's comment through B's grant.
      expect(asOwner.status).toBe(404);
      expect(asOwner.body.error.code).toBe('PAGE_NOT_FOUND');
      expect(asStranger.status).toBe(404);
      expect(asStranger.body.error.code).toBe('PAGE_NOT_FOUND');
    });
  });

  describe('POST /api/comments', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app)
        .post('/api/comments')
        .send({ page_id: '000000000000000000000000', revision_id: '000000000000000000000000', comment: 'x' })
        .set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('creates a comment and increments Page.commentCount via post-save hook', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-basic`);
      const headers = authHeaders(accessToken);

      const res = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'hello world' });

      expect(res.status).toBe(200);
      expect(res.body.comment).toBeDefined();
      expect(res.body.comment.comment).toBe('hello world');
      expect(res.body.comment.creator.username).toBe('honoCommentTester');
      expect(res.body.comment.page).toBe(pageId);
      expect(res.body.comment.revision).toBe(revisionId);

      let pageDoc: { commentCount: number } | null = null;
      for (let i = 0; i < 10; i += 1) {
        pageDoc = await Page.findById(pageId).exec();
        if (pageDoc && pageDoc.commentCount === 1) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(pageDoc).not.toBeNull();
      expect(pageDoc?.commentCount).toBe(1);
    });

    it('returns 404 PAGE_NOT_FOUND when caller has no grant on the target page', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}private`, '# private', 4);

      const res = await request(app)
        .post('/api/comments')
        .set(authHeaders(otherAccessToken))
        .send({ page_id: pageId, revision_id: revisionId, comment: 'sneaky' });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
      expect(await Comment.countDocuments({ page: new Types.ObjectId(pageId) })).toBe(0);
    });

    it('returns 400 INVALID_REQUEST when page_id is malformed', async () => {
      const res = await request(app)
        .post('/api/comments')
        .set(authHeaders(accessToken))
        .send({ page_id: 'not-an-objectid', revision_id: '000000000000000000000000', comment: 'x' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    // feature-page-history-phase1-model (RFC-0021 §7.1, AC-10) — end-to-end
    // wiring: `addComment` snapshots {status, path} right after
    // authorization, and `comment.ts`'s post-insert hook compensates on
    // drift. Injects the race directly at the real Hono handler (not just
    // the model layer) by renaming the Page from inside a spy on the exact
    // call `addComment` uses to authorize — the moment the handler holds
    // the authorized snapshot but has not yet inserted the Comment.
    it('AC-10: a Page renamed in the window between authorization and insert is compensated end-to-end (real handler + real hook)', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}race-rename`);
      const user = await crowi.model('User').findOne({ username: 'honoCommentTester' }).exec();

      const original = pageAuthorizationRead.authorizeRevisionPage;
      const spy = jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage').mockImplementation(async (...args: Parameters<typeof original>) => {
        const authorized = await original(...args);
        // A concurrent rename lands after the authorization read and before the Comment insert; the handler keeps
        // the pre-rename snapshot it was given, exactly what a real race would hand it.
        const concurrentPageRef = await Page.findById(pageId);
        await Page.rename(concurrentPageRef, `${PATH_PREFIX}race-rename-moved`, user, {});
        return authorized;
      });

      try {
        const res = await request(app).post('/api/comments').set(authHeaders(accessToken)).send({ page_id: pageId, revision_id: revisionId, comment: 'raced' });

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
        expect(await Comment.countDocuments({ page: new Types.ObjectId(pageId), comment: 'raced' })).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('POST /api/comments — comment post service', () => {
    const post = (pageId: string, revisionId: string, comment: string, token = accessToken) =>
      request(app).post('/api/comments').set(authHeaders(token)).send({ page_id: pageId, revision_id: revisionId, comment });
    const objectId = (id: string) => new Types.ObjectId(id);
    const related = async (pageId: string) => ({
      comments: await Comment.countDocuments({ page: objectId(pageId) }),
      activities: await crowi.model('Activity').countDocuments({ target: objectId(pageId) }),
    });
    const trash = async (pageId: string) => {
      const user = await crowi.model('User').findOne({ username: 'honoCommentTester' }).exec();
      const current = await Page.findById(pageId);
      await trashPageCommand(crowi, {
        page: current,
        fromPath: current.path,
        toPath: Page.getDeletedPageName(current.path),
        fromStatus: current.status ?? null,
        fromStatusPresent: current.status != null,
        operationId: `comment-http-trash-${pageId}`,
        actor: user._id,
        user,
        source: 'web',
      });
    };
    /** Runs `during` between the authorization of the post and its insert, the window a concurrent change lands in. */
    const duringAuthorization = async (during: () => Promise<void>, run: () => Promise<void>) => {
      const original = pageAuthorizationRead.authorizeRevisionPage;
      const spy = jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage').mockImplementation(async (...args: Parameters<typeof original>) => {
        const authorized = await original(...args);
        await during();
        return authorized;
      });
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
    };

    it('posts to a trashed page the caller can still read and comment on, on a reachable revision', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-trashed`);
      await trash(pageId);
      expect((await Page.findById(pageId)).status).toBe('deleted');

      const res = await post(pageId, revisionId, 'after trash');
      expect(res.status).toBe(200);
      const stored = await Comment.findById(res.body.comment._id);
      expect(String(stored.page)).toBe(pageId);
      expect(String(stored.revision)).toBe(revisionId);
      expect(stored.comment).toBe('after trash');
    });

    it('posts to a legacy page with no status field and keeps the comment', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-legacy`);
      await Page.collection.updateOne({ _id: objectId(pageId) }, { $unset: { status: '' } });
      const res = await post(pageId, revisionId, 'on a legacy page');
      expect(res.status).toBe(200);
      expect(await Comment.countDocuments({ _id: objectId(res.body.comment._id) })).toBe(1);
    });

    it('answers 404 and leaves no comment, Activity or add event when the page is trashed after the authorization', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-race-trash`);
      const adds: unknown[] = [];
      const onAdd = (c: unknown) => adds.push(c);
      const watchersBefore = await Watcher.countDocuments({ target: objectId(pageId) });
      crowi.event('Comment').on('add', onAdd);
      try {
        await duringAuthorization(
          () => trash(pageId),
          async () => {
            const res = await post(pageId, revisionId, 'raced by trash');
            expect(res.status).toBe(404);
            expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
          },
        );
        await crowi.drainSideEffects();
        expect(await related(pageId)).toEqual({ comments: 0, activities: 0 });
        expect(adds).toEqual([]);
        expect(await Watcher.countDocuments({ target: objectId(pageId) })).toBe(watchersBefore);
      } finally {
        crowi.event('Comment').off('add', onAdd);
      }
    });

    it('answers 404 when the page is hard-deleted after the authorization, and a later sweep leaves nothing', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-race-delete`);
      await duringAuthorization(
        async () => void (await Page.deleteOne({ _id: objectId(pageId) })),
        async () => {
          const res = await post(pageId, revisionId, 'raced by delete');
          expect(res.status).toBe(404);
        },
      );
      await crowi.drainSideEffects();
      expect(await related(pageId)).toEqual({ comments: 0, activities: 0 });
    });

    it('takes back only its own row: another comment of the page survives a compensated post', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-race-sibling`);
      const first = await post(pageId, revisionId, 'stays');
      expect(first.status).toBe(200);
      await duringAuthorization(
        () => trash(pageId),
        async () => {
          expect((await post(pageId, revisionId, 'goes')).status).toBe(404);
        },
      );
      expect((await Comment.find({ page: objectId(pageId) })).map((c) => c.comment)).toEqual(['stays']);
    });

    it('starts exactly one Comment, one COMMENT Activity and one add, and the count catches up', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-effects`);
      const adds: unknown[] = [];
      const onAdd = (c: unknown) => adds.push(c);
      crowi.event('Comment').on('add', onAdd);
      try {
        const res = await post(pageId, revisionId, 'effects');
        expect(res.status).toBe(200);
        await crowi.drainSideEffects();
        expect(adds).toHaveLength(1);
        expect(await crowi.model('Activity').countDocuments({ target: objectId(pageId), action: 'COMMENT', event: objectId(res.body.comment._id) })).toBe(1);
        expect((await Page.findById(pageId)).commentCount).toBe(1);
        const listed = await request(app).get('/api/comments').set(authHeaders(accessToken)).query({ page_id: pageId });
        expect(listed.body.comments).toEqual([res.body.comment]);
      } finally {
        crowi.event('Comment').off('add', onAdd);
      }
    });

    it('creates a new row for an identical repeated post, and deletes both with the old DELETE route, leaving no Activity and a zero count', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-delete-roundtrip`);
      const one = await post(pageId, revisionId, 'same');
      const two = await post(pageId, revisionId, 'same');
      expect(one.body.comment._id).not.toBe(two.body.comment._id);
      await crowi.drainSideEffects();
      for (const res of [one, two]) {
        const deleted = await request(app).delete('/api/comments').set(authHeaders(accessToken)).send({ comment_id: res.body.comment._id, page_id: pageId });
        expect(deleted.status).toBe(200);
      }
      await crowi.drainSideEffects();
      expect(await related(pageId)).toEqual({ comments: 0, activities: 0 });
      expect((await Page.findById(pageId)).commentCount).toBe(0);
    });

    it('does not create a MENTION Activity for a comment that looks like a mention', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-mention`);
      expect((await post(pageId, revisionId, 'hello @honoCommentOther')).status).toBe(200);
      await crowi.drainSideEffects();
      expect(await crowi.model('Activity').countDocuments({ target: objectId(pageId), action: 'MENTION' })).toBe(0);
    });

    it('still answers 200 when the Activity cannot be saved', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-activity-fails`);
      const spy = jest.spyOn(crowi.model('Activity'), 'createCommentForService').mockRejectedValueOnce(new Error('activity failed'));
      try {
        expect((await post(pageId, revisionId, 'no activity')).status).toBe(200);
        await crowi.drainSideEffects();
      } finally {
        spy.mockRestore();
      }
      expect(await crowi.model('Activity').countDocuments({ target: objectId(pageId) })).toBe(0);
    });

    it('answers 400 with the message when the save fails, and starts nothing', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-save-fails`);
      const spy = jest.spyOn(Comment.prototype, 'save').mockRejectedValueOnce(new Error('save failed'));
      try {
        const res = await post(pageId, revisionId, 'nope');
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: { code: 'INVALID_REQUEST', message: 'save failed' } });
      } finally {
        spy.mockRestore();
      }
      await crowi.drainSideEffects();
      expect(await related(pageId)).toEqual({ comments: 0, activities: 0 });
    });

    it('answers 400 when authorization throws, without writing', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-authorize-fails`);
      const spy = jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage').mockRejectedValueOnce(new Error('authorize failed'));
      try {
        const res = await post(pageId, revisionId, 'nope');
        expect(res.status).toBe(400);
        expect(res.body.error.message).toBe('authorize failed');
      } finally {
        spy.mockRestore();
      }
      expect(await related(pageId)).toEqual({ comments: 0, activities: 0 });
    });

    it('answers 400 after the effects started when the creator cannot be populated, and does not auto-watch', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-populate-fails`);
      const spy = jest.spyOn(Comment.prototype, 'populate').mockRejectedValueOnce(new Error('populate failed'));
      try {
        const res = await post(pageId, revisionId, 'saved anyway', otherAccessToken);
        expect(res.status).toBe(400);
        expect(res.body.error.message).toBe('populate failed');
      } finally {
        spy.mockRestore();
      }
      await crowi.drainSideEffects();
      expect(await Comment.countDocuments({ page: objectId(pageId), comment: 'saved anyway' })).toBe(1);
      expect(await Watcher.countDocuments({ user: otherUserId, target: objectId(pageId) })).toBe(0);
    });

    it('answers 200 with newlyWatching=false when auto-watch rejects with an Error', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-watch-error`);
      const spy = jest.spyOn(autoWatch, 'autoWatchPage').mockRejectedValueOnce(new Error('watch failed'));
      try {
        const res = await post(pageId, revisionId, 'watch error');
        expect(res.status).toBe(200);
        expect(res.body.newlyWatching).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
    ])('answers 400 with the TypeError message when auto-watch rejects with %s, the comment already saved', async (_name, reason) => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}post-watch-${_name}`);
      const spy = jest.spyOn(autoWatch, 'autoWatchPage').mockRejectedValueOnce(reason);
      try {
        const res = await post(pageId, revisionId, 'watch reject');
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_REQUEST');
        expect(res.body.error.message).toMatch(/Cannot read properties of (null|undefined)/);
      } finally {
        spy.mockRestore();
      }
      await crowi.drainSideEffects();
      expect(await Comment.countDocuments({ page: objectId(pageId), comment: 'watch reject' })).toBe(1);
    });
  });

  // feature-watch-autosubscribe — commenting auto-creates a WATCH watcher
  // row for the commenter, surfaced synchronously via `newlyWatching`.
  describe('POST /api/comments — auto-watch', () => {
    it('sets newlyWatching=true and creates a WATCH row for a first-time commenter', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}autowatch-new`);

      const res = await request(app)
        .post('/api/comments')
        .set(authHeaders(otherAccessToken))
        .send({ page_id: pageId, revision_id: revisionId, comment: 'first comment from other' });

      expect(res.status).toBe(200);
      expect(res.body.newlyWatching).toBe(true);

      const watcher = await Watcher.findOne({ user: otherUserId, target: new Types.ObjectId(pageId) });
      expect(watcher).not.toBeNull();
      expect(watcher.status).toBe(Watcher.STATUS_WATCH);
    });

    it('sets newlyWatching=false on a second comment (already watching)', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}autowatch-second`);
      const headers = authHeaders(otherAccessToken);

      const first = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'one' });
      expect(first.body.newlyWatching).toBe(true);

      const second = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'two' });
      expect(second.status).toBe(200);
      expect(second.body.newlyWatching).toBe(false);

      // Exactly one row — no duplicate WATCH on the repeat comment.
      expect(await Watcher.countDocuments({ user: otherUserId, target: new Types.ObjectId(pageId) })).toBe(1);
    });

    it('respects an existing IGNORE row: newlyWatching=false and status stays IGNORE', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}autowatch-ignore`);
      await Watcher.watchByPageId(otherUserId, new Types.ObjectId(pageId), Watcher.STATUS_IGNORE);

      const res = await request(app)
        .post('/api/comments')
        .set(authHeaders(otherAccessToken))
        .send({ page_id: pageId, revision_id: revisionId, comment: 'commenting while ignoring' });

      expect(res.status).toBe(200);
      expect(res.body.newlyWatching).toBe(false);

      const watcher = await Watcher.findOne({ user: otherUserId, target: new Types.ObjectId(pageId) });
      expect(watcher.status).toBe(Watcher.STATUS_IGNORE);
    });
  });

  describe('DELETE /api/comments', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app)
        .delete('/api/comments')
        .send({ comment_id: '000000000000000000000000', page_id: '000000000000000000000000' })
        .set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('deletes a comment when caller has page grant', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-basic`);
      const headers = authHeaders(accessToken);

      const addRes = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'will be removed' });
      const commentId = addRes.body.comment._id as string;

      const delRes = await request(app).delete('/api/comments').set(headers).send({ comment_id: commentId, page_id: pageId });

      expect(delRes.status).toBe(200);
      expect(delRes.body.ok).toBe(true);
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(0);
    });

    it('answers a delete on an unreadable page exactly as on a missing page', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-grant`, '# private', 4);
      const headers = authHeaders(accessToken);

      const addRes = await request(app).post('/api/comments').set(headers).send({ page_id: pageId, revision_id: revisionId, comment: 'mine' });
      const commentId = addRes.body.comment._id as string;

      const removeAsOther = (page_id: string) =>
        request(app).delete('/api/comments').set(authHeaders(otherAccessToken)).send({ comment_id: commentId, page_id });
      const unreadable = await removeAsOther(pageId);
      const missing = await removeAsOther(new Types.ObjectId().toString());

      expect({ status: missing.status, code: missing.body.error.code }).toEqual({ status: 404, code: 'COMMENT_NOT_FOUND' });
      expect({ status: unreadable.status, body: unreadable.body }).toEqual({ status: missing.status, body: missing.body });
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(1);
    });

    it('returns 404 COMMENT_NOT_FOUND when comment does not exist', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}delete-missing`);

      const res = await request(app)
        .delete('/api/comments')
        .set(authHeaders(accessToken))
        .send({ comment_id: new Types.ObjectId().toString(), page_id: pageId });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('COMMENT_NOT_FOUND');
    });

    it('returns 400 INVALID_REQUEST when ids are malformed', async () => {
      const res = await request(app).delete('/api/comments').set(authHeaders(accessToken)).send({ comment_id: 'bad', page_id: 'also-bad' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 404 when the comment does not belong to the given page_id (crowi-review CLS-002)', async () => {
      const pageA = await createTestPage(`${PATH_PREFIX}del-a`);
      const pageB = await createTestPage(`${PATH_PREFIX}del-b`);
      // The comment lives on page B.
      const addRes = await request(app)
        .post('/api/comments')
        .set(authHeaders(accessToken))
        .send({ page_id: pageB.pageId, revision_id: pageB.revisionId, comment: 'lives on B' });
      expect(addRes.status).toBe(200);
      const commentId = addRes.body.comment._id as string;

      // Deleting via page_id = A (the caller is granted on A) must not reach a
      // comment that belongs to B — even though grant on A passes.
      const delRes = await request(app).delete('/api/comments').set(authHeaders(accessToken)).send({ comment_id: commentId, page_id: pageA.pageId });
      expect(delRes.status).toBe(404);
      expect(delRes.body.error.code).toBe('COMMENT_NOT_FOUND');
      // The comment still exists.
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(1);
    });
  });

  describe('DELETE /api/comments — comment delete service', () => {
    const objectId = (id: string) => new Types.ObjectId(id);
    const del = (pageId: string, commentId: string, token = accessToken) =>
      request(app).delete('/api/comments').set(authHeaders(token)).send({ comment_id: commentId, page_id: pageId });
    const postAs = async (token: string, pageId: string, revisionId: string) => {
      const res = await request(app).post('/api/comments').set(authHeaders(token)).send({ page_id: pageId, revision_id: revisionId, comment: 'to remove' });
      expect(res.status).toBe(200);
      return res.body.comment._id as string;
    };

    it('removes the COMMENT Activities and their notification references, recounts, and announces the removal once after the row is gone', async () => {
      const Activity = crowi.model('Activity');
      const Notification = crowi.model('Notification');
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-effects`);
      const commentId = await postAs(otherAccessToken, pageId, revisionId);
      await crowi.drainSideEffects();
      const own = await Activity.findOne({ event: objectId(commentId) }).lean();
      expect(own).not.toBeNull();
      const row = { user: own?.user, targetModel: 'Page', target: objectId(pageId), eventModel: 'Comment', event: objectId(commentId), action: 'COMMENT' };
      const second = (await Activity.collection.insertOne({ ...row, createdAt: new Date() } as never)).insertedId;
      // An Activity of another comment on the same page and action: not this comment's, so it stays.
      const foreign = (await Activity.collection.insertOne({ ...row, event: new Types.ObjectId(), createdAt: new Date() } as never)).insertedId;
      const mixed = (
        await Notification.collection.insertOne({
          user: otherUserId,
          targetModel: 'Page',
          target: objectId(pageId),
          action: 'COMMENT',
          activities: [own?._id, second, foreign],
          status: 'UNREAD',
          createdAt: new Date(),
        } as never)
      ).insertedId;

      const removedComments: Array<{ id: string; rowGone: boolean }> = [];
      const removedActivities: string[] = [];
      const onComment = async (doc: { _id: Types.ObjectId }) => {
        removedComments.push({ id: String(doc._id), rowGone: (await Comment.countDocuments({ _id: doc._id })) === 0 });
      };
      const onActivity = (doc: { _id: Types.ObjectId }) => removedActivities.push(String(doc._id));
      crowi.event('Comment').on('remove', onComment);
      crowi.event('Activity').on('remove', onActivity);
      try {
        const res = await del(pageId, commentId);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });
        await crowi.drainSideEffects();
      } finally {
        crowi.event('Comment').off('remove', onComment);
        crowi.event('Activity').off('remove', onActivity);
      }
      expect(removedComments).toEqual([{ id: commentId, rowGone: true }]);
      expect(removedActivities.sort()).toEqual([String(own?._id), String(second)].sort());
      expect(await Activity.countDocuments({ event: objectId(commentId) })).toBe(0);
      expect(await Activity.countDocuments({ _id: foreign })).toBe(1);
      expect((await Notification.findById(mixed).lean())?.activities.map(String)).toEqual([String(foreign)]);
      expect((await Page.findById(pageId)).commentCount).toBe(0);
      await Activity.deleteMany({ _id: foreign });
      await Notification.deleteMany({ _id: mixed });
    });

    it('answers 200 even when removing the Activities fails, and a repeated delete is a plain 404', async () => {
      const Activity = crowi.model('Activity');
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-job-fails`);
      const commentId = await postAs(accessToken, pageId, revisionId);
      await crowi.drainSideEffects();
      const spy = jest.spyOn(Activity, 'find').mockRejectedValueOnce(new Error('find failed'));
      try {
        expect((await del(pageId, commentId)).status).toBe(200);
        await crowi.drainSideEffects();
      } finally {
        spy.mockRestore();
      }
      expect((await Page.findById(pageId)).commentCount).toBe(0);
      const again = await del(pageId, commentId);
      expect({ status: again.status, code: again.body.error.code }).toEqual({ status: 404, code: 'COMMENT_NOT_FOUND' });
    });

    it('decides on the Page the read returned and the actor, at level comment for the author and manage for another, with lifecycle any', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-authorize`);
      const mine = await postAs(accessToken, pageId, revisionId);
      const theirs = await postAs(otherAccessToken, pageId, revisionId);
      const me = await crowi.model('User').findOne({ username: 'honoCommentTester' }).exec();
      const read = jest.spyOn(Page, 'findPageByIdAndGrantedUser');
      const authorize = jest.spyOn(pageAuthorizationWrite, 'authorizePageMutation');
      try {
        expect((await del(pageId, mine)).status).toBe(200);
        expect((await del(pageId, theirs)).status).toBe(200);
        const pages = await Promise.all(read.mock.results.map((result) => result.value));
        expect(authorize.mock.calls.map(([, page, actor, level, options]) => [page, String(actor), level, options])).toEqual([
          [pages[0], String(me?._id), 'comment', { lifecycle: 'any' }],
          [pages[1], String(me?._id), 'manage', { lifecycle: 'any' }],
        ]);
      } finally {
        read.mockRestore();
        authorize.mockRestore();
      }
    });

    it('does not look for the comment when the page cannot be read, and answers 404', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}delete-unreadable`, '# private', 4);
      const findOne = jest.spyOn(Comment, 'findOne');
      try {
        const res = await del(pageId, new Types.ObjectId().toString(), otherAccessToken);
        expect({ status: res.status, code: res.body.error.code }).toEqual({ status: 404, code: 'COMMENT_NOT_FOUND' });
        expect(findOne).not.toHaveBeenCalled();
      } finally {
        findOne.mockRestore();
      }
    });

    it('answers 200 without announcing anything when the row disappears between the authorization and the delete', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-vanishes`);
      const commentId = await postAs(accessToken, pageId, revisionId);
      await crowi.drainSideEffects();
      const original = pageAuthorizationWrite.authorizePageMutation;
      const spy = jest.spyOn(pageAuthorizationWrite, 'authorizePageMutation').mockImplementation(async (...args: Parameters<typeof original>) => {
        const decision = await original(...args);
        await Comment.deleteOne({ _id: objectId(commentId) });
        return decision;
      });
      const removed: unknown[] = [];
      const onRemove = (doc: unknown) => removed.push(doc);
      crowi.event('Comment').on('remove', onRemove);
      try {
        expect((await del(pageId, commentId)).status).toBe(200);
        await crowi.drainSideEffects();
        expect(removed).toEqual([]);
      } finally {
        crowi.event('Comment').off('remove', onRemove);
        spy.mockRestore();
      }
    });

    it('answers 400 with the message, keeping the deletion and its effects, when a synchronous remove listener throws', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-listener-throws`);
      const commentId = await postAs(accessToken, pageId, revisionId);
      await crowi.drainSideEffects();
      const boom = () => {
        throw new Error('listener failed');
      };
      crowi.event('Comment').prependListener('remove', boom);
      try {
        const res = await del(pageId, commentId);
        expect({ status: res.status, message: res.body.error.message }).toEqual({ status: 400, message: 'listener failed' });
        await crowi.drainSideEffects();
      } finally {
        crowi.event('Comment').off('remove', boom);
      }
      expect(await Comment.countDocuments({ _id: objectId(commentId) })).toBe(0);
      expect((await Page.findById(pageId)).commentCount).toBe(0);
    });

    it('answers a rejection with no value as the common 500 and the failed delete starts no effect', async () => {
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}delete-null-rejection`);
      const commentId = await postAs(accessToken, pageId, revisionId);
      await crowi.drainSideEffects();
      const read = jest.spyOn(Page, 'findPageByIdAndGrantedUser').mockRejectedValueOnce(undefined);
      try {
        const res = await del(pageId, commentId);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
      } finally {
        read.mockRestore();
      }
      const deleteOne = jest.spyOn(Comment, 'deleteOne').mockImplementationOnce((() => ({ exec: () => Promise.reject(new Error('delete failed')) })) as never);
      const trackSpy = jest.spyOn(crowi, 'trackSideEffect');
      try {
        const res = await del(pageId, commentId);
        expect({ status: res.status, message: res.body.error.message }).toEqual({ status: 400, message: 'delete failed' });
        expect(trackSpy).not.toHaveBeenCalled();
      } finally {
        deleteOne.mockRestore();
        trackSpy.mockRestore();
      }
      expect(await Comment.countDocuments({ _id: objectId(commentId) })).toBe(1);
    });
  });

  describe('a comment by a suspended or deleted user', () => {
    it('lists a suspended creator as usual and a deleted one (even without a username) as the blank deleted user, leaving the body as written', async () => {
      const [suspendedUser, deletedUser] = await Promise.all([
        createTestUser({ name: 'Suspended Commenter', username: 'honoCommentSuspended', email: 'hono-comment-suspended@example.com' }),
        createTestUser({ name: 'Deleted Commenter', username: 'honoCommentDeleted', email: 'hono-comment-deleted@example.com' }),
      ]);
      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}gone-commenters`);
      for (const [who, text] of [
        [suspendedUser, 'from suspended'],
        [deletedUser, 'ping @honoCommentDeleted (Deleted Commenter)'],
      ] as const) {
        const added = await request(app)
          .post('/api/comments')
          .set(authHeaders(who.accessToken))
          .send({ page_id: pageId, revision_id: revisionId, comment: text });
        expect(added.status).toBe(200);
      }
      const users = crowi.model('User').collection;
      await users.updateOne({ _id: suspendedUser.user._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
      await users.updateOne({ _id: deletedUser.user._id }, { $set: { status: crowi.model('User').STATUS_DELETED }, $unset: { username: '' } });

      const res = await request(app).get('/api/comments').query({ page_id: pageId }).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      const byText = (text: string) => res.body.comments.find((c: { comment: string }) => c.comment === text);
      const suspended = byText('from suspended');
      expect(suspended.creator).toMatchObject({ _id: String(suspendedUser.user._id), name: 'Suspended Commenter', username: 'honoCommentSuspended' });
      expect(suspended.creator).not.toHaveProperty('deleted');
      const deleted = byText('ping @honoCommentDeleted (Deleted Commenter)');
      expect(deleted.creator).toMatchObject({ _id: String(deletedUser.user._id), name: '', username: '', email: '', image: null, deleted: true });
      expect(JSON.stringify(deleted.creator)).not.toContain('Deleted Commenter');
    });
  });
});

describe('Routes /api/comments — levels and reachable references (RFC-0026 mutation leaf)', () => {
  const PATH_PREFIX = '/hono-comment-levels/';
  let owner: { _id: Types.ObjectId };
  let ownerToken: string;
  let reader: { _id: Types.ObjectId };
  let readerToken: string;

  beforeAll(async () => {
    const [a, b] = await Promise.all([
      createTestUser({ name: 'Comment Levels Owner', username: 'commentLevelsOwner', email: 'comment-levels-owner@example.com' }),
      createTestUser({ name: 'Comment Levels Reader', username: 'commentLevelsReader', email: 'comment-levels-reader@example.com' }),
    ]);
    owner = a.user;
    ownerToken = a.accessToken;
    reader = b.user;
    readerToken = b.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const createPage = async (slug: string, grant?: number) => {
    const res = await request(app)
      .post('/api/pages')
      .set(authHeaders(ownerToken))
      .send({ path: `${PATH_PREFIX}${slug}`, body: '# c', ...(grant ? { grant } : {}) });
    expect(res.status).toBe(200);
    return { pageId: res.body.page._id as string, revisionId: res.body.page.revision._id as string };
  };
  const post = (token: string, pageId: string, revisionId: string, comment = 'hello') =>
    request(app).post('/api/comments').set(authHeaders(token)).send({ page_id: pageId, revision_id: revisionId, comment });

  describe('M-5 の自他比較・lifecycle、R-A1 の GET/POST foreign/orphan404・Comment/count非変更、認可とref queryの同じevidence参照', () => {
    it("deletes one's own comment at comment level and another's only at manage, and refuses a foreign or orphan revision reference with 404 and no write", async () => {
      const Comment = crowi.model('Comment');
      const Page = crowi.model('Page');
      // Under model authority the levels differ: the reader may comment, the owner manages.
      const head = await publishPolicy(crowi, [binding('user', reader._id, 'comment'), binding('user', owner._id, 'manage')]);
      const modelRevision = new Types.ObjectId();
      const modelPage = await pageUnder(head, { path: `${PATH_PREFIX}model`, creator: owner._id, revision: modelRevision });
      await crowi.model('Revision').collection.insertOne({ _id: modelRevision, page: modelPage, path: `${PATH_PREFIX}model`, body: '# m' });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      try {
        const mine = await post(readerToken, String(modelPage), String(modelRevision), 'by reader');
        expect(mine.status).toBe(200);
        const theirs = await post(ownerToken, String(modelPage), String(modelRevision), 'by owner');
        expect(theirs.status).toBe(200);
        const remove = (token: string, commentId: string) =>
          request(app)
            .delete('/api/comments')
            .set(authHeaders(token))
            .send({ comment_id: commentId, page_id: String(modelPage) });
        expect((await remove(readerToken, theirs.body.comment._id)).status).not.toBe(200);
        expect(await Comment.countDocuments({ _id: theirs.body.comment._id })).toBe(1);
        expect((await remove(readerToken, mine.body.comment._id)).status).toBe(200);
        const again = await post(readerToken, String(modelPage), String(modelRevision), 'by reader again');
        expect((await remove(ownerToken, again.body.comment._id)).status).toBe(200);
      } finally {
        setRequestAuthorityForTests(crowi, null);
        await Comment.deleteMany({ page: modelPage });
        await crowi.model('Page').collection.deleteOne({ _id: modelPage });
      }
      const { pageId, revisionId } = await createPage('levels');

      // A revision of another Page, or a staged row no snapshot made canonical: 404, no Comment, no count change.
      const other = await createPage('other');
      const orphanId = new Types.ObjectId();
      await crowi.model('Revision').collection.insertOne({
        _id: orphanId,
        page: new Types.ObjectId(pageId),
        path: `${PATH_PREFIX}levels`,
        body: 'staged',
        authorizationStage: { id: new Types.ObjectId(), pageId: new Types.ObjectId(pageId), accessVectorDigest: 'd' },
      });
      const before = {
        comments: await Comment.countDocuments({ page: new Types.ObjectId(pageId) }),
        count: (await Page.findById(pageId).lean())?.commentCount,
      };
      for (const [label, ref] of [
        ['foreign', other.revisionId],
        ['orphan', String(orphanId)],
      ] as const) {
        const res = await post(readerToken, pageId, ref);
        expect({ label, status: res.status, code: res.body.error?.code }).toEqual({ label, status: 404, code: 'PAGE_NOT_FOUND' });
        const list = await request(app).get('/api/comments').set(authHeaders(readerToken)).query({ revision_id: ref });
        expect({ label, list: list.status === 404 || (list.body.comments ?? []).length === 0 }).toEqual({ label, list: true });
      }
      expect({
        comments: await Comment.countDocuments({ page: new Types.ObjectId(pageId) }),
        count: (await Page.findById(pageId).lean())?.commentCount,
      }).toEqual(before);

      // The reference query is bound to the very evidence the authorization returned.
      const reachability = await import('src/service/page-access/revision-reachability');
      const authorize = jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage');
      const reference = jest.spyOn(reachability, 'findReachableRevisionRef');
      expect((await post(readerToken, pageId, revisionId)).status).toBe(200);
      const authorized = (await authorize.mock.results[0].value) as { evidence: unknown };
      expect(reference.mock.calls[0][3]).toBe(authorized.evidence);
      // A trashed Page still takes comments from someone allowed on any lifecycle; a stranger to a private Page never.
      const privatePage = await createPage('private', 4);
      expect((await post(readerToken, privatePage.pageId, privatePage.revisionId)).status).toBe(404);
      void reader;
      void owner;
    });
  });

  it('answers 404 COMMENT_NOT_FOUND and keeps the comment when model authority hides the page from the deleter', async () => {
    const Comment = crowi.model('Comment');
    const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
    const revisionId = new Types.ObjectId();
    const pageId = await pageUnder(head, { path: `${PATH_PREFIX}hidden-delete`, creator: owner._id, revision: revisionId });
    await crowi.model('Revision').collection.insertOne({ _id: revisionId, page: pageId, path: `${PATH_PREFIX}hidden-delete`, body: '# h' });
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    try {
      const added = await post(ownerToken, String(pageId), String(revisionId), 'by owner');
      expect(added.status).toBe(200);
      const commentId = added.body.comment._id as string;
      // The page itself is unreadable to the deleter, so the delete is refused at the read, not at the mutation.
      expect(
        (
          await request(app)
            .get('/api/comments')
            .query({ page_id: String(pageId) })
            .set(authHeaders(readerToken))
        ).status,
      ).toBe(404);

      const removed = await request(app)
        .delete('/api/comments')
        .set(authHeaders(readerToken))
        .send({ comment_id: commentId, page_id: String(pageId) });
      expect(removed.status).toBe(404);
      expect(removed.body.error.code).toBe('COMMENT_NOT_FOUND');
      expect(await Comment.countDocuments({ _id: new Types.ObjectId(commentId) })).toBe(1);
    } finally {
      setRequestAuthorityForTests(crowi, null);
      await Comment.deleteMany({ page: pageId });
      await crowi.model('Page').collection.deleteOne({ _id: pageId });
    }
  });
});
