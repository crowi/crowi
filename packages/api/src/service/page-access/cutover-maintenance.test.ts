import type { SearchDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { readActivationAndCutover } from 'src/models/authorization-activation-state';
import { readPageSearchWork } from 'src/models/page-search-work';
import { acquirePointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { authorizationPrepareCutover } from 'src/migration/migrations/authorization-cutover';
import { inspectHeldPageSearchWork, openSearchMaintenanceContext, repairPageSearchWork, requestPageSearchSync } from 'src/service/page-search-work';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, clearCollections, collectionOf, makeUser, newId, pageUnder, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { applyById, CUTOVER_IDS, resetCutover } from 'src/test/cutover-fixtures';
import { readyPage, randomTag } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { cancelCutoverCreation, openCutoverMaintenanceRuntime, runCutoverMaintenanceSweep } from './cutover-maintenance';
import { checkCutoverReadiness, inspectCutoverPending } from './cutover-reconcile';
import { CutoverError } from './cutover-state';
import { CreationNotPublishedError } from './hierarchy-creation';
import * as invalidation from './realtime-invalidation';

/**
 * P and I-4: what a stopped maintenance resolves before the authority changes — held search work, prepared creations,
 * unfinished history and authorization work — through the owners that started it, and the CLI runtime those owners
 * need. Nothing here takes over a live lease or resumes a creation for its author.
 */

const pages = () => collectionOf('pages');

async function resetWorld(): Promise<void> {
  await crowi.drainSideEffects();
  await pages().deleteMany({});
  await clearCollections('userauthorizationstates', 'pagelinkclaims', 'authorizationoperations');
  await collectionOf('pagesearchworks' as never).deleteMany({});
  await collectionOf('pagehistoryoperations' as never).deleteMany({});
  await resetNonRootPolicies();
  await resetCutover(crowi);
  await resetArmsForTest();
}

const failingDriver = (): SearchDriver =>
  ({
    isIndexingAvailable: async () => true,
    index: async () => {
      throw new Error('socket hang up: https://elastic:changeme@search.internal');
    },
    remove: async () => undefined,
  }) as unknown as SearchDriver;

const workingDriver = (): SearchDriver => ({ isIndexingAvailable: async () => true, index: async () => undefined, remove: async () => undefined }) as never;

describe('cutover maintenance', () => {
  let actor: { _id: Types.ObjectId };

  beforeEach(async () => {
    await resetWorld();
    actor = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    crowi.authorizationInvalidation = null;
    await resetWorld();
  });

  // Case: AC-19
  describe('driver rejectでもowner保持、排出/隔離未完ならblock、fresh sync ACKと捕捉ticket、alias/config変更はprepare再実行', () => {
    it('keeps the owner of a write the driver rejected, blocks the prepare, and releases it only on a fresh acknowledged sync of the captured ticket', async () => {
      const page = await readyPage(`/maint-${randomTag()}/held`, actor);
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze]) await applyById(crowi, id);
      expect(await requestPageSearchSync(crowi, page._id, failingDriver())).toMatchObject({ kind: 'blocked' });
      const [held] = await inspectHeldPageSearchWork(crowi);
      expect(held).toMatchObject({ pageId: String(page._id) });
      expect(JSON.stringify(held)).not.toContain('changeme');
      expect((await inspectCutoverPending(crowi)).counts['held-search-work']).toBe(1);

      // Without the maintenance context (no drain or isolation proven), nothing is released.
      expect(await repairPageSearchWork(crowi, { context: { isolation: 'drained' } })).toEqual({ kind: 'refused', reason: 'maintenance-required' });
      expect(await inspectHeldPageSearchWork(crowi)).toHaveLength(1);

      // The final stop refuses to record evidence while the work is held.
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-maintenance-required' });

      // A fresh sync that the driver acknowledges completes exactly the captured ticket and releases its owner.
      jest.spyOn(crowi, 'getSearcher').mockReturnValue(workingDriver());
      const repaired = await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
      expect(repaired).toEqual({ kind: 'repaired', acknowledged: [String(page._id)], failed: [] });
      const row = await readPageSearchWork(crowi, page._id);
      expect(row?.ownerToken ?? null).toBeNull();
      expect(row?.completed).toBeGreaterThanOrEqual(held.ticket);
      expect((await inspectCutoverPending(crowi)).counts['held-search-work']).toBe(0);
      await applyById(crowi, CUTOVER_IDS.prepare);
      expect((await readActivationAndCutover(crowi)).cutover.evidence).toMatchObject({ complete: true });
    });

    it('treats a search backend changed after the evidence as a new prepare: readiness refuses and the prepare is pending again', async () => {
      await readyPage(`/maint-${randomTag()}/page`, actor);
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze, CUTOVER_IDS.prepare]) await applyById(crowi, id);
      const recorded = (await readActivationAndCutover(crowi)).cutover.evidence;
      expect(await checkCutoverReadiness(crowi)).toBe(true);
      expect(await authorizationPrepareCutover.isPending({ crowi } as never)).toBe(false);

      // Another CLI run switched the backend: a different driver now answers the barrier.
      const real = crowi.getPlugins();
      const changed = recorded?.index?.kind === 'none' ? { driverName: 'mongo', plugin: '@crowi/plugin-search-mongo' } : null;
      const driver = changed ? ({ supportsAuthorizationFilter: true } as unknown as SearchDriver) : null;
      jest.spyOn(crowi, 'getPlugins').mockReturnValue({
        ...real,
        search: { ...real.search, list: () => (changed ? [changed] : []), get: () => driver ?? undefined } as never,
        active: { ...real.active, search: driver },
      });
      expect(await checkCutoverReadiness(crowi)).toBe(false);
      expect(await authorizationPrepareCutover.isPending({ crowi } as never)).toBe(true);
      await applyById(crowi, CUTOVER_IDS.prepare);
      const fresh = (await readActivationAndCutover(crowi)).cutover.evidence;
      expect(fresh?.runId).not.toBe(recorded?.runId);
      expect(fresh?.index?.kind).not.toBe(recorded?.index?.kind);
      expect(await checkCutoverReadiness(crowi)).toBe(true);
    });
  });

  // Case: AC-24
  describe('両owner種別のreceipt、history/authorization/creation/cleanup cursor、scopechangedはprepared保持、元actor再認可、明示cancel後tombstone、published取消拒否、CLI runtimeのRedis未準備はpending/ACK後完了/shutdown', () => {
    async function createPending(path: string, actorId: Types.ObjectId): Promise<Types.ObjectId> {
      const holder = newId();
      const acquired = await acquirePointerOperationGate(crowi, { operationId: holder });
      if (acquired.kind !== 'acquired') throw new Error('gate busy');
      try {
        const user = await crowi.model('User').findById(actorId);
        await crowi.model('Page').createPage(path, 'body', user as never, { creation: { kind: 'user', actorId } });
        throw new Error('expected a pending creation');
      } catch (err) {
        if (!(err instanceof CreationNotPublishedError)) throw err;
        return err.pageId;
      } finally {
        await releasePointerOperationGate(crowi, { operationId: holder, epoch: acquired.epoch });
      }
    }

    it('opens the CLI runtime only when it is ready, refuses the sweep and the cancel without it, and shuts it down on close', async () => {
      await expect(runCutoverMaintenanceSweep(crowi)).rejects.toMatchObject({ code: 'cutover-maintenance-required' });
      await expect(cancelCutoverCreation(crowi, String(newId()))).rejects.toMatchObject({ code: 'cutover-maintenance-required' });

      const realCreate = invalidation.createAuthorizationInvalidationRuntime;
      let shutdowns = 0;
      jest.spyOn(invalidation, 'createAuthorizationInvalidationRuntime').mockImplementationOnce((c, options) => {
        const runtime = realCreate(c, options);
        return Object.assign(Object.create(runtime), {
          start: async () => {
            throw new Error('redis connect refused');
          },
          shutdown: async () => {
            shutdowns += 1;
            await runtime.shutdown();
          },
          register: runtime.register.bind(runtime),
        });
      });
      const thrown = await openCutoverMaintenanceRuntime(crowi).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(CutoverError);
      expect(thrown).toMatchObject({ code: 'cutover-maintenance-required' });
      expect(shutdowns).toBe(1);
      expect(crowi.authorizationInvalidation).toBeFalsy();

      const opened = await openCutoverMaintenanceRuntime(crowi);
      expect(crowi.authorizationInvalidation?.ready).toBe(true);
      const report = await runCutoverMaintenanceSweep(crowi);
      expect(report).toMatchObject({ complete: true, next: null, codes: [] });
      await opened.close();
      expect(crowi.authorizationInvalidation).toBeNull();
    });

    it('resumes a creation for its still-authorized author, keeps a scope-changed or refused one prepared, and counts unfinished history work', async () => {
      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const other = await makeUser(crowi);
      const resumable = await createPending(`/maint-${randomTag()}/resumable`, actor._id);
      const refused = await createPending(`/maint-${randomTag()}/refused`, other._id);
      await collectionOf('users').updateOne({ _id: other._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
      const tag = randomTag();
      const scoped = await createPending(`/maint-${tag}/scope/child`, actor._id);
      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('user', actor._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(head, { _id: anchorId, path: `/maint-${tag}/scope` });
      await collectionOf('pagehistoryoperations' as never).insertOne({ _id: newId(), result: null, kind: 'rename', createdAt: new Date() });

      const runtime = await openCutoverMaintenanceRuntime(crowi);
      try {
        const report = await runCutoverMaintenanceSweep(crowi);
        expect((await pages().findOne({ _id: resumable }))?.creationReceipt?.state).toBe('published');
        for (const id of [refused, scoped]) expect((await pages().findOne({ _id: id }))?.creationReceipt?.state).toBe('prepared');
        expect(report.complete).toBe(false);
        expect(report.codes).toEqual(expect.arrayContaining(['pending:pending-creation', 'pending:history-operation']));
        expect(report.pending.counts['pending-creation']).toBe(2);
        expect(report.pending.counts['history-operation']).toBe(1);
      } finally {
        await runtime.close();
      }
    });

    it('cancels only the named prepared creation, leaves its tombstone, replays the cancel and refuses a published one', async () => {
      await enableArmsForTest('page-marker-producers');
      const pending = await createPending(`/maint-${randomTag()}/cancel`, actor._id);
      const published = await crowi
        .model('Page')
        .createPage(`/maint-${randomTag()}/published`, 'body', (await crowi.model('User').findById(actor._id)) as never, {
          creation: { kind: 'user', actorId: actor._id },
        });
      const runtime = await openCutoverMaintenanceRuntime(crowi);
      try {
        await expect(cancelCutoverCreation(crowi, 'not-an-id')).rejects.toMatchObject({ code: 'cutover-order-invalid' });
        expect(await cancelCutoverCreation(crowi, String(pending))).toMatchObject({ outcome: 'cancelled', replay: false });
        const row = await pages().findOne({ _id: pending });
        expect(row?.creationReceipt?.state).toBe('cancelled');
        expect(row?.accessPolicyTransition).not.toBeNull();
        expect(await cancelCutoverCreation(crowi, String(pending))).toMatchObject({ outcome: 'cancelled', replay: true });
        expect(await cancelCutoverCreation(crowi, String(published._id))).toEqual({ outcome: 'published', pageId: String(published._id) });
        expect((await pages().findOne({ _id: published._id }))?.creationReceipt?.state).toBe('published');
        expect((await inspectCutoverPending(crowi)).counts['pending-creation']).toBe(0);
      } finally {
        await runtime.close();
      }
    });
  });
});
