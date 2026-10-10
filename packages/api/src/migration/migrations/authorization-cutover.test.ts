import mongoose, { type Types } from 'mongoose';
import { ALL_BOOT_STEPS } from 'src/crowi/boot-steps';
import { beginCutoverEvidence, enableActivationArm, readActivationAndCutover, readCutoverState } from 'src/models/authorization-activation-state';
import type { MigrationApplicationModel } from 'src/models/migration-application';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import * as reconcile from 'src/service/page-access/cutover-reconcile';
import * as backfill from 'src/service/page-access/legacy-access-backfill';
import { runCutoverRollback } from 'src/service/page-access/cutover-maintenance';
import { getCutoverSnapshot, setCutoverSnapshotForTests } from 'src/service/page-access/cutover-state';
import { clearCollections, collectionOf, hexOf, makeUser, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { ARM_IDS, CUTOVER_IDS, applyById, driveToFrozenEvidence, resetCutover } from 'src/test/cutover-fixtures';
import { crowi } from 'src/test/setup';

import { MigrationCliApi } from '../cli-api';
import { MigrationRunner } from '../runner';
import { authorizationBackfill, authorizationCompare, authorizationCutover, authorizationFreeze, authorizationPrepareCutover } from './authorization-cutover';
import { collabLifecycleVersion } from './collab-lifecycle-version';
import { allMigrations } from './index';
import { pageLikerSeenUsersToRelations } from './page-liker-seenusers-to-relations';
import { pageStatusDefault } from './page-status-default';
import { relocateReservedApiPaths } from './relocate-reserved-api-paths';

/**
 * The five cutover migrations and the maintenance migrations they run beside, driven the way an operator does: one id
 * at a time through the CLI facade, each stage checking its own prerequisites against the primary.
 */

const DEFINITIONS = [authorizationBackfill, authorizationCompare, authorizationFreeze, authorizationPrepareCutover, authorizationCutover];
const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;
const pages = () => collectionOf('pages');
const SUSPENDED = 3;
let seq = 0;
const nextPath = (label: string) => `/cutover-mig/${label}-${Date.now().toString(36)}-${seq++}`;

const insert = async (fields: Record<string, unknown>): Promise<Types.ObjectId> => {
  const _id = newId();
  await pages().insertOne({ path: nextPath('p'), redirectTo: null, status: 'published', ...fields, _id });
  return _id;
};
const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Record<string, unknown>;
const state = async () => (await readActivationAndCutover(crowi)).cutover;
const policyState = async () =>
  (await collectionOf('pageaccesspolicies').find({}).sort({ _id: 1 }).toArray()).map((row) => [String(row._id), row.headRevision, row.authorizationEpoch]);

async function resetWorld(): Promise<void> {
  await crowi.drainSideEffects();
  setPageWriteBoundaryMode(crowi, 'compatibility');
  await pages().deleteMany({});
  await resetNonRootPolicies();
  await clearCollections('userauthorizationstates', 'pagelinkclaims', 'rolememberships');
  await resetCutover(crowi);
  await loadActivationSnapshot(crowi);
}

/** Boot this process again the way a fresh server or CLI would: re-read the arms, then the cutover step. */
async function bootAs(mode: 'server' | 'cli'): Promise<void> {
  const steps = ALL_BOOT_STEPS.filter((step) => step.name === 'activationState' || step.name === 'cutoverState');
  for (const step of steps) await step.run(crowi, { mode } as never);
}

describe('migration/authorization-cutover', () => {
  let creator: { _id: Types.ObjectId };
  let member: { _id: Types.ObjectId };

  beforeEach(async () => {
    await resetWorld();
    creator = await makeUser(crowi);
    member = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setCutoverSnapshotForTests(crowi, null);
    await resetWorld();
    await MigrationApplication().deleteMany({ migrationId: { $in: DEFINITIONS.map((def) => def.id) } });
  });

  // Case: AC-2
  describe('frozen/arm=trueのbackfill pending/detectと全write前拒否、prepareはBを呼ばずRで判定、modelのno-op、各 pending/detect、bare apply、単独ID順序、dry-run、履歴applied後に差分が再発した re-applied', () => {
    it('defines five explicit-only blocking preflight migrations in the registry, in order', () => {
      expect(DEFINITIONS.map((def) => [def.id, def.order, def.layer, def.severity, def.fromVersion, def.toVersion, def.explicitOnly])).toEqual([
        ['authorization-backfill', 90, 'preflight', 'blocking', '2.1', '2.1', true],
        ['authorization-compare', 91, 'preflight', 'blocking', '2.1', '2.1', true],
        ['authorization-freeze', 92, 'preflight', 'blocking', '2.1', '2.1', true],
        ['authorization-prepare-cutover', 93, 'preflight', 'blocking', '2.1', '2.1', true],
        ['authorization-cutover', 103, 'preflight', 'blocking', '2.1', '2.1', true],
      ]);
      for (const def of DEFINITIONS) expect(allMigrations).toContain(def);
    });

    it('a bare apply, plan, status, detect and a dry-run write nothing, and each stage refuses to run out of order', async () => {
      const page = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      const api = new MigrationCliApi(crowi);
      const runner = new MigrationRunner(crowi);
      await api.apply({});
      await api.plan();
      await api.status();
      for (const def of DEFINITIONS) {
        await runner.isPending(def);
        await runner.detect(def);
      }
      await api.apply({ id: CUTOVER_IDS.backfill, dryRun: true });
      expect((await rowOf(page)).effectiveAccessPolicyId).toBeUndefined();
      expect(await collectionOf('authorizationactivationstates').countDocuments({ cutover: { $exists: true } })).toBe(0);

      expect(await runner.isPending(authorizationBackfill)).toBe(true);
      expect(await runner.isPending(authorizationCompare)).toBe(true);
      await expect(applyById(crowi, CUTOVER_IDS.freeze)).rejects.toMatchObject({ code: 'cutover-order-invalid' });
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-order-invalid' });
      await expect(applyById(crowi, CUTOVER_IDS.cutover)).rejects.toMatchObject({ code: 'cutover-order-invalid' });
      expect((await state()).mode).toBe('legacy');
    });

    it('applies the backfill again when a difference came back after its history said applied', async () => {
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      expect(await applyById(crowi, CUTOVER_IDS.backfill)).toBe('applied');
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(authorizationBackfill)).toBe(false);
      const late = await insert({ grant: 3, creator: creator._id, grantedUsers: [creator._id, member._id] });
      expect(await runner.isPending(authorizationBackfill)).toBe(true);
      expect(await applyById(crowi, CUTOVER_IDS.backfill)).toBe('re-applied');
      expect((await rowOf(late)).effectiveAccessPolicyId).toBeDefined();
      expect(await runner.isPending(authorizationBackfill)).toBe(false);
    });

    it('keeps the backfill pending and refusing before any write while frozen with the arm on, and the prepare decides by reconciliation alone', async () => {
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      await driveToFrozenEvidence(crowi);
      for (const arm of ['revision-staging', 'page-marker-producers', 'model-authority'] as const) await enableActivationArm(crowi, arm);
      const runner = new MigrationRunner(crowi);
      expect(await runner.isPending(authorizationBackfill)).toBe(true);
      expect((await runner.detect(authorizationBackfill))?.summary).toMatch(/^backfill-arm-enabled/);
      const written = jest.spyOn(backfill, 'runLegacyAccessBackfill');
      const before = await policyState();
      await expect(applyById(crowi, CUTOVER_IDS.backfill)).rejects.toMatchObject({ code: 'backfill-arm-enabled' });
      expect(written).not.toHaveBeenCalled();
      expect(await policyState()).toEqual(before);

      // The evidence lapses; the prepare re-records it from reconciliations without calling the backfill.
      const { cutover } = await readActivationAndCutover(crowi);
      await beginCutoverEvidence(crowi, { expectedVersion: cutover.version, runId: 'c'.repeat(32), startedAt: new Date() });
      expect(await runner.isPending(authorizationPrepareCutover)).toBe(true);
      const reconciled = jest.spyOn(reconcile, 'reconcileLegacyAccess');
      await applyById(crowi, CUTOVER_IDS.prepare);
      expect(written).not.toHaveBeenCalled();
      expect(reconciled).toHaveBeenCalledTimes(2);
      expect((await state()).evidence).toMatchObject({ complete: true, afterIndexZero: true });
    });

    it('is a no-op once the cutover is model: nothing is pending and a re-apply changes no policy', async () => {
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      await driveToFrozenEvidence(crowi);
      await applyById(crowi, ARM_IDS.revisionStaging);
      await applyById(crowi, ARM_IDS.pageMarkerProducers);
      await applyById(crowi, ARM_IDS.modelAuthority);
      await applyById(crowi, CUTOVER_IDS.cutover);
      const runner = new MigrationRunner(crowi);
      for (const def of DEFINITIONS) expect({ id: def.id, pending: await runner.isPending(def) }).toEqual({ id: def.id, pending: false });
      expect((await runner.detect(authorizationBackfill))?.summary).toMatch(/^migrated/);
      const before = await policyState();
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      for (const def of DEFINITIONS) await applyById(crowi, def.id);
      expect(await policyState()).toEqual(before);
      expect((await state()).mode).toBe('model');
    });
  });

  // Case: AC-22
  describe('status/collab欠損初期化、prepared/cancelled不変、relation完了前unset不可、captured CAS miss、relocate frozen/model拒否', () => {
    afterEach(() => {
      setPageWriteBoundaryMode(crowi, 'compatibility');
    });

    it('initializes a missing status and epoch through their sites with the view closed, leaving prepared and cancelled creations as they are', async () => {
      const legacy = await insert({ grant: 1 });
      await pages().updateOne({ _id: legacy }, { $unset: { status: '' } });
      const prepared = await insert({ grant: 1, status: null, creationReceipt: { state: 'prepared' } });
      const cancelled = await insert({ grant: 1, status: null, creationReceipt: { state: 'cancelled' } });
      const epochless = await insert({ grant: 1 });
      const epoch = await insert({ grant: 1, collabLifecycleVersion: 7 });
      setPageWriteBoundaryMode(crowi, 'closed');
      const runner = new MigrationRunner(crowi);
      expect((await runner.apply(pageStatusDefault)).result).toBe('applied');
      expect((await runner.apply(collabLifecycleVersion)).result).toBe('applied');
      expect((await rowOf(legacy)).status).toBe('published');
      expect((await rowOf(prepared)).status).toBeNull();
      expect((await rowOf(cancelled)).status).toBeNull();
      expect((await rowOf(epochless)).collabLifecycleVersion).toBe(0);
      expect((await rowOf(epoch)).collabLifecycleVersion).toBe(7);
    });

    it('never unsets the legacy relation arrays before the relations are in place, and a changed array is a captured compare-and-set miss', async () => {
      const page = await insert({ grant: 1, liker: [member._id], seenUsers: [member._id] });
      const copy = pageLikerSeenUsersToRelations.stages.find((stage) => stage.name === 'copy-relations');
      if (!copy) throw new Error('copy stage missing');
      jest.spyOn(copy, 'fn').mockResolvedValue({ name: 'copy-relations', transformed: 0 });
      setPageWriteBoundaryMode(crowi, 'closed');
      await expect(new MigrationRunner(crowi).apply(pageLikerSeenUsersToRelations)).rejects.toBeDefined();
      expect(await rowOf(page)).toMatchObject({ liker: [member._id], seenUsers: [member._id] });

      // The unset is pinned to the arrays it read: one that moved since matches nothing.
      const writer = acquirePageWriteSite('migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations');
      await pages().updateOne({ _id: page }, { $set: { liker: [member._id, creator._id] } });
      const missed = await writer.updateOne(
        crowi,
        { _id: page, liker: { $eq: [member._id] }, seenUsers: { $eq: [member._id] } },
        { $unset: { liker: '', seenUsers: '' } },
      );
      expect(missed.modifiedCount).toBe(0);
      expect((await rowOf(page)).liker).toEqual([member._id, creator._id]);
    });

    it('refuses the reserved-path relocation once the cutover is frozen or model, before any write', async () => {
      const api = await insert({ grant: 1, path: `/api/cutover-${newId().toHexString()}` });
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze]) await applyById(crowi, id);
      const runner = new MigrationRunner(crowi);
      await expect(runner.apply(relocateReservedApiPaths)).rejects.toMatchObject({ code: 'authorization-frozen' });
      expect(String((await rowOf(api)).path)).toMatch(/^\/api\//);
    });
  });

  // Case: AC-25
  describe('fresh install/既存DB、backfill→compare→freeze→prepare→arm→cutover→別Crowi boot、arm後/CAS ack喪失後再開、frozen/arm=trueのevidence失効はB呼出しゼロでR=0→I→R=0だけ再作成、R>0はprepare/cutover/server boot/rollbackを拒否し停止維持、model再適用がpolicy不変、freeze前の未確認manager/上限拒否、freeze後に失敗→arm前rollback→ACL整理/確認→B→compare再実行', () => {
    const allSteps = async () => {
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze, CUTOVER_IDS.prepare]) await applyById(crowi, id);
      for (const id of [ARM_IDS.revisionStaging, ARM_IDS.pageMarkerProducers, ARM_IDS.modelAuthority]) await applyById(crowi, id);
      await applyById(crowi, CUTOVER_IDS.cutover);
    };

    it('runs the whole chain on a fresh install and on an existing database, and a server boots under the model authority with the view closed', async () => {
      await allSteps();
      expect((await state()).mode).toBe('model');
      await bootAs('server');
      expect(getCutoverSnapshot(crowi).mode).toBe('model');

      await resetWorld();
      const owner = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      const restricted = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      await allSteps();
      await bootAs('server');
      expect((await rowOf(owner)).effectiveAccessPolicyId).toBeDefined();
      expect(
        ((await collectionOf('userauthorizationstates').findOne({ userId: member._id }))?.claims as { pageId: Types.ObjectId }[]).map((c) => String(c.pageId)),
      ).toEqual([String(restricted)]);
      const before = await policyState();
      for (const def of DEFINITIONS) await applyById(crowi, def.id);
      expect(await policyState()).toEqual(before);
    });

    it('resumes after the arm was written and after a lost answer of the cutover compare-and-set', async () => {
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze, CUTOVER_IDS.prepare]) await applyById(crowi, id);
      for (const id of [ARM_IDS.revisionStaging, ARM_IDS.pageMarkerProducers, ARM_IDS.modelAuthority]) await applyById(crowi, id);
      // Stopped here: a server refuses to start, the CLI resumes.
      await expect(bootAs('server')).rejects.toMatchObject({ code: 'cutover-maintenance-required' });
      await bootAs('cli');
      // The cutover's answer is lost after it landed; the next run reads the reached version and succeeds.
      const real = MigrationRunner.prototype.apply;
      let lost = true;
      jest.spyOn(MigrationRunner.prototype, 'apply').mockImplementation(async function (this: MigrationRunner, def) {
        const outcome = await real.call(this, def);
        if (lost && def.id === CUTOVER_IDS.cutover) {
          lost = false;
          throw new Error('connection reset');
        }
        return outcome;
      });
      await expect(applyById(crowi, CUTOVER_IDS.cutover)).rejects.toThrow('connection reset');
      expect(await applyById(crowi, CUTOVER_IDS.cutover)).toBeDefined();
      expect((await readCutoverState(crowi)).mode).toBe('model');
      await bootAs('server');
    });

    it('re-records lapsed evidence with the arm on only when the reconciliation is clean, and keeps the maintenance stopped otherwise', async () => {
      const owner = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze, CUTOVER_IDS.prepare]) await applyById(crowi, id);
      for (const id of [ARM_IDS.revisionStaging, ARM_IDS.pageMarkerProducers, ARM_IDS.modelAuthority]) await applyById(crowi, id);
      const { cutover } = await readActivationAndCutover(crowi);
      await beginCutoverEvidence(crowi, { expectedVersion: cutover.version, runId: 'd'.repeat(32), startedAt: new Date() });

      // R > 0: an ACL changed after the evidence. The prepare, the cutover, a server boot and the rollback all refuse.
      await pages().updateOne({ _id: owner }, { $set: { grantedUsers: [creator._id, member._id] } });
      const backfilled = jest.spyOn(backfill, 'runLegacyAccessBackfill');
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      await expect(applyById(crowi, CUTOVER_IDS.cutover)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      await expect(bootAs('server')).rejects.toMatchObject({ code: 'cutover-maintenance-required' });
      await expect(runCutoverRollback(crowi, { expectedVersion: (await state()).version })).rejects.toBeDefined();
      expect((await state()).mode).toBe('frozen');
      expect(backfilled).not.toHaveBeenCalled();

      // R = 0 again (the ACL restored from the backup): the prepare re-records the evidence without the backfill.
      await pages().updateOne({ _id: owner }, { $set: { grantedUsers: [creator._id] } });
      await applyById(crowi, CUTOVER_IDS.prepare);
      expect(backfilled).not.toHaveBeenCalled();
      expect((await state()).evidence).toMatchObject({ complete: true });
      await applyById(crowi, CUTOVER_IDS.cutover);
      expect((await state()).mode).toBe('model');
    });

    it('refuses the freeze on an unconfirmed manager-less Page or an over-cap ACL, and after a rollback converges once the operator fixed the ACL', async () => {
      const gone = await makeUser(crowi, { status: SUSPENDED });
      const managerless = await insert({ grant: 4, creator: gone._id, grantedUsers: [gone._id] });
      // The first stop cannot even start the compare while the Page is unconfirmed.
      await expect(applyById(crowi, CUTOVER_IDS.backfill)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      const [entry] = (await backfill.listBackfillConfirmations(crowi, { cursor: null, simulatedAnchors: new Map() })).items;
      expect(entry).toMatchObject({ pageId: hexOf(managerless), reason: 'no-actionable-manager' });
      await backfill.runLegacyAccessBackfill(crowi, [entry]);
      await applyById(crowi, CUTOVER_IDS.compare);

      // A new over-cap ACL appears while comparing: the freeze refuses and nothing moves.
      const many = Array.from({ length: 257 }, () => newId());
      const overCap = await insert({ grant: 3, creator: creator._id, grantedUsers: [creator._id, ...many] });
      await expect(applyById(crowi, CUTOVER_IDS.freeze)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      expect((await state()).mode).toBe('compare');

      // Back to legacy before the arm, fix the ACL, and the backfill and compare run again.
      const rolled = await runCutoverRollback(crowi, { expectedVersion: (await state()).version });
      expect(rolled.mode).toBe('legacy');
      expect((await state()).evidence).toBeNull();
      await pages().updateOne({ _id: overCap }, { $set: { grantedUsers: [creator._id] } });
      await applyById(crowi, CUTOVER_IDS.backfill);
      await applyById(crowi, CUTOVER_IDS.compare);
      await applyById(crowi, CUTOVER_IDS.freeze);
      expect((await state()).mode).toBe('frozen');
      const head = await readCurrentPolicy(crowi, (await rowOf(overCap)).effectiveAccessPolicyId as Types.ObjectId);
      expect(head).not.toBeNull();
    });

    it('blocks the backfill and the freeze on a non-public `/` by its id, and runs once the operator makes `/` public', async () => {
      const top = await insert({ path: '/', grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      await expect(applyById(crowi, CUTOVER_IDS.backfill)).rejects.toMatchObject({
        code: 'cutover-not-ready',
        detail: { reason: 'backfill-incomplete', ids: expect.arrayContaining([`top-page-not-public:${hexOf(top)}`]) },
      });
      expect((await rowOf(top)).effectiveAccessPolicyId).toBeUndefined();

      await pages().updateOne({ _id: top }, { $set: { grant: 1 } });
      await applyById(crowi, CUTOVER_IDS.backfill);
      await applyById(crowi, CUTOVER_IDS.compare);

      // A `/` turned non-public behind the API while comparing: the freeze refuses on it.
      await pages().updateOne({ _id: top }, { $set: { grant: 2 } });
      await expect(applyById(crowi, CUTOVER_IDS.freeze)).rejects.toMatchObject({
        code: 'cutover-not-ready',
        detail: { reason: 'freeze-blocked', ids: expect.arrayContaining([`top-page-not-public:${hexOf(top)}`]) },
      });
      expect((await state()).mode).toBe('compare');
    });
  });

  // Case: AC-26
  describe('owner/driver例外をfailed MigrationApplicationへsanitizedで保存', () => {
    it('records a failed application with a fixed code only, never the raw error of an owner or a driver', async () => {
      const secret = 'mongodb://root:hunter2@db.internal/crowi path=/secret/page user=alice role=Finance';
      jest.spyOn(reconcile, 'reconcileLegacyAccess').mockRejectedValue(new Error(secret));
      await expect(applyById(crowi, CUTOVER_IDS.compare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      const failed = await MigrationApplication().latestFor(CUTOVER_IDS.compare);
      expect(failed?.result).toBe('failed');
      expect(String(failed?.error)).toMatch(/cutover-not-ready/);
      expect(JSON.stringify(failed)).not.toMatch(/hunter2|secret|alice|Finance/);

      jest.restoreAllMocks();
      await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      jest.spyOn(backfill, 'runLegacyAccessBackfill').mockRejectedValue(Object.assign(new Error(secret), { code: 13 }));
      await expect(applyById(crowi, CUTOVER_IDS.backfill)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      const backfillFailed = await MigrationApplication().latestFor(CUTOVER_IDS.backfill);
      expect(JSON.stringify(backfillFailed)).not.toMatch(/hunter2|secret|alice|Finance/);
      expect(mongoose.connection.readyState).toBe(1);
    });
  });
});
