import { Types } from 'mongoose';
import { STATUS_DELETED, STATUS_PUBLISHED, STATUS_RENAMING } from 'src/models/page';
import { crowi, Fixture } from 'src/test/setup';
import { restorePageCommand, resumeRestoreCommand } from './restore';
import { pushRevisionForTest } from 'src/test/page-write-helpers';

/**
 * RFC-0021 Phase 2c-2a — restore from the trash as a command.
 *
 * The destructive half (removing the stub that occupies the destination) lives
 * in the handler's first-delivery validation, so these tests start from a page
 * already sitting in the trash with a clear destination.
 */
describe('service/page-history/commands/restore (RFC-0021 Phase 2c-2a)', () => {
  let Page;
  let Revision;
  let PageHistoryEvent;
  let user;
  let opSeq = 0;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    PageHistoryEvent = crowi.model('PageHistoryEvent');

    const [testUser] = await Fixture.generate('User', [{ name: 'Restore Tester', username: 'restore-tester', email: 'restore-tester@example.com' }]);
    user = testUser;
  });

  const nextOperationId = () => `restore-op-${opSeq++}`;

  /** A page already in the trash, `ready` for history. */
  async function createTrashedPage(originalPath: string) {
    const page = await Page.create({
      path: originalPath,
      creator: user._id,
      lastUpdateUser: user._id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      redirectTo: null,
      grant: Page.GRANT_PUBLIC,
      status: STATUS_PUBLISHED,
      grantedUsers: [user._id],
    });
    const revision = await Revision.prepareRevision(page, 'body', user, { format: 'markdown' });
    await pushRevisionForTest(page, revision, user);
    await Page.updateOne({ _id: page._id }, { $set: { path: Page.getDeletedPageName(originalPath), status: STATUS_DELETED } });
    return Page.findById(page._id);
  }

  const durableFor = (page, toPath: string, operationId: string) => ({
    fromPath: page.path,
    toPath,
    fromStatus: page.status ?? null,
    fromStatusPresent: page.status != null,
    operationId,
    actor: user._id,
    source: 'web' as const,
  });

  const run = (page, operationId = nextOperationId()) =>
    restorePageCommand(crowi, { page, ...durableFor(page, Page.getRevertDeletedPageName(page.path), operationId) });

  describe('AC-1/AC-2: the page comes back and records one event', () => {
    test('it settles as published with a page_restored carrying both paths', async () => {
      const page = await createTrashedPage('/restore-cmd/ac1');
      const outcome = await run(page);

      expect(outcome.status).toBe('committed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/restore-cmd/ac1');
      expect(raw.status).toBe(STATUS_PUBLISHED);
      expect(raw.historyTransition).toBeNull();

      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_restored' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].payload).toEqual({ fromPath: '/trash/restore-cmd/ac1', toPath: '/restore-cmd/ac1' });
    });
  });

  describe('AC-3: no stub is left behind in the trash', () => {
    test('the vacated /trash/ path stays empty', async () => {
      const page = await createTrashedPage('/restore-cmd/ac3');
      await run(page);

      // The legacy restore asks for no redirect there, and neither does this.
      expect(await Page.findOne({ path: '/trash/restore-cmd/ac3' })).toBeNull();
    });
  });

  describe('AC-4: the collab lineage is reclaimed after the move lands', () => {
    test('the purge runs once the transition committed, not before', async () => {
      const page = await createTrashedPage('/restore-cmd/ac4');
      const calls: string[] = [];
      const purgeSpy = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async () => {
        // By now the page must already be back — the purge is storage
        // reclamation, and the entering CAS's epoch advance is what actually
        // made the pre-delete lineage unreplayable.
        const raw = await Page.collection.findOne({ _id: page._id });
        calls.push(String(raw.status));
      }) as never);

      try {
        await run(page);
      } finally {
        purgeSpy.mockRestore();
      }

      expect(calls).toEqual([STATUS_PUBLISHED]);
    });

    test('a purge failure does not fail the restore', async () => {
      const page = await createTrashedPage('/restore-cmd/ac4-purge-fails');
      const purgeSpy = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async () => {
        throw new Error('disk on fire');
      }) as never);

      // The purge only reclaims storage, so its failure must not be reported as
      // a failed restore — the page is already back, and saying otherwise would
      // tell the user it did not come back when it did.
      const outcome = await run(page);
      purgeSpy.mockRestore();
      expect(outcome.status).toBe('committed');

      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_PUBLISHED);
      expect(raw.path).toBe('/restore-cmd/ac4-purge-fails');
    });
  });

  describe('AC-5/AC-6: a stalled restore stays resumable', () => {
    test('already-settled is resumed only when the operation event exists', async () => {
      const page = await createTrashedPage('/restore-cmd/evidence');
      const operationId = nextOperationId();
      await Page.updateOne({ _id: page._id }, { $set: { path: '/restore-cmd/evidence', status: STATUS_PUBLISHED } });
      const operation = {
        page: page._id,
        fromPath: '/trash/restore-cmd/evidence',
        toPath: '/restore-cmd/evidence',
        fromStatus: STATUS_DELETED,
        fromStatusPresent: true,
        toStatus: STATUS_PUBLISHED,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'restore',
      } as never;

      expect(await resumeRestoreCommand(crowi, operation)).toBe('blocked');
      await PageHistoryEvent.create({
        page: page._id,
        sequence: 99,
        kind: 'page_restored',
        actor: user._id,
        occurredAt: new Date(),
        operationId,
        source: 'web',
        payload: { fromPath: '/trash/restore-cmd/evidence', toPath: '/restore-cmd/evidence' },
      });
      expect(await resumeRestoreCommand(crowi, operation)).toBe('resumed');
    });

    test('AC-5: a failed leaving CAS keeps the page mid-move with its claim', async () => {
      const page = await createTrashedPage('/restore-cmd/ac5');
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });

      const outcome = await run(page);

      expect(outcome.status).toBe('incomplete');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_RENAMING);
      expect(raw.path).toBe('/restore-cmd/ac5');
      expect(raw.historyTransition).not.toBeNull();
    });

    test('AC-6: the repair sweep finishes it and leaves exactly one event', async () => {
      const page = await createTrashedPage('/restore-cmd/ac6');
      const operationId = nextOperationId();
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
      expect((await run(page, operationId)).status).toBe('incomplete');

      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: null } });
      const action = await resumeRestoreCommand(crowi, {
        page: page._id,
        fromPath: '/trash/restore-cmd/ac6',
        toPath: '/restore-cmd/ac6',
        fromStatus: STATUS_DELETED,
        fromStatusPresent: true,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'restore',
      } as never);

      expect(action).toBe('resumed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_PUBLISHED);
      expect(raw.path).toBe('/restore-cmd/ac6');
      expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_restored' })).toBe(1);
    });
  });

  describe('RFC-0020 §1 — content type discriminator', () => {
    async function createTrashedArtifactPage(originalPath: string) {
      const page = await Page.create({
        path: originalPath,
        creator: user._id,
        lastUpdateUser: user._id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        redirectTo: null,
        grant: Page.GRANT_PUBLIC,
        status: STATUS_PUBLISHED,
        grantedUsers: [user._id],
      });
      const artifactPreWrite = { ok: true as const, body: '<html></html>' };
      const revision = await Revision.prepareRevision(page, '<html></html>', user, { contentType: 'artifact', artifactPreWrite });
      await pushRevisionForTest(page, revision, user);
      await Page.updateOne({ _id: page._id }, { $set: { path: Page.getDeletedPageName(originalPath), status: STATUS_DELETED } });
      return Page.findById(page._id);
    }

    test('AC-SC-5: restore preserves the artifact Page pointer/hint', async () => {
      const page = await createTrashedArtifactPage('/restore-cmd/artifact-1');
      const revisionIdBefore = String(page.revision);
      const outcome = await run(page);
      expect(outcome.status).toBe('committed');

      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.contentType).toBe('artifact');
      expect(String(raw.revision)).toBe(revisionIdBefore);
    });

    test('AC-SC-5: resume restore preserves the artifact Page pointer/hint', async () => {
      const page = await createTrashedArtifactPage('/restore-cmd/artifact-resume');
      const revisionIdBefore = String(page.revision);
      const operationId = nextOperationId();
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
      expect((await run(page, operationId)).status).toBe('incomplete');

      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: null } });
      const action = await resumeRestoreCommand(crowi, {
        page: page._id,
        fromPath: '/trash/restore-cmd/artifact-resume',
        toPath: '/restore-cmd/artifact-resume',
        fromStatus: STATUS_DELETED,
        fromStatusPresent: true,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'restore',
      } as never);

      expect(action).toBe('resumed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_PUBLISHED);
      expect(raw.contentType).toBe('artifact');
      expect(String(raw.revision)).toBe(revisionIdBefore);
    });
  });
  describe('D-8: arm off restoreのenter CASがepoch前進と同じwriteでreset、commit後cleanupはenteredEpoch−1以下だけで直前の新epoch checkpoint/appendが残る、失敗/再開/二重cleanup', () => {
    const PageYjsUpdate = () => crowi.model('PageYjsUpdate');
    const append = (pageId: Types.ObjectId, epoch: number | null) =>
      PageYjsUpdate().collection.insertOne({
        pageId,
        payload: Buffer.from([epoch ?? 9]),
        createdAt: new Date(),
        ...(epoch === null ? {} : { collabLifecycleVersion: epoch }),
      });

    test('the checkpoint is dropped in the entering write that advances the epoch', async () => {
      const page = await createTrashedPage('/restore-cmd/d8-reset');
      await Page.collection.updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from([1, 2]), yjsCheckpointAt: new Date(), collabLifecycleVersion: 3 } });
      const seen: Array<{ epoch: number; yjsState: unknown; scope: unknown }> = [];
      const purge = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async (_id: unknown, scope: unknown) => {
        const raw = await Page.collection.findOne({ _id: page._id });
        seen.push({ epoch: raw.collabLifecycleVersion, yjsState: raw.yjsState ?? null, scope });
        return 'cleaned';
      }) as never);
      try {
        expect((await run(await Page.findById(page._id))).status).toBe('committed');
      } finally {
        purge.mockRestore();
      }
      expect(seen).toEqual([{ epoch: 4, yjsState: null, scope: { previousEpoch: 3 } }]);
    });

    test('the commit cleanup removes only the superseded epochs: a checkpoint and an append of the new epoch survive', async () => {
      const page = await createTrashedPage('/restore-cmd/d8-bounded');
      await Page.collection.updateOne({ _id: page._id }, { $set: { collabLifecycleVersion: 2 } });
      await append(page._id, 1);
      await append(page._id, 2);
      await append(page._id, null);
      const original = Page.purgeCollabLineage;
      const purge = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async (id: Types.ObjectId, scope: unknown) => {
        // Right before the cleanup a new-epoch session checkpoints and appends.
        await Page.collection.updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from([7]), yjsCheckpointAt: new Date() } });
        await append(page._id, 3);
        return original(id, scope);
      }) as never);
      try {
        await run(await Page.findById(page._id));
      } finally {
        purge.mockRestore();
      }
      const rows = await PageYjsUpdate().collection.find({ pageId: page._id }).toArray();
      expect(rows.map((row) => row.collabLifecycleVersion)).toEqual([3]);
      expect((await Page.collection.findOne({ _id: page._id })).yjsState).toBeTruthy();
    });

    test('a cleanup failure never fails the restore; a resumed restore cleans the same bounded scope and a second cleanup is a no-op', async () => {
      const page = await createTrashedPage('/restore-cmd/d8-resume');
      await Page.collection.updateOne({ _id: page._id }, { $set: { collabLifecycleVersion: 5 } });
      await append(page._id, 5);
      // The first delivery enters and crashes before its event; the resume re-reads the entered row.
      const operationId = nextOperationId();
      const fresh = await Page.findById(page._id);
      const input = { page: fresh, ...durableFor(fresh, Page.getRevertDeletedPageName(fresh.path), operationId) };
      await Page.collection.updateOne(
        { _id: page._id },
        {
          $set: { path: input.toPath, status: STATUS_RENAMING, historyTransition: { operationId, kind: 'restore' }, yjsState: null, yjsCheckpointAt: null },
          $inc: { collabLifecycleVersion: 1 },
        },
      );
      const scopes: unknown[] = [];
      const original = Page.purgeCollabLineage;
      const purge = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async (id: Types.ObjectId, scope: unknown) => {
        scopes.push(scope);
        return original(id, scope);
      }) as never);
      const first = await restorePageCommand(crowi, input);
      purge.mockRestore();
      expect(first.status).toBe('committed');
      expect(scopes).toEqual([{ previousEpoch: 5 }]);
      expect(await PageYjsUpdate().countDocuments({ pageId: page._id })).toBe(0);
      expect(await Page.purgeCollabLineage(page._id, { previousEpoch: 5 })).toBe('cleaned');
      const failing = jest.spyOn(PageYjsUpdate(), 'deleteMany').mockImplementation((() => ({ exec: async () => Promise.reject(new Error('down')) })) as never);
      expect(await Page.purgeCollabLineage(page._id, { previousEpoch: 5 })).toBe('cleanup-failed');
      failing.mockRestore();
      // The journal-only form never writes the Page.
      const before = await Page.collection.findOne({ _id: page._id });
      await Page.purgeCollabLineage(page._id, { previousEpoch: 99 });
      expect(await Page.collection.findOne({ _id: page._id })).toEqual(before);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 L-1 / L-2 / AC-7: the restore under the activation arm
// ---------------------------------------------------------------------------------------------

describe('restore under the activation arm (RFC-0026 L-1 / L-2)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const transitionModule = require('../transition') as typeof import('../transition');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, confirmationOf, planFor, randomTag, rawStub, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations', 'pointeroperationgates' as never);
    await resetNonRootPolicies();
  });

  const trashRaw = async (pageId: Types.ObjectId, path: string) => {
    await collectionOf('pages').updateOne({ _id: pageId }, { $set: { path: `/trash${path}`, status: 'deleted' } });
  };

  it('AC-7: a restored Page that is not an anchor takes the parent of its original path as it is now', async () => {
    const tag = randomTag();
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    const page = await readyPage(`/rj-${tag}/parent/a`, alice, { head: root });
    await trashRaw(page._id, `/rj-${tag}/parent/a`);
    // Since the trash, the parent became an anchor of its own: the restore lands under it.
    const parentId = newId();
    const parent = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: parentId });
    await collectionOf('pages').insertOne({
      _id: parentId,
      path: `/rj-${tag}/parent`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: parent._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    await armOn('model');
    const plan = await planFor({
      command: 'restore',
      actor: alice,
      pageId: page._id,
      oldPath: null,
      newPath: null,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(plan.rootTo).toBe(`/rj-${tag}/parent/a`);
    expect(plan.confirmation.scopeEffect?.digest).toBe(plan.previewToken);
    const outcome = await runHierarchyCommand({ command: 'restore', actor: alice, pageId: page._id, ...confirmationOf(plan) });
    expect(outcome.kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({
      path: `/rj-${tag}/parent/a`,
      status: 'published',
      effectiveAccessPolicyId: parent._id,
    });
    // The restored Page records that its own restore made it follow the new anchor.
    const followed = await collectionOf('pagehistoryevents' as never)
      .find({ page: page._id, kind: 'access_policy_changed' })
      .toArray();
    expect(followed.map((entry) => entry.payload)).toEqual([
      {
        action: 'follow',
        operationId: expect.any(String),
        cause: 'restore',
        causePageId: String(page._id),
        before: { source: 'root', bindings: expect.any(Array) },
        after: { source: 'ancestor', ancestorPageId: String(parentId), bindings: [{ principalType: 'user', principalId: String(alice._id), level: 'manage' }] },
      },
    ]);

    // Restoring needs the landing scope: bob, who cannot read or edit it, is refused and nothing moves.
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { path: `/trash/rj-${tag}/parent/a`, status: 'deleted' } });
    const refused = await runHierarchyCommand({ command: 'restore', actor: bob, pageId: page._id });
    expect(refused.kind).toBe('refused');
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/trash/rj-${tag}/parent/a` });
  });

  it('AC-7: a retained anchor keeps its own policy and takes back what inherits at its original place', async () => {
    const tag = randomTag();
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    const anchorId = newId();
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await collectionOf('pages').insertOne({
      _id: anchorId,
      path: `/trash/rj-${tag}/a`,
      status: 'deleted',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: own._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const newcomer = await readyPage(`/rj-${tag}/a/new`, alice, { head: root });
    await armOn('model');
    const plan = await planFor({
      command: 'restore',
      actor: alice,
      pageId: anchorId,
      oldPath: null,
      newPath: null,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(plan.effects.find((effect) => effect.kind === 'destination-absorption')?.visiblePageCount).toBe(1);
    expect((await runHierarchyCommand({ command: 'restore', actor: alice, pageId: anchorId, ...confirmationOf(plan) })).kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: anchorId })).toMatchObject({ path: `/rj-${tag}/a`, effectiveAccessPolicyId: own._id });
    expect(await collectionOf('pages').findOne({ _id: newcomer._id })).toMatchObject({ effectiveAccessPolicyId: own._id });
  });

  it('AC-7: removes only its own trash stub at the original path — a redirect into that path stays — and finishes after a stop past that removal', async () => {
    const tag = randomTag();
    const page = await readyPage(`/rj-${tag}/b`, alice);
    // /a was renamed to /b earlier: its redirect points at /b, and must survive /b's restore.
    const incoming = await rawStub(`/rj-${tag}/a`, `/rj-${tag}/b`, { creator: alice._id });
    await armOn('legacy');
    expect((await runHierarchyCommand({ command: 'trash', actor: alice, pageId: page._id })).kind).toBe('completed');
    const trashStub = await collectionOf('pages').findOne({ path: `/rj-${tag}/b` });
    expect(trashStub).toMatchObject({ redirectTo: `/trash/rj-${tag}/b` });

    // The restore stops right after it removed the stub, before the Page moved.
    jest.spyOn(transitionModule, 'enterJointTransition').mockRejectedValueOnce(new Error('stopped after the stub'));
    const key = hierarchy.hierarchyKey();
    await expect(runHierarchyCommand({ command: 'restore', actor: alice, pageId: page._id, idempotencyKey: key })).rejects.toThrow('stopped after the stub');
    expect(await collectionOf('pages').findOne({ _id: trashStub?._id })).toBeNull();
    const cleanup = await collectionOf('pagehistoryoperations').findOne({ command: 'hierarchy_stub_cleanup', page: trashStub?._id });
    expect(cleanup).toMatchObject({ jointProgress: { deleted: true } });

    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    expect((await runHierarchyCommand({ command: 'restore', actor: alice, pageId: page._id, idempotencyKey: key })).kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/rj-${tag}/b`, status: 'published', accessPolicyTransition: null });
    expect(await collectionOf('pages').findOne({ _id: incoming })).toMatchObject({ path: `/rj-${tag}/a`, redirectTo: `/rj-${tag}/b` });
  });
});
