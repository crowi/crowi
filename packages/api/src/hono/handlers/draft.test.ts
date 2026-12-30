import mongoose, { Types } from 'mongoose';
import * as protectedPageWrite from 'src/service/page-access/protected-page-write';
import { getProtectedPageWriteBaseEvidence } from 'src/service/page-access/protected-page-write';
import * as deletionModule from 'src/service/page-history/deletion';
import { seedStoredArtifactPage } from 'src/test/artifact-fixtures';
import { withPointerGateHeld } from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

/**
 * RFC-0004 Phase 3 — drafts endpoints
 * (`POST` / `GET` / `DELETE` under `/api/pages/drafts`).
 *
 * Covers: create on a free path, create-conflict against a published
 * page (400) and against another user's draft (409 + owner), list
 * scoping to the caller, author-only cancel + path release, and the
 * by-path / by-id draft 404 for non-authors.
 */
describe('Routes /api/pages/drafts (Hono draft)', () => {
  const PATH_PREFIX = '/hono-draft-test/';
  let aliceToken: string;
  let aliceId: string;
  let bobToken: string;

  beforeAll(async () => {
    const [alice, bob] = await Promise.all([
      createTestUser({ name: 'Draft Alice', username: 'draftAlice', email: 'draft-alice@example.com' }),
      createTestUser({ name: 'Draft Bob', username: 'draftBob', email: 'draft-bob@example.com' }),
    ]);
    aliceToken = alice.accessToken;
    aliceId = alice.user._id.toString();
    bobToken = bob.accessToken;
  });

  afterEach(async () => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([Page.deleteMany(filter), Revision.deleteMany(filter)]);
  });

  /** Create a *published* page through the public POST /pages endpoint. */
  const createPublishedPage = async (token: string, suffix: string) => {
    const res = await request(app)
      .post('/api/pages')
      .set(authHeaders(token))
      .send({ path: `${PATH_PREFIX}${suffix}`, body: '# published' });
    expect(res.status).toBe(200);
    return res.body.page._id as string;
  };

  describe('POST /api/pages/drafts', () => {
    it('requires authentication', async () => {
      const res = await request(app)
        .post('/api/pages/drafts')
        .set('Content-Type', 'application/json')
        .send({ path: `${PATH_PREFIX}unauth` });

      expect(res.status).toBe(401);
    });

    it('creates a draft at a free path and returns the new pageId', async () => {
      const path = `${PATH_PREFIX}free-path`;
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      expect(res.status).toBe(201);
      expect(typeof res.body.pageId).toBe('string');

      const Page = crowi.model('Page');
      const page = await Page.findById(res.body.pageId);
      expect(page).not.toBeNull();
      expect(page?.status).toBe('draft');
      expect(page?.creator.toString()).toBe(aliceId);
      expect(page?.path).toBe(path);
    });

    it('creates the draft with the default GRANT_PUBLIC grant (RFC-0005)', async () => {
      // The draft's author-only visibility is enforced by `status:
      // 'draft'`, not by the grant — so the grant defaults to public
      // and the page is visible to others the instant publish-on-save
      // flips the status.
      const path = `${PATH_PREFIX}public-grant`;
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      expect(res.status).toBe(201);
      const Page = crowi.model('Page');
      const page = await Page.findById(res.body.pageId);
      expect(page?.grant).toBe(Page.GRANT_PUBLIC);
    });

    it('seeds the draft with initialBody when provided', async () => {
      const path = `${PATH_PREFIX}with-body`;
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path, initialBody: '# seeded content' });

      expect(res.status).toBe(201);
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const page = await Page.findById(res.body.pageId);
      const revision = await Revision.findById(page?.revision);
      expect(revision?.body).toBe('# seeded content');
    });

    // Phase 2a, AC-2 — draft create routes through `Page.pushRevision`
    // (`draft.ts:160-163`) same as a normal page create, so it gets the
    // same allocator promotion.
    it('becomes ready with historySequence 1, and its initial Revision is sequence 1 (AC-2)', async () => {
      const path = `${PATH_PREFIX}history-ready`;
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      expect(res.status).toBe(201);

      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const page = await Page.findById(res.body.pageId);
      expect(page?.historyTracking?.state).toBe('ready');
      expect(page?.historySequence).toBe(1);
      expect(page?.pendingHistoryEntry).toBeUndefined();

      const revision = await Revision.findById(page?.revision);
      expect(revision?.historySequence).toBe(1);
    });

    it('rejects an uncreatable path with 400 invalid_path', async () => {
      // `/admin/*` is on the forbidden list in Page.isCreatableName.
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path: '/admin/secret' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_path');
    });

    it('rejects a new path with a control character, and still returns the own draft that already has one', async () => {
      const path = `${PATH_PREFIX}line\nbreak`;
      const create = () => request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const refused = await create();
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe('invalid_path');

      const own = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}clean` });
      await crowi.model('Page').collection.updateOne({ path: `${PATH_PREFIX}clean` }, { $set: { path } });
      const resumed = await create();
      expect(resumed.status).toBe(201);
      expect(resumed.body.pageId).toBe(own.body.pageId);
    });

    it('returns 400 path_taken when a published page already occupies the path', async () => {
      const path = `${PATH_PREFIX}taken-by-published`;
      await createPublishedPage(aliceToken, 'taken-by-published');

      const res = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('path_taken');
    });

    it("returns 409 path_taken_by_draft with owner info when another user's draft holds the path", async () => {
      const path = `${PATH_PREFIX}conflict`;
      const aliceRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      expect(aliceRes.status).toBe(201);

      const bobRes = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path });

      expect(bobRes.status).toBe(409);
      expect(bobRes.body.error).toBe('path_taken_by_draft');
      expect(bobRes.body.owner.id).toBe(aliceId);
      expect(bobRes.body.owner.username).toBe('draftAlice');
      expect(bobRes.body.owner.displayName).toBe('Draft Alice');
      expect(bobRes.body.message).toContain('@draftAlice');
    });

    it('names a deleted draft owner as the blank deleted user, with no stored profile in the owner or message', async () => {
      const path = `${PATH_PREFIX}deleted-owner`;
      const carol = await createTestUser({ name: 'Draft Carol', username: 'draftCarol', email: 'draft-carol@example.com' });
      const carolRes = await request(app).post('/api/pages/drafts').set(authHeaders(carol.accessToken)).send({ path });
      expect(carolRes.status).toBe(201);
      await crowi.model('User').collection.updateOne({ _id: carol.user._id }, { $set: { status: crowi.model('User').STATUS_DELETED } });

      const res = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path });

      expect(res.status).toBe(409);
      expect(res.body.owner).toEqual({ id: String(carol.user._id), username: '', displayName: '', deleted: true });
      expect(res.body.message).toBe('This page is being created by a deleted user.');
    });

    it('returns the existing opaque occupied response instead of five hundred when a creator-less draft owns the requested path', async () => {
      const path = `${PATH_PREFIX}creatorless`;
      await crowi.model('Page').collection.insertOne({ path, status: 'draft', grant: 1, grantedUsers: [] });

      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      // The same conflict answer as another user's draft, with no owner to disclose and no identifiers leaked.
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('path_taken_by_draft');
      expect(res.body.owner).toEqual({ id: '', username: 'unknown', displayName: 'unknown' });
      expect(JSON.stringify(res.body)).not.toMatch(/[0-9a-f]{24}/);
    });

    it('is idempotent for the same author on their own draft path', async () => {
      const path = `${PATH_PREFIX}idempotent`;
      const first = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const second = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body.pageId).toBe(first.body.pageId);
    });

    // feature-user-page-subpages-tab — draft orphan hardening. Before this
    // fix, a `Revision.prepareRevision` / `Page.pushRevision` failure AFTER
    // `Page.create` left a revision-less `status: 'draft'` Page behind
    // forever: invisible in the editor (no body to load) but permanently
    // visible to its "creator" in any path-rooted listing that includes
    // drafts (the Subpages tab's `visiblePageStatusOr` draft clause doesn't
    // care whether a revision exists). The `catch` block now compensates by
    // deleting that orphaned Page — best-effort, and the original 400
    // response must be unaffected either way.
    describe('artifact-edit-guard (R-4)', () => {
      const seedOwnArtifactDraft = async (suffix: string, pageContentType: 'artifact' | 'markdown' | null) => {
        return seedStoredArtifactPage({ path: `${PATH_PREFIX}${suffix}`, body: '<html></html>', userId: aliceId, status: 'draft', pageContentType });
      };

      it('rejects reusing an own draft that holds an artifact body (even when the Page hint is wrong or missing) and never touches the body', async () => {
        for (const hint of ['artifact', 'markdown', null] as const) {
          const { pageId, revisionId } = await seedOwnArtifactDraft(`own-artifact-${hint ?? 'missing'}`, hint);
          const res = await request(app)
            .post('/api/pages/drafts')
            .set(authHeaders(aliceToken))
            .send({ path: `${PATH_PREFIX}own-artifact-${hint ?? 'missing'}`, initialBody: '# must not replace the artifact' });
          expect(res.status).toBe(400);
          expect(res.body).toEqual({ error: 'invalid_path', message: 'Artifact pages cannot be edited here. Use the CLI or MCP to edit the body.' });

          const Revision = crowi.model('Revision');
          expect(await Revision.countDocuments({ page: new Types.ObjectId(pageId) })).toBe(1);
          const revision = await Revision.findById(revisionId).lean();
          expect(revision?.body).toBe('<html></html>');
        }
      });

      it("keeps the other user's draft as 409 and a published page as 400 path_taken", async () => {
        await seedStoredArtifactPage({ path: `${PATH_PREFIX}bobs-artifact`, body: '<html></html>', userId: aliceId, status: 'draft' });
        // Alice owns it, so Bob (a different user) sees the existing 409.
        const res = await request(app)
          .post('/api/pages/drafts')
          .set(authHeaders(bobToken))
          .send({ path: `${PATH_PREFIX}bobs-artifact` });
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('path_taken_by_draft');

        await createPublishedPage(aliceToken, 'published-still-400');
        const published = await request(app)
          .post('/api/pages/drafts')
          .set(authHeaders(aliceToken))
          .send({ path: `${PATH_PREFIX}published-still-400` });
        expect(published.status).toBe(400);
        expect(published.body.error).toBe('path_taken');
      });

      it('still reuses an own Markdown draft idempotently and seeds a new draft as explicit Markdown', async () => {
        const path = `${PATH_PREFIX}markdown-seed`;
        const first = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path, initialBody: '# seed' });
        expect(first.status).toBe(201);
        const second = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path, initialBody: '# ignored' });
        expect(second.status).toBe(201);
        expect(second.body.pageId).toBe(first.body.pageId);
        const Revision = crowi.model('Revision');
        const revision = await Revision.findOne({ page: new Types.ObjectId(first.body.pageId) }).lean();
        expect(revision?.contentType).toBe('markdown');
        expect(revision?.body).toBe('# seed');
      });
    });

    describe('draft orphan hardening (compensating delete on seed-revision failure)', () => {
      it('still returns 400 invalid_path when Revision.prepareRevision throws, and leaves no orphaned Page behind', async () => {
        const path = `${PATH_PREFIX}orphan-prepare-revision`;
        const Revision = crowi.model('Revision');
        const spy = jest.spyOn(Revision, 'prepareRevision').mockRejectedValueOnce(new Error('prepareRevision boom'));

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');

          const Page = crowi.model('Page');
          expect(await Page.findOne({ path })).toBeNull();
        } finally {
          spy.mockRestore();
        }
      });

      it('still returns 400 invalid_path when Page.pushRevision throws, and leaves no orphaned Page behind', async () => {
        const path = `${PATH_PREFIX}orphan-push-revision`;
        const Page = crowi.model('Page');
        const spy = jest.spyOn(Page, 'pushRevision').mockRejectedValueOnce(new Error('pushRevision boom'));

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');

          expect(await Page.findOne({ path })).toBeNull();
        } finally {
          spy.mockRestore();
        }
      });

      it('does not delete a Page created by a different (competing) request when compensating for its own orphan (AC-15)', async () => {
        // A different, successful request's Page — created BEFORE the
        // failing request's spy below is installed, so its OWN
        // `pushRevision` call runs the real implementation.
        const competingPath = `${PATH_PREFIX}orphan-push-revision-competitor`;
        const competingRes = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path: competingPath });
        expect(competingRes.status).toBe(201);
        const competingPageId = competingRes.body.pageId as string;

        const path = `${PATH_PREFIX}orphan-push-revision-own-failure`;
        const Page = crowi.model('Page');
        const spy = jest.spyOn(Page, 'pushRevision').mockRejectedValueOnce(new Error('pushRevision boom'));

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');

          // The failing request's own orphan is gone...
          expect(await Page.findOne({ path })).toBeNull();
          // ...but the unrelated, already-successful competing Page is
          // untouched — `createDraft`'s compensating delete is scoped by
          // `_id` (`newPage._id`), never by `path` or any broader filter
          // that could reach another request's Page.
          const competingPage = await Page.findById(competingPageId);
          expect(competingPage).not.toBeNull();
          expect(competingPage?.path).toBe(competingPath);
        } finally {
          spy.mockRestore();
        }
      });

      // RFC-0021 (`feature-page-history-phase2c1-metadata-events`, Phase A,
      // AC-13) — the compensating delete now routes through `Page.removePage`
      // (`draft.ts:184`) instead of a bare `Page.deleteOne`, so it also
      // cleans up a Revision / PageHistoryEvent that partially landed before
      // `pushRevision` threw (a plain `deleteOne` would have left those two
      // behind forever). The injected failure below deliberately persists
      // both BEFORE throwing, unlike the `pushRevision boom` fixtures above,
      // so this test actually exercises that residue cleanup rather than
      // vacuously passing on "nothing was ever created".
      it('leaves no orphaned Page, Revision, or PageHistoryEvent when pushRevision partially persists before failing (AC-13)', async () => {
        const path = `${PATH_PREFIX}orphan-with-residue`;
        const Page = crowi.model('Page');
        const Revision = crowi.model('Revision');
        const PageHistoryEvent = crowi.model('PageHistoryEvent');

        const spy = jest.spyOn(Page, 'pushRevision').mockImplementationOnce(async (pageData, newRevision) => {
          await newRevision.save();
          await PageHistoryEvent.create({
            page: pageData._id,
            sequence: 1,
            kind: 'visibility_changed',
            actor: aliceId,
            occurredAt: new Date(),
            operationId: `op-${pageData._id}-residue`,
            source: 'web',
            payload: { fromGrant: 1, toGrant: 4 },
          });
          throw new Error('pushRevision boom with residue');
        });

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');

          expect(await Page.findOne({ path })).toBeNull();
          expect(await Revision.countDocuments({ path })).toBe(0);
          expect(await PageHistoryEvent.countDocuments({ operationId: { $regex: '-residue$' } })).toBe(0);
        } finally {
          spy.mockRestore();
        }
      });

      // RFC-0021 §5.1/§5.6, DC-5 — the compensating delete (`draft.ts`'s
      // catch-block `Page.removePage`) routes through the same
      // `deletePageWithMode` cascade as every other physical delete, so a
      // WATCH/IGNORE or Backlink row seeded before the seed-revision failure
      // is cleaned up too, not just the Page/Revision/PageHistoryEvent rows
      // AC-13 already covers.
      it('leaves no orphaned draft Page or relation rows when pushRevision throws and the compensating relation cleanup succeeds', async () => {
        const path = `${PATH_PREFIX}orphan-relation-cleanup-success`;
        const Page = crowi.model('Page');
        const Watcher = crowi.model('Watcher');
        const Backlink = crowi.model('Backlink');

        let seededPageId: string | undefined;
        const spy = jest.spyOn(Page, 'pushRevision').mockImplementationOnce(async (context) => {
          const seededId = getProtectedPageWriteBaseEvidence(context.base).pageId;
          seededPageId = seededId.toString();
          await Watcher.upsertWatcher(aliceId, 'Page', seededId, Watcher.STATUS_WATCH);
          await Backlink.create({ page: seededId, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
          await Backlink.create({ page: new Types.ObjectId(), fromPage: seededId, fromRevision: new Types.ObjectId() }); // outbound
          throw new Error('pushRevision boom with relation residue');
        });

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');
        } finally {
          spy.mockRestore();
        }

        expect(seededPageId).toBeDefined();
        const seededObjectId = new Types.ObjectId(seededPageId);
        expect(await Page.findById(seededObjectId)).toBeNull();
        expect(await Watcher.countDocuments({ targetModel: 'Page', target: seededObjectId })).toBe(0);
        expect(await Backlink.countDocuments({ $or: [{ page: seededObjectId }, { fromPage: seededObjectId }] })).toBe(0);
      });

      it("still returns 400 invalid_path when pushRevision throws and the compensating delete's relation cleanup also rejects, leaving the draft Page deleted but its WATCH/IGNORE or Backlink rows as orphans", async () => {
        const path = `${PATH_PREFIX}orphan-relation-cleanup-failure`;
        const Page = crowi.model('Page');
        const Watcher = crowi.model('Watcher');
        const Backlink = crowi.model('Backlink');

        let seededPageId: string | undefined;
        const pushRevisionSpy = jest.spyOn(Page, 'pushRevision').mockImplementationOnce(async (context) => {
          const seededId = getProtectedPageWriteBaseEvidence(context.base).pageId;
          seededPageId = seededId.toString();
          await Watcher.upsertWatcher(aliceId, 'Page', seededId, Watcher.STATUS_WATCH);
          await Backlink.create({ page: seededId, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
          await Backlink.create({ page: new Types.ObjectId(), fromPage: seededId, fromRevision: new Types.ObjectId() }); // outbound
          throw new Error('pushRevision boom with relation residue');
        });
        const backlinkSpy = jest.spyOn(Backlink, 'removeByPageIdForHardDelete').mockRejectedValueOnce(new Error('MARKER_BACKLINK_CLEANUP_FAILURE'));

        try {
          const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
          expect(res.status).toBe(400);
          expect(res.body.error).toBe('invalid_path');
        } finally {
          pushRevisionSpy.mockRestore();
          backlinkSpy.mockRestore();
        }

        expect(seededPageId).toBeDefined();
        const seededObjectId = new Types.ObjectId(seededPageId);
        expect(await Page.findById(seededObjectId)).toBeNull();
        // Backlink cleanup rejected — its rows are left as orphans.
        expect(await Backlink.countDocuments({ $or: [{ page: seededObjectId }, { fromPage: seededObjectId }] })).toBe(2);
        // Watcher cleanup still ran (best-effort, independent of Backlink).
        expect(await Watcher.countDocuments({ targetModel: 'Page', target: seededObjectId })).toBe(0);
      });
    });
  });

  describe('lease-less creation under the marker arm (RFC-0026 C-4, AC-13)', () => {
    beforeEach(async () => {
      await enableArmsForTest('page-marker-producers');
    });
    afterEach(async () => {
      await resetArmsForTest();
      await crowi.model('Page').deleteMany({ path: { $regex: '^/_crowi-internal/creation/' } });
      await crowi.model('Page').db.collection('pointeroperationgates').deleteMany({});
    });

    const postDraft = (token: string, path: string) => request(app).post('/api/pages/drafts').set(authHeaders(token)).send({ path });

    it('201 publishes the draft through the creation protocol', async () => {
      const res = await postDraft(aliceToken, `${PATH_PREFIX}c4-201`);
      expect(res.status).toBe(201);
      const row = await crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(res.body.pageId) });
      expect({ path: row?.path, status: row?.status, receipt: row?.creationReceipt?.state, marker: row?.accessPolicyTransition }).toEqual({
        path: `${PATH_PREFIX}c4-201`,
        status: 'draft',
        receipt: 'published',
        marker: null,
      });
    });

    it('202 when accepted but not published: the id alone resumes it for its author, never for another user, and never leaks the internal path', async () => {
      const path = `${PATH_PREFIX}c4-202`;
      const pending = await withPointerGateHeld(crowi, () => postDraft(aliceToken, path));
      expect(pending.status).toBe(202);
      expect(pending.body).toEqual({ outcome: 'pending', pageId: expect.stringMatching(/^[0-9a-f]{24}$/) });
      expect(JSON.stringify(pending.body)).not.toContain('_crowi-internal');
      const pageId = pending.body.pageId as string;

      // The same author re-entering the same draft while it is still pending is the same creation.
      const again = await withPointerGateHeld(crowi, () => postDraft(aliceToken, path));
      expect(again.body).toEqual({ outcome: 'pending', pageId });

      expect((await request(app).post(`/api/pages/${pageId}/creation/resume`).set(authHeaders(bobToken))).status).toBe(404);
      const resumed = await request(app).post(`/api/pages/${pageId}/creation/resume`).set(authHeaders(aliceToken));
      expect(resumed.status).toBe(200);
      expect(resumed.body).toEqual({ outcome: 'created', pageId });
      expect((await crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(pageId) }))?.path).toBe(path);
    });

    it('cancels a pending draft by id; a resume after that is 409 CREATION_CANCELLED', async () => {
      const pending = await withPointerGateHeld(crowi, () => postDraft(aliceToken, `${PATH_PREFIX}c4-cancel`));
      const pageId = pending.body.pageId as string;
      const cancelled = await request(app).delete(`/api/pages/${pageId}/creation`).set(authHeaders(aliceToken));
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toEqual({ outcome: 'cancelled', pageId });
      const resumed = await request(app).post(`/api/pages/${pageId}/creation/resume`).set(authHeaders(aliceToken));
      expect(resumed.status).toBe(409);
      expect(resumed.body.error.code).toBe('CREATION_CANCELLED');
    });

    it('refuses a draft in the internal creation namespace', async () => {
      const res = await postDraft(aliceToken, `/_crowi-internal/creation/${new Types.ObjectId().toHexString()}`);
      expect(res.status).toBe(400);
    });

    it('keeps the inserted Page when its publication fails: the creation stays prepared for its id, nothing is deleted', async () => {
      const path = `${PATH_PREFIX}c4-publish-fail`;
      const spy = jest.spyOn(protectedPageWrite, 'commitCreationPublication').mockRejectedValueOnce(new Error('connection lost'));
      try {
        const res = await postDraft(aliceToken, path);
        expect([201, 202]).not.toContain(res.status);
      } finally {
        spy.mockRestore();
      }
      const row = await crowi.model('Page').collection.findOne({ 'creationReceipt.requestedPath': path });
      expect(row?.creationReceipt?.state).toBe('prepared');
      const resumed = await request(app)
        .post(`/api/pages/${String(row?._id)}/creation/resume`)
        .set(authHeaders(aliceToken));
      expect(resumed.body).toEqual({ outcome: 'created', pageId: String(row?._id) });
    });
  });

  describe('GET /api/pages/drafts', () => {
    it('requires authentication', async () => {
      const res = await request(app).get('/api/pages/drafts');
      expect(res.status).toBe(401);
    });

    it('returns only the calling user own drafts, newest first', async () => {
      await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}list-a` });
      await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}list-b` });
      await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(bobToken))
        .send({ path: `${PATH_PREFIX}list-bob` });

      const res = await request(app).get('/api/pages/drafts').set(authHeaders(aliceToken));

      expect(res.status).toBe(200);
      const paths = (res.body.drafts as Array<{ path: string }>).map((d) => d.path);
      expect(paths).toContain(`${PATH_PREFIX}list-a`);
      expect(paths).toContain(`${PATH_PREFIX}list-b`);
      expect(paths).not.toContain(`${PATH_PREFIX}list-bob`);
      for (const d of res.body.drafts as Array<{ pageId: string; createdAt: string }>) {
        expect(typeof d.pageId).toBe('string');
        expect(typeof d.createdAt).toBe('string');
      }
    });
  });

  describe('GET /api/pages/drafts — live read filter (RFC-0026 L-5 / D-4(3))', () => {
    const listed = async () =>
      ((await request(app).get('/api/pages/drafts').set(authHeaders(aliceToken))).body.drafts as Array<{ path: string }>).map((d) => d.path);
    const insert = (slug: string, fields: Record<string, unknown>) =>
      crowi.model('Page').collection.insertOne({
        path: `${PATH_PREFIX}l5-${slug}`,
        status: 'draft',
        grant: 1,
        creator: new Types.ObjectId(aliceId),
        redirectTo: null,
        ...fields,
      });

    describe('lists an own draft and leaves out an own draft that is mid-transition or malformed', () => {
      it('L-5 の自分のdraft一覧、marker除外', async () => {
        await insert('plain', {});
        await insert('marked', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
        await insert('malformed-generation', { accessGeneration: -1 });
        const paths = await listed();
        expect(paths).toContain(`${PATH_PREFIX}l5-plain`);
        expect(paths).not.toContain(`${PATH_PREFIX}l5-marked`);
        expect(paths).not.toContain(`${PATH_PREFIX}l5-malformed-generation`);
      });
    });

    describe('hides an own draft carrying a transition marker from its own creator', () => {
      it('D-4(3) のmarked own draft', async () => {
        await insert('d43-plain', {});
        await insert('d43-marked', { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
        const paths = await listed();
        expect(paths).toContain(`${PATH_PREFIX}l5-d43-plain`);
        expect(paths).not.toContain(`${PATH_PREFIX}l5-d43-marked`);
      });
    });
  });

  describe('draft levels and seed outcomes (RFC-0026 mutation leaf)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    describe('M-8 の作者取消、非作者拒否、W-3 のoccupied path/seed失敗/結果不明の非削除', () => {
      it('lets only the author cancel, refuses an occupied path, removes a draft whose seed did not land, and never removes one whose seed may have landed', async () => {
        const Page = crowi.model('Page');
        const path = `${PATH_PREFIX}levels-cancel`;
        const created = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
        expect(created.status).toBe(201);
        const pageId = created.body.pageId as string;
        // Another user cannot cancel it (and learns nothing); the author can, even though only they could read it.
        expect((await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(bobToken))).status).toBe(404);
        expect(await Page.countDocuments({ _id: pageId })).toBe(1);
        expect((await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(aliceToken))).status).toBe(200);
        expect(await Page.countDocuments({ _id: pageId })).toBe(0);

        // An occupied path is refused before any insert.
        const occupied = await createPublishedPage(aliceToken, 'levels-occupied');
        const occupiedPath = (await Page.findById(occupied))?.path;
        const before = await Page.countDocuments({ path: occupiedPath });
        const refused = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path: occupiedPath });
        expect([400, 409]).toContain(refused.status);
        expect(await Page.countDocuments({ path: occupiedPath })).toBe(before);

        // The seed write matches nothing: the draft did not seed and is removed.
        const protectedWrite = await import('src/service/page-access/protected-page-write');
        jest
          .spyOn(protectedWrite, 'commitCreationPageSeed')
          .mockRejectedValueOnce(new protectedWrite.ProtectedPageWriteConflictError({ code: 'page-write-conflict' }));
        const failedPath = `${PATH_PREFIX}levels-seed-failed`;
        expect((await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path: failedPath })).status).toBe(400);
        expect(await Page.countDocuments({ path: failedPath })).toBe(0);
        jest.restoreAllMocks();

        // The seed's outcome could not be judged: the draft is kept, never deleted to compensate.
        const write = await import('src/service/page-authorization-write');
        jest.spyOn(protectedWrite, 'commitCreationPageSeed').mockRejectedValueOnce(new write.PageWriteIndeterminateError());
        const unknownPath = `${PATH_PREFIX}levels-seed-unknown`;
        expect((await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path: unknownPath })).status).toBe(400);
        expect(await Page.countDocuments({ path: unknownPath })).toBe(1);
      });
    });
  });

  describe('GET /api/pages/drafts — contentType (artifact-edit-guard)', () => {
    it('returns contentType for every row, normalizing a missing Page hint to markdown', async () => {
      const md = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}list-md` });
      const legacy = await request(app)
        .post('/api/pages/drafts')
        .set(authHeaders(aliceToken))
        .send({ path: `${PATH_PREFIX}list-legacy` });
      const Page = crowi.model('Page');
      await Page.collection.updateOne({ _id: new Types.ObjectId(legacy.body.pageId) }, { $unset: { contentType: '' } });
      const artifact = await seedStoredArtifactPage({ path: `${PATH_PREFIX}list-artifact`, body: '<html></html>', userId: aliceId, status: 'draft' });

      const res = await request(app).get('/api/pages/drafts').set(authHeaders(aliceToken));
      expect(res.status).toBe(200);
      const byId = new Map<string, { contentType?: string }>(res.body.drafts.map((d: { pageId: string; contentType?: string }) => [d.pageId, d]));
      expect(byId.get(md.body.pageId)?.contentType).toBe('markdown');
      expect(byId.get(legacy.body.pageId)?.contentType).toBe('markdown');
      expect(byId.get(artifact.pageId)?.contentType).toBe('artifact');
      for (const d of res.body.drafts) expect(['markdown', 'artifact']).toContain(d.contentType);
    });
  });

  describe('DELETE /api/pages/drafts/:id', () => {
    it('lets the author cancel their draft and releases the path', async () => {
      const path = `${PATH_PREFIX}cancel-me`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      // WATCH/IGNORE and inbound/outbound Backlink fixtures (AC-7), seeded
      // after draining the draft create's own side effects (auto-watch).
      await crowi.drainSideEffects();
      const Watcher = crowi.model('Watcher');
      const Backlink = crowi.model('Backlink');
      const draftPageId = new Types.ObjectId(pageId);
      const otherUserId = new Types.ObjectId();
      await Watcher.upsertWatcher(otherUserId, 'Page', draftPageId, Watcher.STATUS_IGNORE);
      await Backlink.create({ page: draftPageId, fromPage: new Types.ObjectId(), fromRevision: new Types.ObjectId() }); // inbound
      await Backlink.create({ page: new Types.ObjectId(), fromPage: draftPageId, fromRevision: new Types.ObjectId() }); // outbound

      const delRes = await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(aliceToken));
      expect(delRes.status).toBe(200);

      const Page = crowi.model('Page');
      expect(await Page.findById(pageId)).toBeNull();
      expect(await Watcher.countDocuments({ targetModel: 'Page', target: draftPageId })).toBe(0);
      expect(await Backlink.countDocuments({ $or: [{ page: draftPageId }, { fromPage: draftPageId }] })).toBe(0);

      // Path is free: a fresh draft can be created at it again.
      const recreate = await request(app).post('/api/pages/drafts').set(authHeaders(bobToken)).send({ path });
      expect(recreate.status).toBe(201);
    });

    it('cancelling is a physical delete: no /trash/ stub, and no Idempotency-Key required (RFC-0021 Phase 2c-2a)', async () => {
      // Cancelling a draft leaves no trace on purpose — a draft is pre-publish
      // work, so a `/trash/` stub or a history row would contradict what the
      // feature is for. And neither create nor cancel takes an idempotency key,
      // unlike the three path-moving commands; recording that here means a
      // future change to either has to be deliberate.
      const path = `${PATH_PREFIX}cancel-no-trace`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      expect(createRes.status).toBe(201);
      const pageId = createRes.body.pageId as string;

      const Page = crowi.model('Page');
      const deleteSpy = jest.spyOn(deletionModule, 'deletePageWithMode');
      let deletion: { actor?: unknown; mode?: string } | undefined;
      try {
        const delRes = await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(aliceToken));
        deletion = deleteSpy.mock.calls[0]?.[1];

        expect(delRes.status).toBe(200);
      } finally {
        deleteSpy.mockRestore();
      }

      expect(deletion?.mode).toBe('creation_cancel');
      expect(String(deletion?.actor)).toBe(aliceId);

      const PageDeletionRecord = crowi.model('PageDeletionRecord');
      expect(await Page.findOne({ path: `/trash${path}` })).toBeNull();
      expect(await Page.findOne({ redirectTo: { $ne: null }, path })).toBeNull();
      expect(await PageDeletionRecord.countDocuments({ pageId })).toBe(0);
    });

    it("returns 404 draft_not_found when cancelling another user's draft", async () => {
      const path = `${PATH_PREFIX}not-yours`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      const delRes = await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(bobToken));

      expect(delRes.status).toBe(404);
      expect(delRes.body.error).toBe('draft_not_found');

      // The draft is untouched.
      const Page = crowi.model('Page');
      expect(await Page.findById(pageId)).not.toBeNull();
    });

    it('returns 404 draft_not_found for a non-draft (published) page id', async () => {
      const publishedId = await createPublishedPage(aliceToken, 'cancel-published');

      const delRes = await request(app).delete(`/api/pages/drafts/${publishedId}`).set(authHeaders(aliceToken));

      expect(delRes.status).toBe(404);
      expect(delRes.body.error).toBe('draft_not_found');
    });

    // RFC-0021 (`feature-page-history-phase2c1-metadata-events`, Phase A,
    // AC-12) — `cancelDraft` already routed through `Page.removePage`
    // before this spec; the assertion here is that `removePage`'s newly
    // added purge step reaches a draft's history events too (a draft is
    // just a Page like any other from `removePage`'s point of view).
    it('purges the draft page history events on cancel (AC-12)', async () => {
      const path = `${PATH_PREFIX}cancel-with-history-events`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      await PageHistoryEvent.create({
        page: pageId,
        sequence: 1,
        kind: 'visibility_changed',
        actor: aliceId,
        occurredAt: new Date(),
        operationId: `op-${pageId}-cancel`,
        source: 'web',
        payload: { fromGrant: 1, toGrant: 4 },
      });
      expect(await PageHistoryEvent.countDocuments({ page: pageId })).toBe(1);

      const delRes = await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(aliceToken));
      expect(delRes.status).toBe(200);

      expect(await PageHistoryEvent.countDocuments({ page: pageId })).toBe(0);
    });
  });

  describe('by-path / by-id draft visibility', () => {
    it('returns 404 on GET /pages?path for a non-author', async () => {
      const path = `${PATH_PREFIX}hidden`;
      await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(bobToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('lets the draft author read their own draft by path', async () => {
      const path = `${PATH_PREFIX}mine`;
      await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(aliceToken));

      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(path);
    });

    it('returns 404 on GET /pages?page_id for a non-author', async () => {
      const path = `${PATH_PREFIX}hidden-by-id`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      const res = await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(bobToken));

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('keeps a draft hidden from a non-author even though the grant is public (RFC-0005)', async () => {
      // Regression guard for the RFC-0005 grant change: a draft now
      // carries GRANT_PUBLIC, so the *only* thing hiding it from a
      // non-author is `status: 'draft'`. Confirm a non-author still
      // gets a 404 on a public-grant draft.
      const path = `${PATH_PREFIX}public-grant-hidden`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      const Page = crowi.model('Page');
      expect((await Page.findById(pageId))?.grant).toBe(Page.GRANT_PUBLIC);

      const byPath = await request(app).get('/api/pages').query({ path }).set(authHeaders(bobToken));
      expect(byPath.status).toBe(404);
      expect(byPath.body.error.code).toBe('PAGE_NOT_FOUND');

      const byId = await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(bobToken));
      expect(byId.status).toBe(404);
      expect(byId.body.error.code).toBe('PAGE_NOT_FOUND');
    });

    it('makes the page visible to other users once publish-on-save flips the status', async () => {
      // The collab save flow flips `status: 'draft' -> 'published'`
      // after a successful save (see save-flow.ts step 6b). Simulate
      // that transition here and confirm a non-author can then read
      // the page — which is only possible because the draft was
      // created with the public grant.
      const path = `${PATH_PREFIX}published-visible`;
      const createRes = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });
      const pageId = createRes.body.pageId as string;

      const Page = crowi.model('Page');
      await Page.updateOne({ _id: pageId, status: 'draft' }, { $set: { status: 'published' } });

      const res = await request(app).get('/api/pages').query({ path }).set(authHeaders(bobToken));
      expect(res.status).toBe(200);
      expect(res.body.page.path).toBe(path);
    });
  });

  describe('a seed revision whose Page row is gone (RFC-0026 phase 1)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('compensates a draft seed whose pointer write matched nothing by removing the Page', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const path = `${PATH_PREFIX}seed-target-missing`;
      // The pointer update matches nothing (as it would if another process removed the Page after it was created).
      const collection = mongoose.model('Page').collection;
      const original = collection.updateOne.bind(collection);
      jest.spyOn(collection, 'updateOne').mockImplementation((async (filter: unknown, update: { $set?: Record<string, unknown> }, ...rest: unknown[]) => {
        if (update.$set && 'revision' in update.$set) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      const removePage = jest.spyOn(deletionModule, 'deletePageWithMode');

      const res = await request(app).post('/api/pages/drafts').set(authHeaders(aliceToken)).send({ path });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_path', message: 'Failed to create draft.' });
      // The existing compensation ran, and nothing is left behind: no Page and no orphan Revision.
      expect(removePage).toHaveBeenCalledTimes(1);
      expect(removePage.mock.calls[0]?.[1]).toMatchObject({ mode: 'internal_cleanup', actor: null });
      expect(removePage.mock.calls[0]?.[2]).toBeUndefined();
      expect(await Page.countDocuments({ path })).toBe(0);
      expect(await Revision.countDocuments({ path })).toBe(0);
      const text = JSON.stringify(res.body);
      for (const secret of [aliceId, path, '_id', '$set', 'filter']) expect({ secret, leaked: text.includes(secret) }).toEqual({ secret, leaked: false });
    });
  });
});

describe('closedで取消はPage・Revision行を消しemitする、seed未適用orphan掃除はemitしない', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const boundary = require('src/models/page-write-boundary') as typeof import('src/models/page-write-boundary');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PATH_PREFIX = '/hono-draft-closed/';
  let alice: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    alice = await createTestUser({ name: 'Draft Closed Alice', username: 'draftClosedAlice', email: 'draft-closed-alice@example.com' });
  });

  afterEach(async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'compatibility');
    jest.restoreAllMocks();
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([crowi.model('Page').deleteMany(filter), crowi.model('Revision').deleteMany(filter)]);
  });

  it('cancels a draft through the closed view: the Page and its Revisions are gone and a live editor is told', async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const Page = crowi.model('Page');
    const invalidate = jest.spyOn(Page, 'invalidateLiveCollabDoc');
    const path = `${PATH_PREFIX}cancel`;
    const created = await request(app).post('/api/pages/drafts').set(authHeaders(alice.accessToken)).send({ path });
    expect(created.status).toBe(201);
    const pageId = created.body.pageId as string;
    expect(await crowi.model('Revision').countDocuments({ page: new Types.ObjectId(pageId) })).toBeGreaterThan(0);

    const cancelled = await request(app).delete(`/api/pages/drafts/${pageId}`).set(authHeaders(alice.accessToken));
    expect(cancelled.status).toBe(200);
    expect(await mongoose.connection.collection('pages').countDocuments({ _id: new Types.ObjectId(pageId) })).toBe(0);
    expect(await crowi.model('Revision').countDocuments({ page: new Types.ObjectId(pageId) })).toBe(0);
    expect(invalidate).toHaveBeenCalledWith(new Types.ObjectId(pageId), 'page-deleted');
  });

  it('removes an orphan whose seed never applied through the closed view without telling any editor', async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const Page = crowi.model('Page');
    const invalidate = jest.spyOn(Page, 'invalidateLiveCollabDoc');
    const collection = mongoose.model('Page').collection;
    const original = collection.updateOne.bind(collection);
    jest.spyOn(collection, 'updateOne').mockImplementation((async (filter: unknown, update: { $set?: Record<string, unknown> }, ...rest: unknown[]) => {
      if (update.$set && 'revision' in update.$set) return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
      return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
    }) as never);
    const path = `${PATH_PREFIX}orphan`;
    const res = await request(app).post('/api/pages/drafts').set(authHeaders(alice.accessToken)).send({ path });
    expect(res.status).toBe(400);
    expect(await mongoose.connection.collection('pages').countDocuments({ path })).toBe(0);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('modelの既定PUBLIC draft成功とlifecycle隠蔽、frozenはstaging/receipt作成前409', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const evaluator = require('src/service/page-authorization-evaluator') as typeof import('src/service/page-authorization-evaluator');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PATH_PREFIX = '/hono-draft-cutover/';
  let alice: Awaited<ReturnType<typeof createTestUser>>;
  let bob: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    alice = await createTestUser({ name: 'Draft Cutover Alice', username: 'draftCutoverAlice', email: 'draft-cutover-alice@example.com' });
    bob = await createTestUser({ name: 'Draft Cutover Bob', username: 'draftCutoverBob', email: 'draft-cutover-bob@example.com' });
  });

  afterEach(async () => {
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await resetArmsForTest();
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([crowi.model('Page').deleteMany(filter), crowi.model('Revision').deleteMany(filter)]);
  });

  it('creates a draft with the default visibility under the model authority and keeps it hidden from everyone but its author', async () => {
    await enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
      const path = `${PATH_PREFIX}model`;
      const created = await request(app).post('/api/pages/drafts').set(authHeaders(alice.accessToken)).send({ path });
      expect(created.status).toBe(201);
      const pageId = created.body.pageId as string;
      expect((await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(alice.accessToken))).status).toBe(200);
      expect((await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(bob.accessToken))).status).toBe(404);
      expect((await request(app).get('/api/pages').query({ path }).set(authHeaders(bob.accessToken))).status).toBe(404);
    });
  });

  it('refuses a draft with 409 while frozen, before any staged Revision or creation receipt exists', async () => {
    const path = `${PATH_PREFIX}frozen`;
    await cutover.withCutoverSnapshot(crowi, { mode: 'frozen' }, async () => {
      const res = await request(app).post('/api/pages/drafts').set(authHeaders(alice.accessToken)).send({ path });
      expect({ status: res.status, body: res.body }).toEqual({
        status: 409,
        body: { error: { code: 'AUTHORIZATION_FROZEN', message: 'Authorization changes are frozen' } },
      });
    });
    expect(await mongoose.connection.collection('pages').countDocuments({ $or: [{ path }, { 'creationReceipt.requestedPath': path }] })).toBe(0);
    expect(await crowi.model('Revision').countDocuments({ path })).toBe(0);
  });
});

describe('POST /api/pages/drafts names another user’s draft only to a caller who may create there', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const evaluator = require('src/service/page-authorization-evaluator') as typeof import('src/service/page-authorization-evaluator');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const helpers = require('src/test/page-write-helpers') as typeof import('src/test/page-write-helpers');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PREFIX = '/hono-draft-scope/';
  type Seeded = Awaited<ReturnType<typeof createTestUser>>;
  let owner: Seeded;
  let editor: Seeded;
  let stranger: Seeded;

  beforeAll(async () => {
    [owner, editor, stranger] = await Promise.all([
      createTestUser({ name: 'Scope Owner', username: 'draftScopeOwner', email: 'draft-scope-owner@example.com' }),
      createTestUser({ name: 'Scope Editor', username: 'draftScopeEditor', email: 'draft-scope-editor@example.com' }),
      createTestUser({ name: 'Scope Stranger', username: 'draftScopeStranger', email: 'draft-scope-stranger@example.com' }),
    ]);
  });

  afterEach(async () => {
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
    await fixtures.collectionOf('pages').deleteMany({ path: { $regex: `^${PREFIX}` } });
    await fixtures.collectionOf('userauthorizationstates').deleteMany({});
    await fixtures.resetNonRootPolicies();
  });

  it('answers a caller without create permission like any refused creation, without the draft owner', async () => {
    const secret = await hierarchy.readyPage(`${PREFIX}secret`, owner.user);
    const head = await fixtures.publishPolicy(crowi, [fixtures.binding('user', owner.user._id, 'manage'), fixtures.binding('user', editor.user._id, 'edit')], {
      kind: 'page',
      anchorPageId: secret._id,
    });
    await fixtures.collectionOf('pages').updateOne({ _id: secret._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: secret.path } });
    const draft = await hierarchy.readyPage(`${PREFIX}secret/plan`, owner.user, { status: 'draft' });
    await fixtures.collectionOf('pages').updateOne({ _id: draft._id }, { $set: { effectiveAccessPolicyId: head._id } });

    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
      const refused = await request(app).post('/api/pages/drafts').set(authHeaders(stranger.accessToken)).send({ path: draft.path });
      expect(refused.status).toBe(400);
      expect(refused.body).toEqual({ error: 'invalid_path', message: 'Page is not granted for the user' });
      const named = await request(app).post('/api/pages/drafts').set(authHeaders(editor.accessToken)).send({ path: draft.path });
      expect(named.status).toBe(409);
      expect(named.body.owner.username).toBe('draftScopeOwner');
    });
  });

  /** An area only the owner and the editor may create in; every Page inside points at its policy. */
  const restrictedArea = async (bindings: Parameters<typeof fixtures.publishPolicy>[1] = []) => {
    const secret = await hierarchy.readyPage(`${PREFIX}secret`, owner.user);
    const head = await fixtures.publishPolicy(
      crowi,
      [fixtures.binding('user', owner.user._id, 'manage'), fixtures.binding('user', editor.user._id, 'edit'), ...bindings],
      { kind: 'page', anchorPageId: secret._id },
    );
    await fixtures.collectionOf('pages').updateOne({ _id: secret._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: secret.path } });
    const inside = async (suffix: string, user: Seeded, status?: string) => {
      const page = await hierarchy.readyPage(`${PREFIX}secret/${suffix}`, user.user, { status });
      await fixtures.collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id } });
      return page;
    };
    return { head, inside };
  };

  const seedOccupiedArea = async () => {
    const { head, inside } = await restrictedArea();
    await inside('plan', owner);
    await inside('twin/', owner);
    await inside('moving/', owner, 'renaming');
    await hierarchy.readyPage(`${PREFIX}outside`, owner.user, { grant: 4 });
    await hierarchy.rawStub(`${PREFIX}secret/stub`, `${PREFIX}outside`, { head, creator: owner.user._id });
  };

  const asModel = async (fn: () => Promise<void>) => {
    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  const postDraft = async (user: Seeded, suffix: string) => {
    const res = await request(app)
      .post('/api/pages/drafts')
      .set(authHeaders(user.accessToken))
      .send({ path: `${PREFIX}secret/${suffix}` });
    return { status: res.status, body: res.body };
  };

  const REFUSED = { status: 400, body: { error: 'invalid_path', message: 'Page is not granted for the user' } };

  it('answers a caller without create permission alike for a published page, a twin and a free path', async () => {
    await seedOccupiedArea();
    await asModel(async () => {
      for (const suffix of ['plan', 'twin', 'stub', 'moving/', 'free']) {
        expect({ suffix, ...(await postDraft(stranger, suffix)) }).toEqual({ suffix, ...REFUSED });
      }
    });
  });

  it('still tells an editor of the area that the path or its twin is taken', async () => {
    await seedOccupiedArea();
    await asModel(async () => {
      for (const suffix of ['plan', 'stub', 'moving/']) {
        expect({ suffix, ...(await postDraft(editor, suffix)) }).toEqual({
          suffix,
          status: 400,
          body: { error: 'path_taken', message: `A page already exists at ${PREFIX}secret/${suffix}.` },
        });
      }
      expect(await postDraft(editor, 'twin')).toEqual({
        status: 400,
        body: {
          error: 'invalid_path',
          message: `A page with the opposite trailing slash already exists at ${PREFIX}secret/twin/. Portalize it instead.`,
        },
      });
    });
  });

  it('refuses an own draft path after create permission was lost, keeping the draft listed and cancellable', async () => {
    const { inside } = await restrictedArea([fixtures.binding('user', stranger.user._id, 'read')]);
    const mine = await inside('mine', stranger, 'draft');

    await asModel(async () => {
      expect(await postDraft(stranger, 'mine')).toEqual(REFUSED);
      const listed = await request(app).get('/api/pages/drafts').set(authHeaders(stranger.accessToken));
      expect(listed.body.drafts.map((draft: { pageId: string }) => draft.pageId)).toContain(String(mine._id));
      const cancelled = await request(app).delete(`/api/pages/drafts/${mine._id}`).set(authHeaders(stranger.accessToken));
      expect(cancelled.status).toBe(200);
    });
  });
});
