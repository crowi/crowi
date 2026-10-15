import { Types } from 'mongoose';
import { STATUS_DELETED, STATUS_PUBLISHED, STATUS_RENAMING } from 'src/models/page';
import { deletePageRowAfterPrepareRevision } from 'src/test/authorization-fixtures';
import { crowi, Fixture } from 'src/test/setup';
import { resumeTrashCommand, trashPageCommand } from './trash';
import { pushRevisionForTest } from 'src/test/page-write-helpers';

/**
 * RFC-0021 Phase 2c-2a — soft delete as a command (AC-1..AC-7).
 *
 * The HTTP-level criteria live against the handler; this file pins the
 * command's own behaviour, and in particular the ordering the legacy delete
 * documented and this one has to preserve.
 */
describe('service/page-history/commands/trash (RFC-0021 Phase 2c-2a)', () => {
  let Page;
  let Revision;
  let Share;
  let PageHistoryEvent;
  let user;
  let opSeq = 0;

  beforeAll(async () => {
    Page = crowi.model('Page');
    Revision = crowi.model('Revision');
    Share = crowi.model('Share');
    PageHistoryEvent = crowi.model('PageHistoryEvent');

    const [testUser] = await Fixture.generate('User', [{ name: 'Trash Tester', username: 'trash-tester', email: 'trash-tester@example.com' }]);
    user = testUser;
  });

  const nextOperationId = () => `trash-op-${opSeq++}`;

  async function createReadyPage(path: string) {
    const page = await Page.create({
      path,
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
    return Page.findById(page._id);
  }

  /** The durable input the operation record holds. A resume must reuse it verbatim — the page has already moved by then. */
  const durableFor = (page, operationId: string) => ({
    fromPath: page.path,
    toPath: Page.getDeletedPageName(page.path),
    fromStatus: page.status ?? null,
    fromStatusPresent: page.status != null,
    operationId,
    actor: user._id,
    user,
    source: 'web' as const,
  });

  const run = (page, operationId = nextOperationId()) => trashPageCommand(crowi, { page, ...durableFor(page, operationId) });

  describe('AC-1/AC-2: the page moves to /trash/ and records one event', () => {
    test('it settles as deleted with a page_trashed carrying both paths', async () => {
      const page = await createReadyPage('/trash-cmd/ac1');
      const outcome = await run(page);

      expect(outcome.status).toBe('committed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/trash/trash-cmd/ac1');
      expect(raw.status).toBe(STATUS_DELETED);
      expect(raw.historyTransition).toBeNull();

      const events = await PageHistoryEvent.find({ page: page._id, kind: 'page_trashed' }).lean();
      expect(events).toHaveLength(1);
      expect(events[0].payload).toEqual({ fromPath: '/trash-cmd/ac1', toPath: '/trash/trash-cmd/ac1' });
    });
  });

  describe('AC-3: a redirect stub is left at the vacated path', () => {
    test('links to the deleted page keep resolving', async () => {
      const page = await createReadyPage('/trash-cmd/ac3');
      const outcome = await run(page);

      expect(outcome.redirectCreated).toBe(true);
      const stub = await Page.findOne({ path: '/trash-cmd/ac3' });
      expect(stub?.redirectTo).toBe('/trash/trash-cmd/ac3');
    });
  });

  describe('AC-4: the collab side is torn down', () => {
    test('the reload prompt and the lineage purge run before anything that can throw', async () => {
      const page = await createReadyPage('/trash-cmd/ac4');
      const order: string[] = [];
      const invalidateSpy = jest.spyOn(Page, 'invalidateLiveCollabDoc').mockImplementation((() => {
        order.push('invalidate');
      }) as never);
      const purgeSpy = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async () => {
        order.push('purge');
      }) as never);
      const shareSpy = jest.spyOn(Share, 'deleteByPageId').mockImplementation((async () => {
        order.push('share');
        return null;
      }) as never);

      try {
        await run(page);
      } finally {
        invalidateSpy.mockRestore();
        purgeSpy.mockRestore();
        shareSpy.mockRestore();
      }

      // The legacy delete documented why: anything after these two can throw,
      // and a prompt that never fired leaves an editor attached to a page the
      // user just deleted, while an unpurged yjsState keeps the deleted
      // content readable from the append log.
      expect(order).toEqual(['invalidate', 'purge', 'share']);
    });

    test('the share link stops working', async () => {
      const page = await createReadyPage('/trash-cmd/ac4-share');
      await Share.create({ uuid: `share-${page._id}`, page: page._id, creator: user._id });
      expect(await Share.countDocuments({ page: page._id, status: Share.STATUS_ACTIVE })).toBe(1);

      await run(page);

      // `deleteByPageId` retires the share rather than removing the row, so
      // the assertion is on it no longer being active.
      expect(await Share.countDocuments({ page: page._id, status: Share.STATUS_ACTIVE })).toBe(0);
    });
  });

  describe('AC-5/AC-6: a stalled trash stays resumable', () => {
    test('AC-5: a failed leaving CAS keeps the page mid-move with its claim', async () => {
      const page = await createReadyPage('/trash-cmd/ac5');
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });

      const outcome = await run(page);

      expect(outcome.status).toBe('incomplete');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_RENAMING);
      expect(raw.path).toBe('/trash/trash-cmd/ac5');
      expect(raw.historyTransition).not.toBeNull();
    });

    test('AC-6: resuming re-runs the teardown, so a share left behind by an interrupted run is still removed', async () => {
      const page = await createReadyPage('/trash-cmd/ac6');
      await Share.create({ uuid: `share-${page._id}`, page: page._id, creator: user._id });
      const operationId = nextOperationId();

      // Interrupt after the lineage purge and before the share cleanup.
      const durable = durableFor(page, operationId);
      const shareSpy = jest.spyOn(Share, 'deleteByPageId').mockImplementationOnce((() => {
        throw new Error('interrupted');
      }) as never);
      await expect(trashPageCommand(crowi, { page, ...durable })).rejects.toThrow('interrupted');
      shareSpy.mockRestore();

      expect(await Share.countDocuments({ page: page._id, status: Share.STATUS_ACTIVE })).toBe(1);

      const resumed = await trashPageCommand(crowi, { page: await Page.findById(page._id), ...durable });

      expect(resumed.status).toBe('committed');
      expect(await Share.countDocuments({ page: page._id, status: Share.STATUS_ACTIVE })).toBe(0);
      expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_trashed' })).toBe(1);
    });
  });

  describe('AC-7: the repair sweep can finish a stalled trash', () => {
    test('already-settled is resumed only when the operation event exists', async () => {
      const page = await createReadyPage('/trash-cmd/evidence-source');
      const operationId = nextOperationId();
      const toPath = '/trash/trash-cmd/evidence-source';
      await Page.updateOne({ _id: page._id }, { $set: { path: toPath, status: STATUS_DELETED } });
      const operation = {
        page: page._id,
        fromPath: page.path,
        toPath,
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        toStatus: STATUS_DELETED,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'trash',
      } as never;

      expect(await resumeTrashCommand(crowi, operation)).toBe('blocked');
      await PageHistoryEvent.create({
        page: page._id,
        sequence: 99,
        kind: 'page_trashed',
        actor: user._id,
        occurredAt: new Date(),
        operationId,
        source: 'web',
        payload: { fromPath: page.path, toPath },
      });
      expect(await resumeTrashCommand(crowi, operation)).toBe('resumed');
    });

    test('resumeTrashCommand lands it and leaves exactly one event', async () => {
      const page = await createReadyPage('/trash-cmd/ac7');
      const operationId = nextOperationId();
      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: { entryId: new Types.ObjectId(), type: 'page_event' } } });
      expect((await run(page, operationId)).status).toBe('incomplete');

      await Page.updateOne({ _id: page._id }, { $set: { pendingHistoryEntry: null } });
      const action = await resumeTrashCommand(crowi, {
        page: page._id,
        fromPath: '/trash-cmd/ac7',
        toPath: '/trash/trash-cmd/ac7',
        fromStatus: STATUS_PUBLISHED,
        fromStatusPresent: true,
        operationId,
        actor: user._id,
        source: 'web',
        command: 'trash',
      } as never);

      expect(action).toBe('resumed');
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.status).toBe(STATUS_DELETED);
      expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_trashed' })).toBe(1);
    });
  });

  describe('a redirect stub that cannot be written (RFC-0026 phase 1)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('swallows a redirect stub target missing error after soft delete', async () => {
      const page = await createReadyPage('/trash-cmd/stub-target-missing');
      deletePageRowAfterPrepareRevision(crowi, (stub) => stub.path === '/trash-cmd/stub-target-missing');

      // The soft delete lands and is reported as landed; the missing stub does not reach the caller.
      const outcome = await run(page);
      expect(outcome.status).toBe('committed');
      expect(outcome).toMatchObject({ redirectCreated: false });
      const raw = await Page.collection.findOne({ _id: page._id });
      expect(raw.path).toBe('/trash/trash-cmd/stub-target-missing');
      expect(raw.status).toBe(STATUS_DELETED);
      expect(await Page.countDocuments({ path: '/trash-cmd/stub-target-missing' })).toBe(0);
      expect(await PageHistoryEvent.countDocuments({ page: page._id, kind: 'page_trashed' })).toBe(1);
    });
  });

  describe('D-8: arm off trashのenter CASがreset、afterEnterのcleanupはenteredEpoch−1以下だけ、resume-ownでも同じepochを使う', () => {
    const PageYjsUpdate = () => crowi.model('PageYjsUpdate');

    test('the entering CAS drops the checkpoint with the epoch advance, and the cleanup is bounded by the entered epoch', async () => {
      const page = await createReadyPage('/trash-cmd/d8-reset');
      await Page.collection.updateOne({ _id: page._id }, { $set: { yjsState: Buffer.from([1]), yjsCheckpointAt: new Date(), collabLifecycleVersion: 6 } });
      await PageYjsUpdate().collection.insertOne({ pageId: page._id, payload: Buffer.from([6]), createdAt: new Date(), collabLifecycleVersion: 6 });
      const original = Page.purgeCollabLineage;
      const seen: unknown[] = [];
      const purge = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async (id: Types.ObjectId, scope: unknown) => {
        const raw = await Page.collection.findOne({ _id: page._id });
        seen.push({ epoch: raw.collabLifecycleVersion, yjsState: raw.yjsState ?? null, scope });
        // A new-epoch append lands right before the cleanup: it must survive.
        await PageYjsUpdate().collection.insertOne({ pageId: page._id, payload: Buffer.from([7]), createdAt: new Date(), collabLifecycleVersion: 7 });
        return original(id, scope);
      }) as never);
      try {
        expect((await run(await Page.findById(page._id))).status).toBe('committed');
      } finally {
        purge.mockRestore();
      }
      expect(seen).toEqual([{ epoch: 7, yjsState: null, scope: { previousEpoch: 6 } }]);
      expect((await PageYjsUpdate().collection.find({ pageId: page._id }).toArray()).map((row) => row.collabLifecycleVersion)).toEqual([7]);
    });

    test('a resumed trash re-reads the entered row and uses the same epoch', async () => {
      const page = await createReadyPage('/trash-cmd/d8-resume');
      await Page.collection.updateOne({ _id: page._id }, { $set: { collabLifecycleVersion: 2 } });
      const operationId = nextOperationId();
      const durable = durableFor(await Page.findById(page._id), operationId);
      const scopes: unknown[] = [];
      const original = Page.purgeCollabLineage;
      const purge = jest.spyOn(Page, 'purgeCollabLineage').mockImplementation((async (id: Types.ObjectId, scope: unknown) => {
        scopes.push(scope);
        return original(id, scope);
      }) as never);
      const shareSpy = jest.spyOn(Share, 'deleteByPageId').mockImplementationOnce((() => {
        throw new Error('interrupted');
      }) as never);
      await expect(trashPageCommand(crowi, { page, ...durable })).rejects.toThrow('interrupted');
      shareSpy.mockRestore();
      const resumed = await trashPageCommand(crowi, { page: await Page.findById(page._id), ...durable });
      purge.mockRestore();
      expect(resumed.status).toBe('committed');
      expect(scopes).toEqual([{ previousEpoch: 2 }, { previousEpoch: 2 }]);
      expect((await Page.collection.findOne({ _id: page._id })).collabLifecycleVersion).toBe(3);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// RFC-0026 L-1 / AC-5 / AC-7: the trash under the activation arm
// ---------------------------------------------------------------------------------------------

describe('trash under the activation arm (RFC-0026 L-1)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policyModel = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } = fixtures;
  const { armOff, armOn, confirmationOf, planFor, randomTag, rawStub, readyPage, runHierarchyCommand } = hierarchy;

  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations', 'pageyjsupdates', 'pointeroperationgates' as never);
    await resetNonRootPolicies();
  });

  it('AC-5: resets the Y.Doc and moves the epoch to base + 1 in one lifecycle-owner write, removing only the captured epoch rows', async () => {
    const tag = randomTag();
    const page = await readyPage(`/tj-${tag}/a`, alice);
    await collectionOf('pages').updateOne(
      { _id: page._id },
      { $set: { yjsState: Buffer.from('state'), yjsCheckpointAt: new Date(), collabLifecycleVersion: 4 } },
    );
    // One row of the captured epoch and one already appended under the next: only the first goes.
    await collectionOf('pageyjsupdates').insertMany([
      { pageId: page._id, payload: Buffer.from('old'), createdAt: new Date(), collabLifecycleVersion: 4 },
      { pageId: page._id, payload: Buffer.from('older'), createdAt: new Date() },
      { pageId: page._id, payload: Buffer.from('new'), createdAt: new Date(), collabLifecycleVersion: 5 },
    ]);
    await armOn('legacy');
    const outcome = await runHierarchyCommand({ command: 'trash', actor: alice, pageId: page._id });
    expect(outcome.kind).toBe('completed');
    const row = await collectionOf('pages').findOne({ _id: page._id });
    expect(row).toMatchObject({ path: `/trash/tj-${tag}/a`, status: 'deleted', yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: 5 });
    const left = await collectionOf('pageyjsupdates').find({ pageId: page._id }).toArray();
    expect(left.map((update) => update.collabLifecycleVersion)).toEqual([5]);
    // Legacy authority: the moved Page ends with no pointer, governed by the path it was trashed from.
    expect(row).toMatchObject({ effectiveAccessPolicyId: null, authorizationPath: `/tj-${tag}/a` });
  });

  it('AC-7: keeps the pointer and authorization path of a trashed anchor, re-points what it governed at the source, and leaves an existing stub alone', async () => {
    const tag = randomTag();
    const root = await policyModel.readPolicyByScope(crowi, { kind: 'root' });
    const anchorId = newId();
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await collectionOf('pages').insertOne({
      _id: anchorId,
      path: `/tj-${tag}/a`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: own._id,
      accessGeneration: 1,
      creator: alice._id,
      authorizationPath: `/tj-${tag}/a`,
    });
    const child = await readyPage(`/tj-${tag}/a/child`, alice, { head: own });
    const keptStub = await rawStub(`/tj-${tag}/old-link`, `/tj-${tag}/a`, { head: own, creator: alice._id });
    await armOn('model');
    const plan = await planFor({
      command: 'trash',
      actor: alice,
      pageId: anchorId,
      oldPath: null,
      newPath: null,
      includeDescendants: false,
      createRedirect: true,
      strategy: null,
    });
    expect(plan.effects.find((effect) => effect.kind === 'source-remainder')?.visiblePageCount).toBe(1);
    const outcome = await runHierarchyCommand({ command: 'trash', actor: alice, pageId: anchorId, ...confirmationOf(plan) });
    expect(outcome.kind).toBe('completed');
    expect(await collectionOf('pages').findOne({ _id: anchorId })).toMatchObject({
      path: `/trash/tj-${tag}/a`,
      status: 'deleted',
      effectiveAccessPolicyId: own._id,
      authorizationPath: `/tj-${tag}/a`,
      accessPolicyTransition: null,
    });
    expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/tj-${tag}/a/child`, effectiveAccessPolicyId: root?._id });
    // The Page left behind now follows the root, and its history says the trashed anchor was why; the trashed anchor
    // keeps its own pointer and records no policy entry.
    const followed = await collectionOf('pagehistoryevents' as never)
      .find({ page: child._id, kind: 'access_policy_changed' })
      .toArray();
    expect(followed.map((entry) => entry.payload)).toEqual([
      {
        action: 'follow',
        operationId: expect.any(String),
        cause: 'trash',
        causePageId: String(anchorId),
        before: {
          source: 'ancestor',
          ancestorPageId: String(anchorId),
          bindings: [{ principalType: 'user', principalId: String(alice._id), level: 'manage' }],
        },
        after: { source: 'root', bindings: expect.any(Array) },
      },
    ]);
    expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: anchorId, kind: 'access_policy_changed' })).toBe(0);
    expect(await collectionOf('pages').findOne({ _id: keptStub })).toMatchObject({ effectiveAccessPolicyId: own._id, redirectTo: `/tj-${tag}/a` });
    // The stub the trash leaves starts from the source's original pointer and authorization path.
    expect(await collectionOf('pages').findOne({ path: `/tj-${tag}/a` })).toMatchObject({
      redirectTo: `/trash/tj-${tag}/a`,
      effectiveAccessPolicyId: own._id,
      authorizationPath: `/tj-${tag}/a`,
    });
  });
});
