import { Types } from 'mongoose';
import request from 'supertest';

import { app, crowi } from 'src/test/setup';
import { captureNativeCalls, captureQueries } from 'src/test/authorization-fixtures';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';

/**
 * RFC-0006 Phase 4 Batch 3 — integration tests for the migrated
 * `revision` resource. Exercises the literal-vs-template ordering
 * (`/pages/revisions` must beat `/pages/revisions/{id}` for the
 * `?ids=...` list form), the grant + existence-leak guards, and the
 * Phase 8 `savedBy` / `contributors` surfacing for collab-flow
 * checkpoints.
 */

const cleanupPathPrefix = (prefix: string) => {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const filter = { path: { $regex: `^${prefix}` } };
  return Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter)]);
};

describe('Routes /api/pages/.../revisions (Hono)', () => {
  const PATH_PREFIX = '/hono-revision-test/';
  let accessToken: string;
  let accessTokenUserId: string;
  let otherAccessToken: string;

  beforeAll(async () => {
    const [{ accessToken: token, user }, { accessToken: otherToken }] = await Promise.all([
      createTestUser({ name: 'Revision Tester', username: 'honoRevisionTester', email: 'hono-revision-tester@example.com' }),
      createTestUser({ name: 'Revision Other', username: 'honoRevisionOther', email: 'hono-revision-other@example.com' }),
    ]);
    accessToken = token;
    accessTokenUserId = user._id.toString();
    otherAccessToken = otherToken;
  });

  afterEach(() => cleanupPathPrefix(PATH_PREFIX));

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

  const updateTestPage = async (pageId: string, body: string) => {
    const res = await request(app).put('/api/pages').set(authHeaders(accessToken)).send({ page_id: pageId, body });
    expect(res.status).toBe(200);
    return res.body.page.revision._id as string;
  };

  // DC-5: force the cosmetic `revision.path` rename-sync step to throw
  // mid-rename (same technique as `page-lifecycle-epoch.test.ts`'s AC-30
  // coverage). The page's own path write already lands durably before this
  // step, so the page moves to `newPath` in the DB while `revision.path` is
  // left stale, still reading the pre-rename value — the discriminating
  // setup the AC-3/AC-4/AC-5 "grant/history survives a failed path-sync"
  // tests below rely on.
  const renameWithFailedPathSync = async (page: unknown, newPath: string, user: unknown): Promise<void> => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const spy = jest.spyOn(Revision, 'updateRevisionListByPath').mockImplementationOnce(async () => {
      throw new Error('simulated revision-path rewrite failure');
    });
    try {
      await expect(Page.rename(page, newPath, user, {})).rejects.toThrow('simulated revision-path rewrite failure');
    } finally {
      spy.mockRestore();
    }
  };

  describe('GET /api/pages/:page_id/revisions', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).get('/api/pages/000000000000000000000000/revisions').set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_REQUEST when page_id is malformed', async () => {
      const res = await request(app).get('/api/pages/not-an-objectid/revisions').set(authHeaders(accessToken));

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 404 PAGE_NOT_FOUND for a non-existent page_id', async () => {
      const res = await request(app).get(`/api/pages/${new Types.ObjectId().toString()}/revisions`).set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller has no grant', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}private`, '# private', 4);

      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(otherAccessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 200 with revisions in createdAt desc order and excludes body', async () => {
      const { pageId, revisionId: firstRevisionId } = await createTestPage(`${PATH_PREFIX}list-order`, '# v1');
      const secondRevisionId = await updateTestPage(pageId, '# v2');
      const thirdRevisionId = await updateTestPage(pageId, '# v3');

      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revisions).toHaveLength(3);

      const ids = res.body.revisions.map((r: { _id: string }) => r._id);
      expect(ids).toEqual([thirdRevisionId, secondRevisionId, firstRevisionId]);

      for (const r of res.body.revisions) {
        expect(r.body).toBeUndefined();
        expect(r.path).toBe(`${PATH_PREFIX}list-order`);
        expect(r.author.username).toBe('honoRevisionTester');
      }

      expect(res.body.pager).toEqual({ prev: null, next: null, offset: 0 });
    });

    it('AC-4/AC-5: still lists a pre-rename revision by page id even when the cosmetic path-sync step fails', async () => {
      const Page = crowi.model('Page');
      const user = await crowi.model('User').findOne({ username: 'honoRevisionTester' });

      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}rename-sync-fail`, '# v1');
      const page = await Page.findById(pageId);
      await renameWithFailedPathSync(page, `${PATH_PREFIX}rename-sync-fail-2`, user);

      // AC-4: `listRevisions` resolves by the immutable `page` id (the URL
      // param), never by `path` — the revision is found despite its
      // on-disk `path` still reading the pre-rename value.
      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));
      expect(res.status).toBe(200);
      expect(res.body.revisions.map((r: { _id: string }) => r._id)).toEqual([revisionId]);
    });

    it('honors limit and offset and returns pager.next when more exist', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}paged`, '# v1');
      await updateTestPage(pageId, '# v2');
      await updateTestPage(pageId, '# v3');

      const first = await request(app).get(`/api/pages/${pageId}/revisions`).query({ limit: 2, offset: 0 }).set(authHeaders(accessToken));

      expect(first.status).toBe(200);
      expect(first.body.revisions).toHaveLength(2);
      expect(first.body.pager).toEqual({ prev: null, next: 2, offset: 0 });

      const second = await request(app).get(`/api/pages/${pageId}/revisions`).query({ limit: 2, offset: 2 }).set(authHeaders(accessToken));

      expect(second.status).toBe(200);
      expect(second.body.revisions).toHaveLength(1);
      expect(second.body.pager).toEqual({ prev: 0, next: null, offset: 2 });
    });

    it('omits savedBy/contributors for revisions without collab metadata (v1.x fallback)', async () => {
      const { pageId } = await createTestPage(`${PATH_PREFIX}v1x`, '# legacy');

      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revisions).toHaveLength(1);
      expect(res.body.revisions[0].author).toBeDefined();
      expect(res.body.revisions[0].author.username).toBe('honoRevisionTester');
      expect(res.body.revisions[0].savedBy).toBeUndefined();
      expect(res.body.revisions[0].contributors).toBeUndefined();
    });

    it('surfaces savedBy + contributors when present on the Revision document', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const User = crowi.model('User');

      const savedByUser = await User.findOne({ username: 'honoRevisionTester' });
      const peerUser = await User.findOne({ username: 'honoRevisionOther' });
      expect(savedByUser).not.toBeNull();
      expect(peerUser).not.toBeNull();

      const { pageId } = await createTestPage(`${PATH_PREFIX}collab-checkpoint`, '# v1');
      const page = await Page.findById(pageId);
      expect(page).not.toBeNull();

      await Revision.create({
        path: page.path,
        // DC-5: a real collab-flow save always goes through `prepareRevision`
        // and gets `page` stamped — set it explicitly here since this test
        // inserts the Revision document directly instead of driving the
        // collab save flow.
        page: page._id,
        body: '# v2 collab',
        format: 'markdown',
        author: savedByUser._id,
        savedBy: savedByUser._id,
        contributors: [peerUser._id],
        // Numbered above the first save, as an accepted save numbers it.
        historySequence: 2,
      });

      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revisions.length).toBeGreaterThanOrEqual(2);

      const collabRev = res.body.revisions[0];
      expect(collabRev.savedBy).toBeDefined();
      expect(collabRev.savedBy.username).toBe('honoRevisionTester');
      expect(Array.isArray(collabRev.contributors)).toBe(true);
      expect(collabRev.contributors).toHaveLength(1);
      expect(collabRev.contributors[0].username).toBe('honoRevisionOther');

      const legacyRev = res.body.revisions[1];
      expect(legacyRev.savedBy).toBeUndefined();
      expect(legacyRev.contributors).toBeUndefined();
    });

    it('shows a deleted author, saver and contributor as the blank deleted user and a missing contributor as absent', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const User = crowi.model('User');
      const gone = await createTestUser({ name: 'Revision Gone', username: 'honoRevisionGone', email: 'hono-revision-gone@example.com' });
      const { pageId } = await createTestPage(`${PATH_PREFIX}deleted-collab`, '# v1');
      const page = await Page.findById(pageId);
      await Revision.create({
        path: page.path,
        page: page._id,
        body: '# v2 by gone',
        format: 'markdown',
        author: gone.user._id,
        savedBy: gone.user._id,
        contributors: [gone.user._id, new Types.ObjectId()],
        // Numbered above the first save, as an accepted save numbers it.
        historySequence: 2,
      });
      await User.collection.updateOne({ _id: gone.user._id }, { $set: { status: User.STATUS_DELETED } });

      const res = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      const blank = { _id: String(gone.user._id), name: '', username: '', email: '', image: null, deleted: true };
      const [rev] = res.body.revisions;
      expect(rev.author).toMatchObject(blank);
      expect(rev.savedBy).toMatchObject(blank);
      expect(rev.contributors).toHaveLength(1);
      expect(rev.contributors[0]).toMatchObject(blank);
    });
  });

  describe('GET /api/pages/revisions/:id', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).get('/api/pages/revisions/000000000000000000000000').set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_REQUEST for malformed id', async () => {
      const res = await request(app).get('/api/pages/revisions/bad-id').set(authHeaders(accessToken));

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 404 PAGE_NOT_FOUND for a non-existent id', async () => {
      const res = await request(app).get(`/api/pages/revisions/${new Types.ObjectId().toString()}`).set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('hides a draft from everyone but its author (RFC-0004) — a draft is GRANT_PUBLIC, so the grant check alone lets anyone read it', async () => {
      const created = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(accessToken))
        .send({ path: `${PATH_PREFIX}secret-draft`, initialBody: '# not for other eyes' });
      expect(created.status).toBe(201);

      const draftPageId = created.body.pageId;
      const Page = crowi.model('Page');
      const draftPage = await Page.findById(draftPageId);
      expect(draftPage?.isDraft()).toBe(true);
      const draftRevisionId = draftPage?.revision?.toString();
      expect(draftRevisionId).toBeTruthy();

      // The author still reads their own draft.
      const asAuthor = await request(app).get(`/api/pages/revisions/${draftRevisionId}`).set(authHeaders(accessToken));
      expect(asAuthor.status).toBe(200);
      expect(asAuthor.body.revision.body).toBe('# not for other eyes');

      // Anyone else must not — and must not learn it exists either.
      const asOther = await request(app).get(`/api/pages/revisions/${draftRevisionId}`).set(authHeaders(otherAccessToken));
      expect(asOther.status).toBe(404);
      expect(asOther.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 200 with the revision body and populated author', async () => {
      const { revisionId, path } = await createTestPage(`${PATH_PREFIX}detail`, '# the body');

      const res = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revision).toBeDefined();
      expect(res.body.revision._id).toBe(revisionId);
      expect(res.body.revision.path).toBe(path);
      expect(res.body.revision.body).toBe('# the body');
      expect(res.body.revision.author.username).toBe('honoRevisionTester');
    });

    it('returns 404 PAGE_NOT_FOUND when caller has no grant on the revisions page', async () => {
      const { revisionId } = await createTestPage(`${PATH_PREFIX}detail-private`, '# private', 4);

      const res = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(otherAccessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-3: resolves the CURRENT (renamed) page via revision.page, not a path reverse-lookup', async () => {
      const Page = crowi.model('Page');
      const user = await crowi.model('User').findOne({ username: 'honoRevisionTester' });

      const { pageId, revisionId } = await createTestPage(`${PATH_PREFIX}detail-rename-old`, '# pre-rename body');
      const page = await Page.findById(pageId);
      await Page.rename(page, `${PATH_PREFIX}detail-rename-new`, user, {});

      const res = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(accessToken));
      expect(res.status).toBe(200);
      expect(res.body.revision._id).toBe(revisionId);
      // The wire `path` field still mirrors the (synced) current path —
      // AC-6 preserves it for display, even though resolution no longer
      // depends on it.
      expect(res.body.revision.path).toBe(`${PATH_PREFIX}detail-rename-new`);
    });

    it('AC-3 (fix): does not leak a deleted page’s private revision through a path a different page later reused', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');

      // Page A: owner-only (grant 4), so only its creator (accessToken
      // user) can read it. Hard-delete it WITHOUT going through
      // `Page.removePage` (simulating a revision left orphaned by a
      // standard-lifecycle deviation — the same class this feature's
      // migration reports, see `revision-page-ref-backfill`) so its
      // revision survives with a stale `path`/`page` pointing at the now-
      // gone page A.
      const { pageId: pageAId, revisionId: revisionAId, path } = await createTestPage(`${PATH_PREFIX}reuse-path`, '# private A', 4);
      await Page.deleteOne({ _id: pageAId });

      // Page B: a completely unrelated PUBLIC page later created at the
      // SAME path. Pre-fix, `getRevisionRoute` resolved the owning page by
      // reverse `path` lookup — it would have matched page B here and let
      // ANY caller (including `otherAccessToken`, never granted on A) read
      // A's private revision body through B's public grant.
      await createTestPage(path, '# public B');
      const revisionA = await Revision.findById(revisionAId).lean();
      expect(revisionA.page?.toString()).toBe(pageAId);

      const asOwner = await request(app).get(`/api/pages/revisions/${revisionAId}`).set(authHeaders(accessToken));
      const asStranger = await request(app).get(`/api/pages/revisions/${revisionAId}`).set(authHeaders(otherAccessToken));

      // Both fail closed — page A is gone, so `revision.page` resolves to
      // nothing. Neither caller can read A's revision through B's grant.
      expect(asOwner.status).toBe(404);
      expect(asOwner.body.error.code).toBe('PAGE_NOT_FOUND');
      expect(asStranger.status).toBe(404);
      expect(asStranger.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-3/AC-5: grant survives a FAILED rename path-sync even when a different PUBLIC page later reuses the stale path', async () => {
      const Page = crowi.model('Page');
      const user = await crowi.model('User').findOne({ username: 'honoRevisionTester' });

      // Owner-only (grant 4) — only its creator (`accessToken`) is granted.
      const oldPath = `${PATH_PREFIX}sync-fail-reuse-old`;
      const { pageId, revisionId } = await createTestPage(oldPath, '# private body', 4);
      const page = await Page.findById(pageId);

      // This is the discriminating setup a plain rename (path sync
      // succeeds) can't provide: with a successful sync, a
      // `path`-reverse-lookup implementation would *also* resolve the
      // correct current page, masking the bug this feature fixes.
      await renameWithFailedPathSync(page, `${PATH_PREFIX}sync-fail-reuse-new`, user);

      // A different, unrelated PUBLIC page is created later by a different
      // user at the now-free stale `oldPath`. A `path`-reverse-lookup
      // implementation would resolve the stale `revision.path` to THIS
      // page and grant access via its PUBLIC grant — precisely the
      // grant-leak this feature closes.
      await request(app).post('/api/pages').set(authHeaders(otherAccessToken)).send({ path: oldPath, body: '# unrelated public body', grant: 1 }).expect(200);

      // Stranger: granted on the NEW public page occupying the reused
      // path, but never granted on the ORIGINAL (still owner-only) page —
      // must be denied.
      const asStranger = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(otherAccessToken));
      expect(asStranger.status).toBe(404);
      expect(asStranger.body.error.code).toBe('PAGE_NOT_FOUND');

      // Owner: still granted on the original page (now living at the new
      // path) despite the failed path-sync — AC-5, history is never lost
      // even though the wire `path` field on this revision still reads
      // stale.
      const asOwner = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(accessToken));
      expect(asOwner.status).toBe(200);
      expect(asOwner.body.revision._id).toBe(revisionId);
      expect(asOwner.body.revision.body).toBe('# private body');
    });

    // feature-plugin-renderer-mermaid spec §6 — same actor-wiring proof as
    // `page.test.ts`'s "Hono getPage — actor wiring" describe, for this
    // handler's own `computeRevisionRenderArtifactsAsync` call site
    // (`revision.ts:237-244`).
    it('passes actor: { kind: "user", userId } — the authenticated caller — to computeRevisionRenderArtifactsAsync', async () => {
      const { revisionId } = await createTestPage(`${PATH_PREFIX}actor-wiring`, '# body');

      const pageResponseModule = await import('src/util/page-response');
      const spy = jest.spyOn(pageResponseModule, 'computeRevisionRenderArtifactsAsync');
      try {
        const res = await request(app).get(`/api/pages/revisions/${revisionId}`).set(authHeaders(accessToken));

        expect(res.status).toBe(200);
        expect(spy).toHaveBeenCalled();
        // computeRevisionRenderArtifactsAsync(crowi, storedMeta, storedAst, body, actor, storedRendererVersion?, pageId?)
        const actorArg = spy.mock.calls[0]?.[4];
        expect(actorArg).toEqual({ kind: 'user', userId: accessTokenUserId });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('serves a revision of a trashed page and hides one whose page is mid-move, mid-transition or private with no creator', () => {
    const Page = () => crowi.model('Page');

    it('P-6 のrevision.page所有者認可、404と既存400', async () => {
      const trashed = await createTestPage(`${PATH_PREFIX}owner-trashed`);
      await Page().collection.updateOne({ _id: new Types.ObjectId(trashed.pageId) }, { $set: { status: 'deleted' } });
      expect((await request(app).get(`/api/pages/revisions/${trashed.revisionId}`).set(authHeaders(accessToken))).status).toBe(200);

      const hidden: [string, Record<string, unknown>][] = [
        ['renaming', { $set: { status: 'renaming' } }],
        ['marked', { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'move', fence: 'f', sourceDigestInputs: {} } } }],
        ['creatorless', { $set: { grant: 2, grantedUsers: [new Types.ObjectId(accessTokenUserId)] }, $unset: { creator: '' } }],
      ];
      for (const [slug, update] of hidden) {
        const page = await createTestPage(`${PATH_PREFIX}owner-${slug}`);
        await Page().collection.updateOne({ _id: new Types.ObjectId(page.pageId) }, update);
        const res = await request(app).get(`/api/pages/revisions/${page.revisionId}`).set(authHeaders(accessToken));
        expect({ slug, status: res.status, code: res.body.error?.code }).toEqual({ slug, status: 404, code: 'PAGE_NOT_FOUND' });
        const listed = await request(app).get(`/api/pages/${page.pageId}/revisions`).set(authHeaders(accessToken));
        expect({ slug, listed: listed.status }).toEqual({ slug, listed: 404 });
      }
    });
  });

  describe('GET /api/pages/revisions?ids=...', () => {
    it('returns 401 when no Authorization header is provided', async () => {
      const res = await request(app).get('/api/pages/revisions').query({ ids: '000000000000000000000000' }).set('Content-Type', 'application/json');

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 400 INVALID_REQUEST when an id is malformed', async () => {
      const res = await request(app).get('/api/pages/revisions').query({ ids: 'not-an-objectid' }).set(authHeaders(accessToken));

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 400 INVALID_REQUEST when more than 10 ids are given', async () => {
      const ids = Array.from({ length: 11 }, () => new Types.ObjectId().toString()).join(',');
      const res = await request(app).get('/api/pages/revisions').query({ ids }).set(authHeaders(accessToken));

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('returns 200 with both revisions when 2 ids of the same path are given', async () => {
      const { pageId, revisionId: r1 } = await createTestPage(`${PATH_PREFIX}pair`, '# v1');
      const r2 = await updateTestPage(pageId, '# v2');

      const res = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revisions).toHaveLength(2);
      const bodies = res.body.revisions.map((r: { body: string }) => r.body).sort();
      expect(bodies).toEqual(['# v1', '# v2']);
    });

    it('returns 404 PAGE_NOT_FOUND when revisions belong to different Pages', async () => {
      const { revisionId: r1 } = await createTestPage(`${PATH_PREFIX}mix-a`, '# a');
      const { revisionId: r2 } = await createTestPage(`${PATH_PREFIX}mix-b`, '# b');

      const res = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(accessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('returns 404 PAGE_NOT_FOUND when caller has no grant on the shared path', async () => {
      const { pageId, revisionId: r1 } = await createTestPage(`${PATH_PREFIX}pair-private`, '# v1', 4);
      const r2 = await updateTestPage(pageId, '# v2');

      const res = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(otherAccessToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('AC-3: resolves the shared CURRENT (renamed) page via revision.page across both ids', async () => {
      const Page = crowi.model('Page');
      const user = await crowi.model('User').findOne({ username: 'honoRevisionTester' });

      const { pageId, revisionId: r1 } = await createTestPage(`${PATH_PREFIX}pair-rename-old`, '# v1');
      const r2 = await updateTestPage(pageId, '# v2');
      const page = await Page.findById(pageId);
      await Page.rename(page, `${PATH_PREFIX}pair-rename-new`, user, {});

      const res = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(accessToken));

      expect(res.status).toBe(200);
      expect(res.body.revisions).toHaveLength(2);
    });

    it('AC-3/AC-5 (shared): grant survives a FAILED rename path-sync even when a different PUBLIC page later reuses the stale path', async () => {
      const Page = crowi.model('Page');
      const user = await crowi.model('User').findOne({ username: 'honoRevisionTester' });

      // Owner-only (grant 4) — only its creator (`accessToken`) is granted.
      const oldPath = `${PATH_PREFIX}pair-sync-fail-reuse-old`;
      const { pageId, revisionId: r1 } = await createTestPage(oldPath, '# v1', 4);
      const r2 = await updateTestPage(pageId, '# v2');
      const page = await Page.findById(pageId);

      // See the singular-`:id` sibling test above for why a plain
      // (sync-succeeds) rename can't discriminate a page-id-based
      // implementation from a `path`-reverse-lookup one.
      await renameWithFailedPathSync(page, `${PATH_PREFIX}pair-sync-fail-reuse-new`, user);

      // A different, unrelated PUBLIC page is created later by a different
      // user at the now-free stale `oldPath`.
      await request(app).post('/api/pages').set(authHeaders(otherAccessToken)).send({ path: oldPath, body: '# unrelated public body', grant: 1 }).expect(200);

      // Stranger: granted on the NEW public page occupying the reused
      // path, but never granted on the ORIGINAL (still owner-only) page —
      // must be denied for the whole shared-ids request.
      const asStranger = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(otherAccessToken));
      expect(asStranger.status).toBe(404);
      expect(asStranger.body.error.code).toBe('PAGE_NOT_FOUND');

      // Owner: still granted on the original page (now living at the new
      // path) despite the failed path-sync — AC-5, both revisions remain
      // visible via their immutable `page` id.
      const asOwner = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${r1},${r2}` })
        .set(authHeaders(accessToken));
      expect(asOwner.status).toBe(200);
      expect(asOwner.body.revisions).toHaveLength(2);
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    it('AC-SC-8: list meta / batch / single detail surface each Revision kind, normalizing a missing stored value to markdown, and the single-detail route never renders an artifact body', async () => {
      const Revision = crowi.model('Revision');
      const Page = crowi.model('Page');
      const { pageId, revisionId: v1 } = await createTestPage(`${PATH_PREFIX}kind-authority`, '# v1');
      const page = await Page.findById(pageId);
      const legacyRevision = await Revision.create({
        path: page.path,
        page: page._id,
        body: 'legacy body, no contentType field at all',
        author: accessTokenUserId,
      });
      const artifactRevision = await Revision.create({
        path: page.path,
        page: page._id,
        body: '<html>artifact</html>',
        author: accessTokenUserId,
        contentType: 'artifact',
      });

      const listRes = await request(app).get(`/api/pages/${pageId}/revisions`).set(authHeaders(accessToken));
      expect(listRes.status).toBe(200);
      const byId = new Map(listRes.body.revisions.map((r: { _id: string; contentType: string }) => [r._id, r.contentType]));
      expect(byId.get(v1)).toBe('markdown');
      expect(byId.get(legacyRevision._id.toString())).toBe('markdown');
      expect(byId.get(artifactRevision._id.toString())).toBe('artifact');

      const batchRes = await request(app)
        .get('/api/pages/revisions')
        .query({ ids: `${v1},${legacyRevision._id},${artifactRevision._id}` })
        .set(authHeaders(accessToken));
      expect(batchRes.status).toBe(200);
      const batchById = new Map(batchRes.body.revisions.map((r: { _id: string; contentType: string }) => [r._id, r.contentType]));
      expect(batchById.get(v1)).toBe('markdown');
      expect(batchById.get(legacyRevision._id.toString())).toBe('markdown');
      expect(batchById.get(artifactRevision._id.toString())).toBe('artifact');

      const renderer = crowi.getRenderer();
      const spy = jest.spyOn(renderer, 'runRender');
      let singleRes;
      try {
        singleRes = await request(app).get(`/api/pages/revisions/${artifactRevision._id}`).set(authHeaders(accessToken));
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(singleRes.status).toBe(200);
      expect(singleRes.body.revision.contentType).toBe('artifact');
      expect(singleRes.body.revision.meta).toBeUndefined();
      expect(singleRes.body.revision.renderedAst).toBeUndefined();

      const singleMarkdownRes = await request(app).get(`/api/pages/revisions/${v1}`).set(authHeaders(accessToken));
      expect(singleMarkdownRes.status).toBe(200);
      expect(singleMarkdownRes.body.revision.contentType).toBe('markdown');
    });
  });
});

describe('Routes /api/pages/.../revisions — reachable reads (RFC-0026 mutation leaf)', () => {
  const PATH_PREFIX = '/hono-revision-reachable/';
  let ownerToken: string;
  let owner: { _id: Types.ObjectId };

  beforeAll(async () => {
    const created = await createTestUser({ name: 'Reachable Owner', username: 'reachableOwner', email: 'reachable-owner@example.com' });
    owner = created.user;
    ownerToken = created.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const { setRequestAuthorityForTests } = await import('src/service/page-authorization-evaluator');
    setRequestAuthorityForTests(crowi, null);
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const stageOf = (pageId: Types.ObjectId) => ({ id: new Types.ObjectId(), pageId, accessVectorDigest: 'd' });

  describe('R-A1/C のdetail/byIds/list、valid missing/foreign/mixed/orphan404とmalformed400、paginationから除外。両authorityで認可allow後に権限低下とpointer移動を挟み、新pointerにだけ一致するstaged Revisionを404、旧snapshotのcanonicalのみ許可、同じevidence参照と認可後Page再読ゼロ', () => {
    it('answers missing, foreign, mixed and orphan ids with 404, keeps orphans out of the list and its pages, and serves only what the authorized snapshot made canonical', async () => {
      const revisions = crowi.model('Revision').collection;
      const pages = crowi.model('Page').collection;
      const pageAuthorizationRead = await import('src/service/page-authorization-read');
      const evaluator = await import('src/service/page-authorization-evaluator');
      const { binding, pageUnder, publishPolicy } = await import('src/test/authorization-fixtures');

      for (const authority of ['legacy', 'model'] as const) {
        // A Page with two committed Revisions and one orphan staged candidate, under either authority.
        const pageId = new Types.ObjectId();
        const [r1, r2, orphan] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
        const path = `${PATH_PREFIX}${authority}`;
        const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
        await revisions.insertMany([
          { _id: r1, page: pageId, path, body: 'one', author: owner._id, createdAt: at(1) },
          { _id: r2, page: pageId, path, body: 'two', author: owner._id, createdAt: at(2) },
          { _id: orphan, page: pageId, path, body: 'orphan', author: owner._id, createdAt: at(3), authorizationStage: stageOf(pageId) },
        ]);
        // Created while creation is still open (model authority keeps creation closed until the hierarchy leaf).
        const other = await createTestPage(`${PATH_PREFIX}${authority}-other`);
        if (authority === 'model') {
          const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
          await pageUnder(head, { _id: pageId, path, creator: owner._id, revision: r2, currentRevision: r2 });
          evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        } else {
          await pages.insertOne({
            _id: pageId,
            path,
            status: 'published',
            grant: 1,
            redirectTo: null,
            creator: owner._id,
            grantedUsers: [owner._id],
            revision: r2,
            currentRevision: r2,
          });
        }
        const get = (url: string) => request(app).get(url).set(authHeaders(ownerToken));

        expect((await get(`/api/pages/revisions/${r2}`)).status).toBe(200);
        for (const [label, url] of [
          ['missing', `/api/pages/revisions/${new Types.ObjectId()}`],
          ['orphan', `/api/pages/revisions/${orphan}`],
          ['batch missing', `/api/pages/revisions?ids=${r1},${new Types.ObjectId()}`],
          ['batch mixed', `/api/pages/revisions?ids=${r1},${other.revisionId}`],
          ['batch orphan', `/api/pages/revisions?ids=${r1},${orphan}`],
        ] as const) {
          expect({ authority, label, status: (await get(url)).status }).toEqual({ authority, label, status: 404 });
        }
        expect((await get('/api/pages/revisions/not-an-id')).status).toBe(400);
        expect((await get(`/api/pages/revisions?ids=${r1},nope`)).status).toBe(400);
        const list = await get(`/api/pages/${pageId}/revisions?limit=1`);
        expect(list.status).toBe(200);
        expect(list.body.revisions.map((row: { _id: string }) => row._id)).toEqual([String(r2)]);
        const second = await get(`/api/pages/${pageId}/revisions?limit=1&offset=1`);
        expect(second.body.revisions.map((row: { _id: string }) => row._id)).toEqual([String(r1)]);
        expect(second.body.pager.next).toBeNull();

        // Between the authorization and the read, the pointer moves to a staged R3 and the actor loses access: the read
        // stays on the authorized snapshot, R3 is not served, R2 still is, and nothing reads the Page again.
        const r3 = new Types.ObjectId();
        await revisions.insertOne({ _id: r3, page: pageId, path, body: 'three', author: owner._id, createdAt: at(4), authorizationStage: stageOf(pageId) });
        const real = pageAuthorizationRead.authorizeRevisionPage;
        let pageReadsAfter = 0;
        let afterAuthorize = false;
        const realLoad = evaluator.loadRawPageVersionEvidence;
        jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
          if (afterAuthorize) pageReadsAfter += 1;
          return realLoad(c, id);
        });
        const queries = captureQueries();
        jest.spyOn(pageAuthorizationRead, 'authorizeRevisionPage').mockImplementation(async (...args) => {
          const result = await real(...args);
          await pages.updateOne({ _id: pageId }, { $set: { revision: r3, currentRevision: r3, grant: 4, grantedUsers: [], creator: new Types.ObjectId() } });
          afterAuthorize = true;
          return result;
        });
        expect((await get(`/api/pages/revisions/${r3}`)).status).toBe(404);
        afterAuthorize = false;
        await pages.updateOne({ _id: pageId }, { $set: { revision: r2, currentRevision: r2, grant: 1, grantedUsers: [owner._id] } });
        const allowed = await get(`/api/pages/revisions/${r2}`);
        expect(allowed.status).toBe(200);
        expect(allowed.body.revision.body).toBe('two');
        expect(pageReadsAfter).toBe(0);
        // The body read carries the authorized Page and its two canonical pointers (r2 at that time), not the moved ones.
        const bodyRead = queries.records.filter((record) => record.model === 'Revision' && record.op === 'findOne').at(-1);
        const bodyFilter = JSON.stringify(bodyRead?.filter);
        expect(bodyFilter).toContain(String(pageId));
        expect(bodyFilter).toContain(String(r2));
        expect(bodyFilter).not.toContain(String(r3));
        queries.restore();
        jest.restoreAllMocks();
        evaluator.setRequestAuthorityForTests(crowi, null);
        await pages.deleteOne({ _id: pageId });
        await revisions.deleteMany({ page: pageId });
      }
    });
  });

  const createTestPage = async (path: string) => {
    const res = await request(app).post('/api/pages').set(authHeaders(ownerToken)).send({ path, body: '# other' });
    expect(res.status).toBe(200);
    return { pageId: res.body.page._id as string, revisionId: res.body.page.revision._id as string };
  };
});

describe('Routes /api/pages/:page_id/revisions — list contract (Hono)', () => {
  const PATH_PREFIX = '/hono-revision-list-contract/';
  let ownerToken: string;
  let owner: { _id: Types.ObjectId };

  beforeAll(async () => {
    const created = await createTestUser({ name: 'List Owner', username: 'revisionListOwner', email: 'revision-list-owner@example.com' });
    owner = created.user;
    ownerToken = created.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
  const get = (url: string, token = ownerToken) => request(app).get(url).set(authHeaders(token));

  /** A readable page (legacy authority, public) whose revisions are inserted through the driver so absent fields stay absent. */
  const seedPage = async (name: string, rows: Array<Record<string, unknown>>) => {
    const pageId = new Types.ObjectId();
    const path = `${PATH_PREFIX}${name}`;
    const ids = rows.map(() => new Types.ObjectId());
    if (rows.length > 0) {
      await crowi
        .model('Revision')
        .collection.insertMany(rows.map((row, index) => ({ _id: ids[index], page: pageId, path, body: 'secret body', createdAt: at(index + 1), ...row })));
    }
    await crowi.model('Page').collection.insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: owner._id,
      grantedUsers: [owner._id],
      ...(ids.length > 0 ? { revision: ids[ids.length - 1], currentRevision: ids[ids.length - 1] } : {}),
    });
    return { pageId: pageId.toString(), ids: ids.map(String), path };
  };

  it('keeps revision list query validation and failure envelopes', async () => {
    const { pageId } = await seedPage('envelopes', [{ author: owner._id }]);
    const upper = await get(`/api/pages/${'A'.repeat(24)}/revisions`);
    expect(upper.status).toBe(400);
    expect(upper.body.error).toMatchObject({ code: 'INVALID_REQUEST', message: 'Invalid page_id' });

    for (const query of ['limit=201', 'limit=0', 'offset=-1', 'limit=x']) {
      const res = await get(`/api/pages/${pageId}/revisions?${query}`);
      expect({ query, status: res.status, code: res.body.error.code }).toEqual({ query, status: 400, code: 'VALIDATION_ERROR' });
    }

    const authorization = await import('src/service/page-authorization-read');
    const failWith = (error: Error) => jest.spyOn(authorization, 'authorizeRevisionPage').mockRejectedValueOnce(error);
    const expectEnvelope = async (error: Error, status: number, code: string, message: string) => {
      failWith(error);
      const res = await get(`/api/pages/${pageId}/revisions`);
      expect({ status: res.status, code: res.body.error.code, message: res.body.error.message }).toEqual({ status, code, message });
    };
    await expectEnvelope(new Error('Page not found'), 404, 'PAGE_NOT_FOUND', 'Page not found');
    await expectEnvelope(new Error('Page is not granted for the user'), 404, 'PAGE_NOT_FOUND', 'Page not found');
    await expectEnvelope(new Error('boom'), 400, 'INVALID_REQUEST', 'boom');
    await expectEnvelope(new Error(''), 400, 'INVALID_REQUEST', 'Failed to list revisions');
  });

  it("maps a failure while serializing the list response to the list's 400", async () => {
    const { pageId } = await seedPage('serialize', [{ author: owner._id }]);
    const real = JSON.stringify;
    jest.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && 'revisions' in value) throw new Error('serialize failed');
      return (real as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);
    const res = await get(`/api/pages/${pageId}/revisions`);
    jest.restoreAllMocks();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'INVALID_REQUEST', message: 'serialize failed' });
  });

  it('checks pages:read before validating the revision list request', async () => {
    const { pageId } = await seedPage('scope', [{ author: owner._id }]);
    const user = await crowi.model('User').findById(owner._id);
    const jwt = createJwtUtil(crowi);
    const narrow = jwt.signOauthAccessToken({ apiCredentialVersion: 1, user: user!, scopes: ['attachments:read'], clientId: 'crowi-cli' });
    const denied = await get(`/api/pages/${pageId}/revisions?limit=999`, narrow);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('INSUFFICIENT_SCOPE');
    expect(denied.headers['www-authenticate']).toBe('Bearer error="insufficient_scope", scope="pages:read"');

    const reader = jwt.signOauthAccessToken({ apiCredentialVersion: 1, user: user!, scopes: ['pages:read'], clientId: 'crowi-cli' });
    expect((await get(`/api/pages/${pageId}/revisions`, reader)).status).toBe(200);
  });

  it('resolves an allowed credential once on shared wildcard routes', async () => {
    const { pageId } = await seedPage('credential-count', [{ author: owner._id }]);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const pat = await PersonalAccessToken.create({ tokenHash, userId: owner._id, name: `list-count-${Date.now()}`, scopes: ['pages:read'] });
    try {
      const lookup = jest.spyOn(PersonalAccessToken, 'findActiveByHash');
      const native = captureNativeCalls(['updateOne']);
      const counts = async (url: string) => {
        lookup.mockClear();
        native.calls.length = 0;
        const res = await get(url, token);
        const updates = native.calls.filter((call) => call.collection === 'personalaccesstokens' && JSON.stringify(call.args[0]).includes(String(pat._id)));
        return { status: res.status, lookups: lookup.mock.calls.length, updates: updates.length };
      };
      try {
        expect(await counts(`/api/pages/${pageId}/revisions`)).toEqual({ status: 200, lookups: 1, updates: 1 });
        expect(await counts('/api/pages/list?path=/')).toMatchObject({ status: 200, lookups: 1, updates: 1 });
        expect(await counts(`/api/pages?page_id=${pageId}`)).toMatchObject({ status: 200, lookups: 2, updates: 2 });
      } finally {
        native.restore();
      }
    } finally {
      await PersonalAccessToken.deleteOne({ _id: pat._id });
    }
  });

  it('keeps missing users, empty contributors and legacy fields distinct', async () => {
    const missingUser = new Types.ObjectId();
    const { pageId, ids } = await seedPage('legacy-fields', [
      { author: owner._id },
      { author: missingUser, contributors: [missingUser], editVia: null, contentType: null },
      { author: owner._id, editVia: 'unknown-channel', contentType: 'unknown-kind' },
      { author: owner._id, savedBy: missingUser, contributors: [owner._id, missingUser], editVia: 'web', contentType: 'artifact' },
    ]);
    const res = await get(`/api/pages/${pageId}/revisions`);
    expect(res.status).toBe(200);
    const byId = new Map<string, Record<string, unknown>>(res.body.revisions.map((row: { _id: string }) => [row._id, row]));
    const [plain, orphan, odd, full] = ids.map((id) => byId.get(id)!);
    expect('editVia' in plain).toBe(false);
    expect(plain.contentType).toBe('markdown');
    expect(plain.author).toMatchObject({ username: 'revisionListOwner' });
    expect('savedBy' in plain).toBe(false);
    expect('contributors' in plain).toBe(false);
    expect(orphan).toMatchObject({ author: null, contributors: [], editVia: null, contentType: 'markdown' });
    expect(odd).toMatchObject({ editVia: 'unknown-channel', contentType: 'unknown-kind' });
    expect('savedBy' in full).toBe(false);
    expect((full.contributors as Array<{ id: string }>).map((user) => user.id)).toEqual([String(owner._id)]);
    expect(full).toMatchObject({ editVia: 'web', contentType: 'artifact' });
    for (const row of res.body.revisions) {
      expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
      expect(row.body).toBeUndefined();
      expect(row.authorizationStage).toBeUndefined();
    }
  });

  it('lists from the authorized evidence even when the Page moves on after the decision', async () => {
    const authorization = await import('src/service/page-authorization-read');
    const evaluator = await import('src/service/page-authorization-evaluator');
    const { pageId, ids } = await seedPage('evidence', [{ author: owner._id }, { author: owner._id }]);
    const [, r2] = ids;
    const revisions = crowi.model('Revision').collection;
    const pages = crowi.model('Page').collection;
    const stage = { id: new Types.ObjectId(), pageId: new Types.ObjectId(pageId), accessVectorDigest: 'd' };
    const r3 = new Types.ObjectId();
    await revisions.insertOne({
      _id: r3,
      page: new Types.ObjectId(pageId),
      path: `${PATH_PREFIX}evidence`,
      body: 'three',
      author: owner._id,
      createdAt: at(9),
      authorizationStage: stage,
    });
    const real = authorization.authorizeRevisionPage;
    let afterDecision = false;
    let pageReadsAfter = 0;
    const realLoad = evaluator.loadRawPageVersionEvidence;
    jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
      if (afterDecision) pageReadsAfter += 1;
      return realLoad(c, id);
    });
    jest.spyOn(authorization, 'authorizeRevisionPage').mockImplementation(async (...args) => {
      const result = await real(...args);
      // The Page now points at the staged r3 and is no longer readable; the request in flight keeps its evidence.
      await pages.updateOne(
        { _id: new Types.ObjectId(pageId) },
        { $set: { revision: r3, currentRevision: r3, grant: 4, grantedUsers: [], creator: new Types.ObjectId() } },
      );
      afterDecision = true;
      return result;
    });
    const inFlight = await get(`/api/pages/${pageId}/revisions`);
    expect(inFlight.status).toBe(200);
    const listed = inFlight.body.revisions.map((row: { _id: string }) => row._id);
    expect(listed).toContain(r2);
    expect(listed).not.toContain(String(r3));
    expect(pageReadsAfter).toBe(0);
    jest.restoreAllMocks();
    expect((await get(`/api/pages/${pageId}/revisions`)).status).toBe(404);
  });

  it('answers an empty name for a related user without one, and no email for one suspended by an old version', async () => {
    const users = crowi.model('User').collection;
    const noName = new Types.ObjectId();
    const nullName = new Types.ObjectId();
    await users.insertMany([
      { _id: noName, username: 'list-no-name', email: 'list-no-name@example.com', status: 1, createdAt: at(0) },
      { _id: nullName, username: 'list-null-name', name: null, email: '-', status: 3, createdAt: at(0) },
    ]);
    try {
      const { pageId, ids } = await seedPage('name-keys', [{ author: noName }, { author: nullName }]);
      const res = await get(`/api/pages/${pageId}/revisions`);
      expect(res.status).toBe(200);
      const byId = new Map<string, { author: Record<string, unknown> | null }>(res.body.revisions.map((row: { _id: string }) => [row._id, row]));
      const first = byId.get(ids[0])!.author;
      expect(first).not.toBeNull();
      expect(first).toMatchObject({ _id: String(noName), username: 'list-no-name', name: '', email: 'list-no-name@example.com' });
      expect(byId.get(ids[1])!.author).toMatchObject({ username: 'list-null-name', name: '', email: '' });
    } finally {
      await users.deleteMany({ _id: { $in: [noName, nullName] } });
    }
  });

  it('uses a malformed lookahead row only to decide whether another page exists', async () => {
    const pageId = new Types.ObjectId();
    const path = `${PATH_PREFIX}lookahead`;
    const revisions = crowi.model('Revision').collection;
    const good = new Types.ObjectId();
    await revisions.insertOne({ _id: good, page: pageId, path, body: 'x', author: owner._id, createdAt: at(2) });
    // The driver replaces a `null` _id unless the server assigns ids.
    await revisions.insertOne({ _id: null, page: pageId, path, body: 'y', author: owner._id, createdAt: at(1) } as never, { forceServerObjectId: true });
    const stored = await revisions.findOne({ page: pageId, path, createdAt: at(1) });
    expect(stored?._id).toBeNull();
    await crowi.model('Page').collection.insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: owner._id,
      grantedUsers: [owner._id],
      revision: good,
      currentRevision: good,
    });

    const first = await get(`/api/pages/${pageId}/revisions?limit=1&offset=0`);
    expect(first.status).toBe(200);
    expect(first.body.revisions.map((row: { _id: string }) => row._id)).toEqual([String(good)]);
    expect(first.body.pager.next).toBe(1);
    const second = await get(`/api/pages/${pageId}/revisions?limit=1&offset=1`);
    expect(second.status).toBe(400);
    expect(second.body.error.code).toBe('INVALID_REQUEST');
    await revisions.deleteOne({ page: pageId, _id: null } as never);
  });
});

describe('Routes /api/pages/revisions — detail and by-ids contract (Hono)', () => {
  const PATH_PREFIX = '/hono-revision-detail-contract/';
  let ownerToken: string;
  let owner: { _id: Types.ObjectId };

  beforeAll(async () => {
    const created = await createTestUser({ name: 'Detail Owner', username: 'revisionDetailOwner', email: 'revision-detail-owner@example.com' });
    owner = created.user;
    ownerToken = created.accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupPathPrefix(PATH_PREFIX);
  });

  const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));
  const get = (url: string, token = ownerToken) => request(app).get(url).set(authHeaders(token));

  /** A readable public page whose revisions are inserted through the driver so absent fields stay absent. */
  const seedPage = async (name: string, rows: Array<Record<string, unknown>>) => {
    const pageId = new Types.ObjectId();
    const path = `${PATH_PREFIX}${name}`;
    const ids = rows.map(() => new Types.ObjectId());
    await crowi
      .model('Revision')
      .collection.insertMany(rows.map((row, index) => ({ _id: ids[index], page: pageId, path, body: `body ${index}`, createdAt: at(index + 1), ...row })));
    await crowi.model('Page').collection.insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: owner._id,
      grantedUsers: [owner._id],
      revision: ids[ids.length - 1],
      currentRevision: ids[ids.length - 1],
    });
    return { pageId, ids };
  };

  it('keeps detail and by-ids scope and validation semantics', async () => {
    const { ids } = await seedPage('scope', [{ author: owner._id }, { author: owner._id }]);
    const user = await crowi.model('User').findById(owner._id);
    const jwt = createJwtUtil(crowi);
    const narrow = jwt.signOauthAccessToken({ apiCredentialVersion: 1, user: user!, scopes: ['attachments:read'], clientId: 'crowi-cli' });
    for (const url of [`/api/pages/revisions/${ids[0]}`, `/api/pages/revisions?ids=nope`, `/api/pages/revisions?ids=${Array(11).fill(ids[0]).join(',')}`]) {
      const denied = await get(url, narrow);
      expect({ url, status: denied.status }).toEqual({ url, status: 403 });
      expect(denied.body.error.code).toBe('INSUFFICIENT_SCOPE');
    }

    const same = String(ids[0]);
    const trimmed = await get(`/api/pages/revisions?ids=${encodeURIComponent(` ${same} ,, ${ids[1]} `)}`);
    expect(trimmed.status).toBe(200);
    expect(trimmed.body.revisions.map((row: { _id: string }) => row._id)).toEqual([String(ids[1]), same]);
    expect((await get(`/api/pages/revisions?ids=${same.toUpperCase()}`)).body.error.message).toBe('ids contains an invalid revision id');
    expect((await get(`/api/pages/revisions/${same.toUpperCase()}`)).body.error.message).toBe('Invalid revision id');
    expect((await get('/api/pages/revisions?ids=%20,%20')).body.error.message).toBe('ids is required');
    // The limit counts entries before deduplication: ten copies of one id pass, eleven do not.
    expect((await get(`/api/pages/revisions?ids=${Array(10).fill(same).join(',')}`)).status).toBe(200);
    const eleven = await get(`/api/pages/revisions?ids=${Array(11).fill(same).join(',')}`);
    expect(eleven.status).toBe(400);
    expect(eleven.body.error.message).toBe('ids must contain at most 10 entries');
    expect((await get('/api/pages/revisions')).status).toBe(400);
  });

  it('deduplicates by id and keeps newest-first ordering with ties', async () => {
    const { ids } = await seedPage('ties', [{ createdAt: at(5) }, { createdAt: at(5) }, { createdAt: at(1) }]);
    const res = await get(`/api/pages/revisions?ids=${[ids[2], ids[0], ids[1], ids[0]].join(',')}`);
    expect(res.status).toBe(200);
    const tied = [String(ids[0]), String(ids[1])].sort().reverse();
    expect(res.body.revisions.map((row: { _id: string }) => row._id)).toEqual([...tied, String(ids[2])]);
  });

  it('orders the list and the batch by record number, not by date, across pages', async () => {
    const { pageId, ids } = await seedPage('record-order', [
      { author: owner._id, historySequence: 1, createdAt: at(9) },
      { author: owner._id, historySequence: 2, createdAt: at(9) },
      { author: owner._id, historySequence: 3, createdAt: at(1) },
    ]);
    const [one, two, three] = ids.map(String);
    const first = await get(`/api/pages/${pageId}/revisions?limit=2`);
    const second = await get(`/api/pages/${pageId}/revisions?limit=2&offset=2`);
    expect([...first.body.revisions, ...second.body.revisions].map((row: { _id: string }) => row._id)).toEqual([three, two, one]);
    expect(first.body.pager).toEqual({ prev: null, next: 2, offset: 0 });
    expect(second.body.pager).toEqual({ prev: 0, next: null, offset: 2 });
    const batch = await get(`/api/pages/revisions?ids=${[one, three, two, one].join(',')}`);
    expect(batch.body.revisions.map((row: { _id: string }) => row._id)).toEqual([three, two, one]);
  });

  it('sends dateKnown only for a stored false, on the list, batch and single reads', async () => {
    const { pageId, ids } = await seedPage('date-known', [
      { author: owner._id },
      { author: owner._id, dateKnown: true },
      { author: owner._id, dateKnown: false },
    ]);
    const [absent, explicit, unknown] = ids.map(String);
    const list = (await get(`/api/pages/${pageId}/revisions`)).body.revisions;
    const batch = (await get(`/api/pages/revisions?ids=${ids.join(',')}`)).body.revisions;
    const singles = await Promise.all(ids.map(async (id) => (await get(`/api/pages/revisions/${id}`)).body.revision));
    // Unnumbered rows only: the list stays newest date first.
    expect(list.map((row: { _id: string }) => row._id)).toEqual([unknown, explicit, absent]);
    for (const rows of [list, batch, singles]) {
      const byId = new Map<string, Record<string, unknown>>(rows.map((row: { _id: string }) => [row._id, row]));
      expect(byId.get(unknown)).toMatchObject({ dateKnown: false, createdAt: at(3).toISOString() });
      for (const id of [absent, explicit]) expect(byId.get(id)).not.toHaveProperty('dateKnown');
    }
  });

  it('keeps a hidden revision hidden even when its date is unknown', async () => {
    const { ids, pageId } = await seedPage('hidden-unknown', [{ author: owner._id, dateKnown: false }]);
    const someoneElse = new Types.ObjectId();
    await crowi.model('Page').collection.updateOne({ _id: pageId }, { $set: { grant: 4, creator: someoneElse, grantedUsers: [someoneElse] } });
    const res = await get(`/api/pages/revisions/${ids[0]}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('dateKnown');
  });

  it('answers missing or mixed ids atomically', async () => {
    const a = await seedPage('mixed-a', [{ author: owner._id }]);
    const b = await seedPage('mixed-b', [{ author: owner._id }]);
    const expected = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };
    for (const ids of [
      [a.ids[0], b.ids[0]],
      [a.ids[0], new Types.ObjectId()],
    ]) {
      const res = await get(`/api/pages/revisions?ids=${ids.join(',')}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual(expected);
    }
    expect((await get(`/api/pages/revisions?ids=${a.ids[0]}`)).status).toBe(200);
  });

  it('keeps full response shape for legacy and deleted authors', async () => {
    const User = crowi.model('User');
    const deleted = await User.collection.insertOne({
      username: 'revdel',
      name: 'Gone',
      email: 'gone@example.com',
      status: 4,
      createdAt: at(0),
    } as never);
    const missing = new Types.ObjectId();
    const { ids } = await seedPage('shapes', [
      { author: owner._id, editVia: 'web', contentType: 'markdown', format: 'markdown' },
      { author: deleted.insertedId },
      { author: missing, editVia: null },
      { contentType: null, format: undefined },
    ]);
    try {
      const batch = await get(`/api/pages/revisions?ids=${ids.join(',')}`);
      expect(batch.status).toBe(200);
      const byId = new Map<string, Record<string, unknown>>(batch.body.revisions.map((row: { _id: string }) => [row._id, row]));
      const [plain, gone, orphan, bare] = ids.map((id) => byId.get(String(id))!);
      expect(plain).toMatchObject({ editVia: 'web', contentType: 'markdown', format: 'markdown', author: { username: 'revisionDetailOwner' } });
      expect(gone.author).toMatchObject({ _id: String(deleted.insertedId), username: '', name: '', email: '', image: null, deleted: true });
      expect(orphan.author).toBeNull();
      expect(orphan.editVia).toBeNull();
      expect(bare).toMatchObject({ author: null, contentType: 'markdown', format: 'markdown' });
      expect('editVia' in bare).toBe(false);
      for (const row of batch.body.revisions) {
        expect(Object.keys(row).sort()).toEqual(
          ['_id', 'author', 'body', 'contentType', 'createdAt', 'format', 'path', ...('editVia' in row ? ['editVia'] : [])].sort(),
        );
      }
      // Every field the batch carries is carried identically by the single read, which only adds meta / AST.
      for (const id of ids) {
        const single = await get(`/api/pages/revisions/${id}`);
        expect(single.status).toBe(200);
        expect(single.body.revision).toMatchObject(byId.get(String(id))!);
      }
    } finally {
      await User.collection.deleteOne({ _id: deleted.insertedId });
    }
  });

  it('maps detail and batch failures including serialization to their existing 400', async () => {
    const { ids } = await seedPage('failures', [{ author: owner._id }]);
    const renderer = jest.spyOn(crowi, 'getRenderer').mockImplementation(() => {
      throw new Error('render exploded');
    });
    const rendered = await get(`/api/pages/revisions/${ids[0]}`);
    renderer.mockRestore();
    expect(rendered.status).toBe(400);
    expect(rendered.body.error).toMatchObject({ code: 'INVALID_REQUEST', message: 'render exploded' });

    const real = JSON.stringify;
    const failOn = (key: string) =>
      jest.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
        if (value && typeof value === 'object' && key in value) throw new Error('serialize failed');
        return (real as (...args: unknown[]) => string)(value, ...rest);
      }) as typeof JSON.stringify);
    const spy = failOn('revisions');
    const batch = await get(`/api/pages/revisions?ids=${ids[0]}`);
    spy.mockRestore();
    expect(batch.status).toBe(400);
    expect(batch.body.error).toMatchObject({ code: 'INVALID_REQUEST', message: 'serialize failed' });
    const spy2 = failOn('revision');
    const single = await get(`/api/pages/revisions/${ids[0]}`);
    spy2.mockRestore();
    expect(single.status).toBe(400);
    expect(single.body.error).toMatchObject({ code: 'INVALID_REQUEST', message: 'serialize failed' });

    const empty = jest.spyOn(crowi.model('Revision'), 'find').mockImplementation((() => {
      throw new Error('');
    }) as never);
    const fallback = await get(`/api/pages/revisions?ids=${ids[0]}`);
    empty.mockRestore();
    expect(fallback.status).toBe(400);
    // The driver failure is sanitized by the repository, never echoed.
    expect(fallback.body.error.message).not.toContain('mongo');
  });
});
