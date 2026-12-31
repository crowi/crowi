import type { BatchMoveEntry, RecoveryRepairCommand } from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import * as auditModel from 'src/models/authorization-audit-event';
import { readAuthorizationOperationPrimary, terminalize } from 'src/models/authorization-operation';
import * as batchModel from 'src/models/batch-move';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModel from 'src/models/pointer-operation-gate';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { authorizePagesRead } from 'src/service/page-authorization-read';
import * as deletionModule from 'src/service/page-history/deletion';
import * as transitionModule from 'src/service/page-history/transition';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { armOn, loadUser, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as captureModule from './access-change-capture';
import { createAdminAuthorizationDispatcher, readRepairAuditDescriptor } from './admin-operations';
import { writePageAccessPolicyCommand } from './anchor-ops';
import * as anchorResolverModule from './anchor-resolver';
import type { AuthorizationOperationPorts } from './authorization-operations';
import * as operationsModule from './authorization-operations';
import { executeBatchMoveCommand } from './batch-move-operations';
import { planBatchMove } from './batch-move-planner';
import * as hierarchyModule from './hierarchy-operations';
import * as jointModule from './joint-hierarchy';
import * as pageTransitionModule from './page-transition';
import { setPageAccessTransition } from './page-transition';
import * as repairModule from './recovery-repair';
import {
  openRecoveryMaintenance,
  previewMaintenanceRecoveryRepair,
  resumeMaintenanceRecoveryRepair,
  runMaintenanceRecoveryRepair,
} from './recovery-repair-maintenance';
import * as repairPageModule from './recovery-repair-page';

/**
 * The stopped-maintenance entry (D-9): every operation kind has a way to end — resumed from its evidence, or closed as
 * unproven without inventing a success or a failure — and every refusal leaves the state as it was until the
 * metadata it needs is restored. Search work an owner could not prove is never released by time.
 */

const operations = () => collectionOf('authorizationoperations');
const pages = () => collectionOf('pages');
const audits = () => collectionOf('authorizationauditevents');
const gates = () => collectionOf('pointeroperationgates' as never);

let keySeq = 0;
const nextKey = () => `maint-${Date.now()}-${keySeq++}`;
const capability = () => {
  const opened = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
  if (!opened) throw new Error('capability');
  return opened;
};
const ports: Partial<AuthorizationOperationPorts> = { invalidationPublisher: async () => undefined };
const dispatcher = () => createAdminAuthorizationDispatcher(crowi, ports);
const oid = (hex: string) => new Types.ObjectId(hex);

let admin: { _id: Types.ObjectId };

async function makeAdmin(): Promise<{ _id: Types.ObjectId }> {
  const user = await makeUser(crowi);
  await collectionOf('users').updateOne({ _id: user._id }, { $set: { admin: true } });
  return user;
}

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root');
  return root;
}

async function apply(command: RecoveryRepairCommand, key = nextKey()) {
  const preview = await repairModule.previewRecoveryRepair(crowi, command);
  return runMaintenanceRecoveryRepair(
    crowi,
    { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() },
    { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
    capability(),
  );
}

const resultOf = (outcome: Awaited<ReturnType<typeof apply>>) => {
  if (outcome.kind !== 'result') throw new Error(`expected a result, got ${JSON.stringify(outcome)}`);
  return outcome.result;
};

/** A pending operation row, flagged for a person, with an expired lease. */
async function stuck(kind: string, command: string, intent: Record<string, unknown>, progress: Record<string, unknown> = {}) {
  const id = newId();
  await operations().insertOne({
    _id: id,
    kind,
    state: 'pending',
    actorKey: hexOf(admin._id),
    command,
    idempotencyKey: `stuck-${hexOf(id)}`,
    requestFingerprint: 'e'.repeat(64),
    intent,
    progress: { firstDurableStep: true, recovery: 'required', recoveryCode: 'corrupt-evidence', ...progress },
    result: null,
    lease: { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' },
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
  });
  return id;
}

const adminAudit = (kind: string, target: Record<string, string>) => ({
  at: new Date().toISOString(),
  actorId: hexOf(admin._id),
  kind,
  target,
  outcome: 'succeeded',
});

const closeOf = async (target: Types.ObjectId) => resultOf(await apply({ kind: 'close-unproven-operation', operationId: hexOf(target) }));

const expectClosedUnproven = async (target: Types.ObjectId, repairOperationId: string) =>
  expect(await readAuthorizationOperationPrimary(crowi, target)).toMatchObject({
    state: 'failed',
    result: { kind: 'failed', failure: { kind: 'conflict', code: 'repair-closed-unproven' }, repairOperationId },
  });

beforeEach(async () => {
  admin = await makeAdmin();
});

const CLEARED = [
  'pages',
  'authorizationoperations',
  'authorizationauditevents',
  'userauthorizationstates',
  'rolememberships',
  'roleexternalkeywritestates' as never,
  'pagesearchworks' as never,
  'pointeroperationgates' as never,
] as const;

afterEach(async () => {
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
  await clearCollections(...CLEARED);
  await resetNonRootPolicies();
});

describe('maintenance recovery repair', () => {
  describe('generation advanced/behind、policy-missing/chain hole/cycle、external-key uncertain、role-delete破損、unknown、Y子残務を表D-7で網羅', () => {
    it('closes every kind whose outcome cannot be proven, converging only its own relations and reservations', async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi, `m-role-${hexOf(newId()).slice(-6)}`);
      // Membership: the actor moved two generations on (advanced) or is behind what the operation expected.
      await collectionOf('userauthorizationstates').insertOne({ userId: user._id, generation: 5, roleIds: [role], claims: [], roleIdsReceipt: null } as never);
      const membership = (expectedGeneration: number) => ({
        membership: { action: 'add', userId: hexOf(user._id), roleId: hexOf(role), expectedGeneration, nextRoleIds: [hexOf(role)] },
        audit: adminAudit('membership.add', { roleId: hexOf(role), userId: hexOf(user._id) }),
        invalidation: { kind: 'actor', userId: hexOf(user._id) },
      });
      const advanced = await stuck('membership-change', 'admin.roles.members.add', membership(3), { recoveryCode: 'actor-generation-advanced' });
      const behind = await stuck('membership-change', 'admin.roles.members.add', membership(9), { recoveryCode: 'actor-generation-behind' });
      // A policy edit whose policy is gone, or whose chain has a hole.
      const policyEdit = (policyId: Types.ObjectId) => ({
        policy: { policyId: hexOf(policyId), policyRevision: hexOf(newId()), expectedHeadRevision: hexOf(newId()) },
        bindings: [{ principalType: 'user', principalId: hexOf(admin._id), level: 'manage' }],
        confirmation: { destructive: false },
        audit: adminAudit('root-policy.replace', { policyId: hexOf(policyId) }),
        invalidation: { kind: 'policy', policyId: hexOf(policyId) },
      });
      const missingPolicy = await stuck('policy-edit', 'admin.access.root-policy.replace', policyEdit(newId()), { recoveryCode: 'policy-missing' });
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
      const hole = await stuck('policy-edit', 'admin.access.root-policy.replace', policyEdit(head._id), { recoveryCode: 'missing-predecessor' });
      // A Role external key write whose issue may or may not have landed.
      const pair = { provider: 'idp', externalId: `ext-${hexOf(newId()).slice(-6)}` };
      const keyWrite = await stuck(
        'role-write',
        'admin.roles.external-keys.set',
        {
          roleWrite: { action: 'external-key.set', roleId: hexOf(role), pair },
          audit: { ...adminAudit('external-key.set', { roleId: hexOf(role), provider: 'idp' }) },
          invalidation: { kind: 'role', roleId: hexOf(role) },
        },
        { recoveryCode: 'external-key-write-uncertain' },
      );
      await collectionOf('roleexternalkeywritestates' as never).insertOne({
        provider: pair.provider,
        externalId: pair.externalId,
        operationId: keyWrite,
        phase: 'issuing',
      } as never);
      // A Role deletion whose evidence is broken, and an operation of a kind this build does not know.
      const deletion = await stuck('role-delete', 'admin.roles.delete', {
        roleId: hexOf(role),
        audit: adminAudit('role.delete', { roleId: hexOf(role) }),
        invalidation: { kind: 'role', roleId: hexOf(role) },
      });
      const unknown = await stuck('a-future-kind', 'future.command', { anything: true });
      const policyHeadBefore = await readCurrentPolicy(crowi, head._id);
      const actorBefore = await readUserAuthorizationState(crowi, user._id);

      for (const target of [advanced, behind, missingPolicy, hole, keyWrite, deletion, unknown]) {
        const closed = await closeOf(target);
        expect({ target: hexOf(target), closed }).toMatchObject({
          target: hexOf(target),
          closed: { outcome: 'repaired', resolution: 'closed-unproven', targetOperationId: hexOf(target) },
        });
        await expectClosedUnproven(target, closed.operationId);
        // No success and no audit of the closed operation is invented.
        expect(await audits().countDocuments({ operationId: hexOf(target) })).toBe(0);
      }
      // The current state is kept: the head, the actor's set, the issuing receipt and the Role.
      expect(await readCurrentPolicy(crowi, head._id)).toEqual(policyHeadBefore);
      expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual(actorBefore.roleIds);
      expect(await collectionOf('roleexternalkeywritestates' as never).findOne({ operationId: keyWrite })).toMatchObject({ phase: 'issuing' });
      expect(await collectionOf('roles').findOne({ _id: role })).toMatchObject({ status: 'active' });
      expect(await collectionOf('rolememberships').findOne({ userId: user._id, roleId: role, present: true })).toBeTruthy();
    });

    it('never closes a repair or an operation that still owns markers or the gate', async () => {
      const repair = await stuck('recovery-repair', 'recovery.resume-operation', {
        repair: {},
        audit: null,
        invalidation: { kind: 'page', pageId: hexOf(newId()) },
      });
      expect(await repairModule.previewRecoveryRepair(crowi, { kind: 'close-unproven-operation', operationId: hexOf(repair) })).toMatchObject({
        executable: false,
        code: 'REPAIR_MAINTENANCE_REQUIRED',
      });
      const pageId = await pageUnder(await rootHead(), { path: `/m-mark-${hexOf(newId()).slice(-8)}` });
      const marked = await stuck('page-transition', 'test.lifecycle', {
        transition: { kind: 'lifecycle', status: 'deprecated', targetDigest: 'd'.repeat(64), region: { kind: 'pages', pageIds: [hexOf(pageId)] } },
        audit: null,
        invalidation: { kind: 'page', pageId: hexOf(pageId) },
      });
      await setPageAccessTransition(crowi, { operationId: marked, kind: 'lifecycle', targetDigest: 'd'.repeat(64), pageId });
      expect(await repairModule.previewRecoveryRepair(crowi, { kind: 'close-unproven-operation', operationId: hexOf(marked) })).toMatchObject({
        executable: false,
        code: 'REPAIR_CHILD_PENDING',
      });
      const holder = await stuck('page-transition', 'pages.access.policy.put', { audit: null, invalidation: { kind: 'page', pageId: hexOf(pageId) } });
      await gateModel.acquirePointerOperationGate(crowi, { operationId: holder });
      expect(await repairModule.previewRecoveryRepair(crowi, { kind: 'close-unproven-operation', operationId: hexOf(holder) })).toMatchObject({
        executable: false,
        code: 'REPAIR_CHILD_PENDING',
      });
    });
  });

  describe('未知Xのaudit欠損/null/未知descriptor/既存行ありで残資源解決後closed-unproven、元監査不変・Y監査必須、Y監査ACK喪失再送、known descriptor欠損は拒否', () => {
    it('closes an unknown operation whatever its audit looks like, leaves its row alone, and always writes its own audit', async () => {
      const shapes: Record<string, unknown>[] = [{}, { audit: null }, { audit: { weird: 'descriptor' } }, { audit: { weird: 'descriptor' } }];
      for (const [index, intent] of shapes.entries()) {
        const unknown = await stuck('a-future-kind', 'future.command', intent);
        if (index === 3)
          await auditModel.appendAuthorizationAuditEvent(crowi, {
            operationId: hexOf(unknown),
            at: new Date(),
            actorId: newId(),
            kind: 'role.create',
            target: {},
            outcome: 'succeeded',
          });
        const rowBefore = await audits().findOne({ operationId: hexOf(unknown) });
        const closed = await closeOf(unknown);
        await expectClosedUnproven(unknown, closed.operationId);
        expect(await audits().findOne({ operationId: hexOf(unknown) })).toEqual(rowBefore);
        expect(await auditModel.readAuthorizationAuditEventByOperationId(crowi, closed.operationId)).toMatchObject({
          kind: 'recovery.repair',
          outcome: 'succeeded',
          detail: 'close-unproven-operation',
          target: { operationId: unknown },
        });
      }
    });

    it('resends a repair whose own audit answer was lost, and converges on the one row', async () => {
      const unknown = await stuck('a-future-kind', 'future.command', {});
      const real = auditModel.appendAuthorizationAuditEvent;
      jest.spyOn(auditModel, 'appendAuthorizationAuditEvent').mockImplementationOnce(async (c, entry) => {
        await real(c, entry);
        throw new Error('answer lost');
      });
      const key = nextKey();
      const first = await apply({ kind: 'close-unproven-operation', operationId: hexOf(unknown) }, key);
      // The row landed but the answer did not: the comparison against the stored row finishes it.
      const repairId = oid(resultOf(first).operationId);
      const stored = await readAuthorizationOperationPrimary(crowi, repairId);
      if (stored?.state === 'pending') {
        await expireLease(operations(), repairId);
        const again = await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repairId, capability());
        expect(again).toMatchObject({ kind: 'result', result: { outcome: 'repaired', resolution: 'closed-unproven' } });
      }
      expect(await audits().countDocuments({ operationId: hexOf(repairId) })).toBe(1);
    });

    it("refuses to append for a known operation whose descriptor is not its owner's own", async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi, `m-desc-${hexOf(newId()).slice(-6)}`);
      const known = await stuck('membership-change', 'admin.roles.members.add', {
        membership: { action: 'add', userId: hexOf(user._id), roleId: hexOf(role), expectedGeneration: 0, nextRoleIds: [hexOf(role)] },
        audit: adminAudit('membership.add', { roleId: hexOf(role), userId: hexOf(user._id) }),
        invalidation: { kind: 'actor', userId: hexOf(user._id) },
      });
      const operation = await readAuthorizationOperationPrimary(crowi, known);
      if (!operation) throw new Error('setup');
      const begun = await operationsModule.beginAuthorizationOperation(crowi, {
        kind: 'recovery-repair',
        actorKey: hexOf(admin._id),
        command: 'recovery.resume-operation',
        idempotencyKey: nextKey(),
        requestFingerprint: 'b'.repeat(64),
        intent: { repair: {}, audit: null, invalidation: { kind: 'page-transition-operation', operationId: hexOf(known) } },
        owner: 'desc-test',
      });
      if (begun.kind !== 'created') throw new Error('setup');
      const repair = operationsModule.createOperationHandle(crowi, begun.operation, begun.token);
      const repairDispatch = repairModule.repairDispatchFor(repair, {
        capability: capability(),
        dispatcher: dispatcher(),
        readAuditDescriptor: readRepairAuditDescriptor,
      });
      const target = operationsModule.createOperationHandle(crowi, operation, 't');
      const forged = { ...(operation.intent as { audit: Record<string, unknown> }).audit, kind: 'membership.remove' };
      expect(await repairDispatch.ensureAudit(target, forged)).toBe('pending');
      expect(repair.progress).toMatchObject({ repairPendingCode: 'REPAIR_EVIDENCE_UNPROVEN' });
      expect(await audits().countDocuments({ operationId: hexOf(known) })).toBe(0);
    });
  });

  describe('malformed非marker field/保持根拠不明/foreign Revision/creation/child/残gateで拒否、復元後再開', () => {
    it('refuses each case without writing, and runs once the metadata it needs is restored', async () => {
      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const root = await rootHead();
      const orphan = async (fields: Record<string, unknown> = {}) => {
        const pageId = await pageUnder(root, { path: `/m-ref-${hexOf(newId()).slice(-10)}`, ...fields });
        const operationId = newId();
        const set = await setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
        // A Page another process holds (a history move) gets its stray marker written straight, as a crash would leave it.
        if (set.kind !== 'set')
          await pages().updateOne(
            { _id: pageId },
            {
              $set: {
                accessPolicyTransition: { operationId, kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: { sourceGeneration: 0, path: '/x' } },
                accessGeneration: 1,
              },
            },
          );
        return { pageId, operationId };
      };
      const adopt = (target: { pageId: Types.ObjectId; operationId: Types.ObjectId }): RecoveryRepairCommand => ({
        kind: 'adopt-marker',
        pageId: hexOf(target.pageId),
        operationId: hexOf(target.operationId),
        targetPolicyId: hexOf(root._id),
      });

      // A non-marker field that cannot be read: restore first.
      const malformed = await orphan();
      await pages().updateOne({ _id: malformed.pageId }, { $set: { grant: 99 } });
      const before = await pages().findOne({ _id: malformed.pageId });
      expect(await repairModule.previewRecoveryRepair(crowi, adopt(malformed))).toMatchObject({ executable: false, code: 'RESTORE_METADATA_REQUIRED' });
      // The preview carries no expected values to confirm: no apply can even be formed from it, and nothing begins.
      expect((await apply(adopt(malformed))).kind).not.toBe('result');
      expect(await operations().countDocuments({ kind: 'recovery-repair' })).toBe(0);
      expect(await pages().findOne({ _id: malformed.pageId })).toEqual(before);
      // Restored from a backup: the same command now runs.
      await pages().updateOne({ _id: malformed.pageId }, { $set: { grant: 1 } });
      expect(resultOf(await apply(adopt(malformed)))).toMatchObject({ outcome: 'repaired' });

      // A trashed Page whose retained pointer has no known owner, a foreign Revision, a pending history move.
      const trashed = await orphan({ status: 'deleted' });
      const foreignRevision = newId();
      await collectionOf('revisions' as never).insertOne({ _id: foreignRevision, page: newId(), body: 'x', format: 'markdown' } as never);
      const foreign = await orphan({ revision: foreignRevision });
      const moving = await orphan({ historyTransition: { kind: 'rename' } });
      for (const [target, code] of [
        [trashed, 'RESTORE_METADATA_REQUIRED'],
        [foreign, 'RESTORE_METADATA_REQUIRED'],
        [moving, 'REPAIR_CHILD_PENDING'],
      ] as const) {
        expect(await repairModule.previewRecoveryRepair(crowi, adopt(target))).toMatchObject({ executable: false, code });
      }
      // The gate held by an unrelated operation is never taken over.
      const free = await orphan();
      await gateModel.acquirePointerOperationGate(crowi, { operationId: newId() });
      expect(await repairModule.previewRecoveryRepair(crowi, adopt(free))).toMatchObject({ executable: false, code: 'REPAIR_BUSY' });
      expect(await operations().countDocuments({ kind: 'recovery-repair', state: 'pending' })).toBe(0);
      await collectionOf('revisions' as never).deleteMany({});
    });
  });

  describe('held search token/ticketは時間で解放しない、leaf 8専用repair後strictを再実行', () => {
    type FailingDriver = SearchDriver & { fail: boolean };
    const failingDriver = (): FailingDriver => {
      const driver: FailingDriver = {
        fail: true,
        async index() {
          if (driver.fail) throw Object.assign(new Error('connect failed'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
        },
        async remove() {
          if (driver.fail) throw Object.assign(new Error('connect failed'), { code: 'SEARCH_INDEX_REMOVE_FAILED' });
        },
        async query() {
          return { total: 0, hits: [] };
        },
      };
      return driver;
    };
    async function withDriver<T>(driver: SearchDriver, fn: () => Promise<T>): Promise<T> {
      if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
      const original = crowi.pluginRegistries.active.search;
      crowi.pluginRegistries.active.search = driver;
      try {
        return await fn();
      } finally {
        crowi.pluginRegistries.active.search = original;
      }
    }

    it('keeps the markers while the search work is held, whatever time passes, and finishes after the dedicated repair', async () => {
      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const root = await rootHead();
      const base = `/m-held-${hexOf(newId()).slice(-10)}`;
      const anchor = await pageUnder(root, { path: base, creator: admin._id });
      const member = await pageUnder(root, { path: `${base}/a` });
      const driver = failingDriver();
      const key = nextKey();
      await withDriver(driver, () =>
        writePageAccessPolicyCommand(crowi, {
          pageId: anchor,
          actorId: admin._id,
          idempotencyKey: key,
          dispatcher: dispatcher(),
          source: 'web',
          action: {
            kind: 'put',
            bindings: [binding('user', admin._id, 'manage')],
            expectedRevision: null,
            expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision as string },
          },
        }),
      );
      const install = await operations().findOne({ idempotencyKey: key });
      if (!install?.lease) throw new Error('setup: pending');
      await terminalize(crowi, { id: install._id, token: install.lease.token, result: { kind: 'applied' } });
      driver.fail = false;
      const command: RecoveryRepairCommand = { kind: 'repair-marker', pageId: hexOf(member), operationId: hexOf(install._id) };
      const repairKey = nextKey();
      const held = await withDriver(driver, () => apply(command, repairKey));
      expect(resultOf(held)).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
      // Time passing releases nothing: the held work is still the owner's, and the markers stay.
      await collectionOf('pagesearchworks' as never).updateMany({}, { $set: { updatedAt: new Date(0) } });
      await expireLease(operations(), oid(resultOf(held).operationId));
      const still = await withDriver(driver, () => apply(command, repairKey));
      expect(resultOf(still)).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': install._id })).toBe(2);
      // The dedicated maintenance repair of the search work, then the same repair finishes.
      await withDriver(driver, async () => {
        const repaired = await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
        expect(repaired.kind).toBe('repaired');
      });
      await expireLease(operations(), oid(resultOf(held).operationId));
      const done = await withDriver(driver, () => apply(command, repairKey));
      expect(resultOf(done)).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': install._id })).toBe(0);
    });
  });

  describe('the widening confirmation across a preview, an apply and a resume', () => {
    /** A Page below an anchor, with a narrower policy of its own and no pointer: the anchor above would widen it. */
    async function ownNarrow() {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const anchorId = newId();
      const upper = [binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')];
      const above = await publishPolicy(crowi, upper, { kind: 'page', anchorPageId: anchorId });
      const base = `/saved-${hexOf(newId()).slice(-10)}`;
      await pageUnder(above, { _id: anchorId, path: base });
      const pageId = newId();
      const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: pageId });
      await pageUnder(own, { _id: pageId, path: `${base}/p` });
      await pages().updateOne({ _id: pageId }, { $unset: { effectiveAccessPolicyId: '' } });
      return { pageId, above, upper, own };
    }
    async function orphanMarker(pageId: Types.ObjectId) {
      const operationId = newId();
      const set = await setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
      if (set.kind !== 'set') throw new Error(`setup: marker ${set.kind}`);
      return operationId;
    }
    const commandFor = async (kind: 'repoint-page' | 'adopt-marker', pageId: Types.ObjectId, targetPolicyId: Types.ObjectId): Promise<RecoveryRepairCommand> =>
      kind === 'repoint-page'
        ? { kind, pageId: hexOf(pageId), targetPolicyId: hexOf(targetPolicyId) }
        : { kind, pageId: hexOf(pageId), operationId: hexOf(await orphanMarker(pageId)), targetPolicyId: hexOf(targetPolicyId) };

    it('refuses an apply whose access changed since the preview', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await enableArmsForTest('page-marker-producers');
      const { pageId, above, upper } = await ownNarrow();
      const followed = await publishPolicy(crowi, upper);
      await pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: followed._id } });
      const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(above._id) };
      const preview = await repairModule.previewRecoveryRepair(crowi, command);
      expect(preview.expected.access).toBe('not-wider');
      // What the Page follows can no longer be compared, so the same target may now widen.
      await collectionOf('pageaccessgrants').deleteMany({ policyId: followed._id });
      expect(
        await runMaintenanceRecoveryRepair(
          crowi,
          { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() },
          { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
          capability(),
        ),
      ).toEqual({ kind: 'refused', code: 'REPAIR_PREVIEW_STALE' });
      expect(await operations().countDocuments()).toBe(0);
    });

    it('counts readers for a preview and reads no user to apply', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await enableArmsForTest('page-marker-producers');
      for (const kind of ['repoint-page', 'adopt-marker'] as const) {
        await gates().deleteMany({});
        const { pageId, own } = await ownNarrow();
        const command = await commandFor(kind, pageId, own._id);
        const counting = jest.spyOn(captureModule, 'captureActiveUsers');
        const preview = await previewMaintenanceRecoveryRepair(crowi, command);
        if ('kind' in preview) throw new Error('setup: invalid command');
        expect(preview.targets?.map((target) => target.readers?.total)).toEqual([1, 2]);
        expect(counting).toHaveBeenCalled();
        counting.mockClear();
        const applied = await runMaintenanceRecoveryRepair(
          crowi,
          { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() },
          { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
          capability(),
        );
        expect(resultOf(applied)).toMatchObject({ outcome: 'repaired' });
        expect(counting).not.toHaveBeenCalled();
        counting.mockRestore();
      }
    });

    it.each([
      ['repoint-page', 'before'],
      ['repoint-page', 'after'],
      ['adopt-marker', 'before'],
      ['adopt-marker', 'after'],
    ] as const)('resumes a %s stored without its access, stopped %s its child or receipt', async (kind, stage) => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await enableArmsForTest('page-marker-producers');
      for (const direction of ['not-wider', 'may-widen'] as const) {
        await gates().deleteMany({});
        const { pageId, above, own } = await ownNarrow();
        const target = direction === 'may-widen' ? above : own;
        const command = await commandFor(kind, pageId, target._id);
        const preview = await repairModule.previewRecoveryRepair(crowi, command);
        expect(preview.expected.access).toBe(direction);
        if (stage === 'before') {
          if (kind === 'repoint-page') jest.spyOn(repairPageModule, 'repointSinglePage').mockRejectedValueOnce(new Error('stopped'));
          else jest.spyOn(anchorResolverModule, 'resolveRepairTarget').mockRejectedValueOnce(new Error('stopped'));
        } else if (kind === 'repoint-page') {
          jest.spyOn(pageTransitionModule, 'setPageAccessTransition').mockRejectedValueOnce(new Error('stopped'));
        } else {
          jest.spyOn(pageTransitionModule, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
        }
        const key = nextKey();
        await expect(
          runMaintenanceRecoveryRepair(
            crowi,
            { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() },
            {
              command,
              expected: preview.expected,
              confirmationDigest: preview.confirmationDigest,
              confirm: true,
              ...(direction === 'may-widen' ? { acknowledgeWiden: true as const } : {}),
            },
            capability(),
          ),
        ).rejects.toThrow('stopped');
        jest.restoreAllMocks();
        const repair = await operations().findOne({ kind: 'recovery-repair', idempotencyKey: key });
        if (!repair) throw new Error('setup: no repair');
        await operations().updateOne({ _id: repair._id }, { $unset: { 'intent.repair.expected.access': '' } });
        for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
        const before = await pages().findOne({ _id: pageId });

        const resumed = resultOf(await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repair._id, capability()));
        if (stage === 'before' && direction === 'may-widen') {
          expect({ direction, resumed }).toMatchObject({ direction, resumed: { outcome: 'failed', partial: false } });
          expect(await pages().findOne({ _id: pageId })).toEqual(before);
        } else {
          expect({ direction, resumed }).toMatchObject({ direction, resumed: { outcome: 'repaired' } });
          expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: target._id, accessPolicyTransition: null });
        }
      }
    });
  });
});

describe('closing a stopped batch move where its Pages are (AC-19 / AC-20 / AC-23)', () => {
  let owner: { _id: Types.ObjectId };
  let tag: string;
  const BATCH_CLEARED = ['pagehistoryoperations', 'batch_move_pages' as never, 'batch_move_entries' as never, 'pagehistoryevents' as never] as const;

  beforeAll(async () => {
    await batchModel.ensureBatchMoveIndexes(crowi);
    owner = await makeUser(crowi);
  });

  beforeEach(async () => {
    tag = `/bmr-${randomTag()}`;
    await armOn('model');
  });

  afterEach(async () => {
    await clearCollections(...BATCH_CLEARED);
  });

  const under = (path: string) => `${tag}${path}`;
  const move = (from: string, to: string, extra: Partial<BatchMoveEntry> = {}): BatchMoveEntry => ({ from_path: under(from), to_path: under(to), ...extra });
  const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Record<string, any>;
  const batchKey = () => `batch-maint-${Date.now().toString(36)}-${keySeq++}`;

  const decide = async (ids: readonly Types.ObjectId[], actorId: Types.ObjectId) => {
    const snapshots = [];
    for (const id of ids) {
      const evidence = await loadRawPageVersionEvidence(crowi, id);
      if (!evidence) throw new Error('page gone');
      snapshots.push(snapshotOfEvidence(evidence));
    }
    return [...(await authorizePagesRead(crowi, snapshots, actorId, 'read', { lifecycle: 'any' })).values()];
  };

  type StopPoint = { module: object; name: string; call: number; when: 'before' | 'after' };

  /** Run a batch that dies at the `call`th call of `name`, then flag it for a person as a stopped one is. */
  async function stopped(moves: BatchMoveEntry[], point: StopPoint) {
    const actor = await loadUser(owner._id);
    const planned = await planBatchMove(crowi, { actor, moves });
    if (!planned.ok || !planned.plan.previewToken) throw new Error(JSON.stringify(planned));
    const target = point.module as Record<string, (...args: unknown[]) => unknown>;
    const original = target[point.name];
    let calls = 0;
    jest.spyOn(target, point.name).mockImplementation((async (...args: unknown[]) => {
      if (calls++ !== point.call) return original(...args);
      if (point.when === 'after') await original(...args);
      throw new Error('crash');
    }) as never);
    const key = batchKey();
    await expect(
      executeBatchMoveCommand(crowi, { actor, moves, previewToken: planned.plan.previewToken, idempotencyKey: key, source: 'web', dispatcher: dispatcher() }),
    ).rejects.toThrow('crash');
    jest.restoreAllMocks();
    const operation = (await operations().findOne({ idempotencyKey: key })) as Record<string, any>;
    await operations().updateOne(
      { _id: operation._id },
      { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'marker-source-mismatch', 'lease.until': new Date(Date.now() - 1000) } },
    );
    return operation._id as Types.ObjectId;
  }

  async function standard() {
    const head = await rootHead();
    const make = (path: string) => readyPage(under(path), owner, { head });
    const a = await make('/a');
    const d = await make('/d');
    const f = await make('/f');
    const h = await make('/h');
    const firstStub = await rawStub(under('/g'), under('/gone'), { head });
    const secondStub = await rawStub(under('/i'), under('/gone'), { head });
    const moves = [move('/a', '/b'), move('/d', '/e', { create_redirect: true }), move('/f', '/g'), move('/h', '/i')];
    return { ids: [a._id, d._id, f._id, h._id], moves, firstStub, secondStub, finals: [under('/b'), under('/e'), under('/g'), under('/i')] };
  }

  /** Written by a move but never cleared here: a later case must not start from what an earlier repair made of them. */
  const MOVE_EFFECTS = ['revisions' as never, 'watchers' as never, 'backlinks' as never] as const;

  type Stopped = { s: Awaited<ReturnType<typeof standard>>; target: Types.ObjectId };
  const kept = new Map<string, Stopped & { tag: string; rows: (() => Promise<unknown>)[] }>();

  /**
   * The standard batch, stopped at `point`. The run happens once per point: later cases get a copy of the rows it left,
   * under the tag it was made with.
   */
  async function standardStopped(point: StopPoint): Promise<Stopped> {
    const key = `${point.name}/${point.call}/${point.when}`;
    const before = kept.get(key);
    if (before) {
      tag = before.tag;
      await Promise.all(before.rows.map((putBack) => putBack()));
      return before;
    }
    const s = await standard();
    const target = await stopped(s.moves, point);
    const rows = await Promise.all(
      [...CLEARED, ...BATCH_CLEARED, ...MOVE_EFFECTS].map(async (name) => {
        const docs = await collectionOf(name).find({}).toArray();
        return async () => {
          if (docs.length === 0) return;
          await collectionOf(name).deleteMany({ _id: { $in: docs.map((doc) => doc._id) } });
          await collectionOf(name).insertMany(docs);
        };
      }),
    );
    kept.set(key, { s, target, tag, rows });
    return { s, target };
  }

  const froms = () => [under('/a'), under('/d'), under('/f'), under('/h')];

  async function expectClosedWhereTheyAre(target: Types.ObjectId, s: Awaited<ReturnType<typeof standard>>) {
    expect((await operations().findOne({ _id: target }))?.state).toBe('failed');
    for (const [index, id] of s.ids.entries()) {
      const row = await rowOf(id);
      expect([froms()[index], s.finals[index]]).toContain(row.path);
      expect(row.accessPolicyTransition ?? null).toBeNull();
    }
    expect(await decide(s.ids, owner._id)).toEqual(s.ids.map(() => 'allow'));
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect((await gateModel.readPointerOperationGate(crowi)).operationId ?? null).toBeNull();
    const children = await collectionOf('pagehistoryoperations').find({ parentAuthorizationOperationId: target }).toArray();
    expect(children.length).toBeGreaterThan(0);
    expect(children.every((child) => child.result)).toBe(true);
    // A removed stub is cleaned and its row says so, whether or not the removal had been recorded.
    for (const stub of children.filter((child) => child.command === 'hierarchy_stub_cleanup')) {
      if (await pages().findOne({ _id: stub.page })) continue;
      expect(stub.jointProgress).toMatchObject({ deleted: true, cleanupDone: true, strictDone: true });
      expect(await collectionOf('batch_move_pages' as never).findOne({ batchId: target, pageId: stub.page })).toMatchObject({ status: 'deleted' });
    }
  }

  it.each([
    ['before any path is written', { module: transitionModule, name: 'enterJointTransition', call: 0, when: 'before' as const }],
    ['with some Pages moved and a stub already removed', { module: transitionModule, name: 'enterJointTransition', call: 2, when: 'after' as const }],
    ['with a stub removed and another still there', { module: transitionModule, name: 'enterJointTransition', call: 2, when: 'before' as const }],
    ['while releasing', { module: transitionModule, name: 'exitJointTransition', call: 1, when: 'after' as const }],
    ['between the removal of a stub and its record', { module: deletionModule, name: 'deletePageWithMode', call: 0, when: 'after' as const }],
  ])('closes a batch stopped %s in one repair, with every Page readable', async (_label, point) => {
    const { s, target } = await standardStopped(point);

    const closed = await closeOf(target);

    expect(closed).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven', targetOperationId: hexOf(target) });
    await expectClosedUnproven(target, closed.operationId);
    await expectClosedWhereTheyAre(target, s);
  });

  it.each([
    ['unsealing a Page', { module: transitionModule, name: 'exitJointTransition', when: 'after' as const }],
    ['cleaning a removed stub', { module: hierarchyModule, name: 'finishDeletedPage', when: 'before' as const }],
    ['recording a move', { module: batchModel, name: 'updateBatchMovePage', when: 'before' as const }],
    ['the target is claimed and nothing is recorded yet', { module: repairModule, name: 'claimTargetForRepair', when: 'after' as const }],
    ['the gate is about to be released', { module: gateModel, name: 'releasePointerOperationGate', when: 'before' as const }],
    ['the gate has just been released', { module: gateModel, name: 'releasePointerOperationGate', when: 'after' as const }],
    ['the target is about to be closed', { module: repairModule, name: 'terminalizeClosedUnproven', when: 'before' as const }],
    ['the target has just been closed', { module: repairModule, name: 'terminalizeClosedUnproven', when: 'after' as const }],
    ['the closed target has children left to settle', { module: jointModule, name: 'settleJointChildrenAfterParent', when: 'before' as const }],
    ['a redirect stub is about to be unmarked', { module: hierarchyModule, name: 'unmarkRedirectStub', when: 'before' as const }],
    ['a redirect stub has just been unmarked', { module: hierarchyModule, name: 'unmarkRedirectStub', when: 'after' as const }],
  ])('finishes by continuing the same repair after a stop while %s', async (_label, point) => {
    const { s, target } = await standardStopped({ module: transitionModule, name: 'enterJointTransition', call: 2, when: 'after' });
    const module = point.module as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = module[point.name];
    let thrown = false;
    jest.spyOn(module, point.name).mockImplementation((async (...args: unknown[]) => {
      if (thrown) return original(...args);
      thrown = true;
      if (point.when === 'after') await original(...args);
      throw new Error('crash');
    }) as never);
    const command: RecoveryRepairCommand = { kind: 'close-unproven-operation', operationId: hexOf(target) };
    const key = nextKey();

    await expect(apply(command, key)).rejects.toThrow('crash');
    expect(thrown).toBe(true);
    jest.restoreAllMocks();
    const repair = (await operations().findOne({ idempotencyKey: key })) as Record<string, any>;
    await expireLease(operations(), repair._id);
    // A target already closed holds no lease to run out.
    await operations().updateOne({ _id: target, state: 'pending' }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });

    const resumed = resultOf(await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repair._id, capability()));
    expect(resumed).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven' });
    await expectClosedUnproven(target, resumed.operationId);
    await expectClosedWhereTheyAre(target, s);
  });

  it('unseals a stub whose generation moved on while nothing that decides who reads it did (AC-19)', async () => {
    const { s, target } = await standardStopped({ module: transitionModule, name: 'enterJointTransition', call: 0, when: 'before' });
    expect((await rowOf(s.secondStub)).accessPolicyTransition).toBeTruthy();
    await pages().updateOne({ _id: s.secondStub }, { $inc: { accessGeneration: 5 } });

    expect(await closeOf(target)).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven' });

    await expectClosedWhereTheyAre(target, s);
  });

  it.each([
    ['with its generation moved on', { $inc: { accessGeneration: 5 }, $set: { grant: 4 } }],
    ['at the generation it was sealed with', { $set: { grant: 4 } }],
  ])('keeps a stub sealed when what decides who reads it was rewritten, %s (AC-19)', async (_label, rewrite) => {
    const { s, target } = await standardStopped({ module: transitionModule, name: 'enterJointTransition', call: 0, when: 'before' });
    await pages().updateOne({ _id: s.secondStub }, rewrite);

    expect(await closeOf(target)).toMatchObject({ outcome: 'failed' });

    expect((await rowOf(s.secondStub)).accessPolicyTransition).toBeTruthy();
  });

  it('leaves only a Page rewritten outside Crowi sealed, and closes once it is put back', async () => {
    const { s, target } = await standardStopped({ module: transitionModule, name: 'enterJointTransition', call: 2, when: 'after' });
    await pages().updateOne({ _id: s.ids[3] }, { $set: { grant: 4 } });

    const first = await closeOf(target);

    expect(first).toMatchObject({ outcome: 'failed' });
    expect((await operations().findOne({ _id: target }))?.state).toBe('pending');
    expect((await readAuthorizationOperationPrimary(crowi, target))?.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-value-diverged' });
    expect((await rowOf(s.ids[3])).accessPolicyTransition).toBeTruthy();
    for (const id of s.ids.slice(0, 3)) expect((await rowOf(id)).accessPolicyTransition ?? null).toBeNull();
    expect(await decide(s.ids.slice(0, 3), owner._id)).toEqual(['allow', 'allow', 'allow']);

    await pages().updateOne({ _id: s.ids[3] }, { $set: { grant: 1 } });
    // The parked repair's claim on the target runs out before the next repair takes it over.
    await operations().updateOne({ _id: target }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
    const second = await closeOf(target);
    expect(second).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven' });
    await expectClosedWhereTheyAre(target, s);
  });

  it('closes a batch that flagged itself on a rewritten sealed Page, leaving only that Page sealed', async () => {
    const s = await standard();
    const original = pageTransitionModule.setPageAccessTransition;
    let calls = 0;
    jest.spyOn(pageTransitionModule, 'setPageAccessTransition').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++calls === s.ids.length) await pages().updateOne({ _id: s.ids[1] }, { $set: { grant: 4 } });
      return result;
    });
    const actor = await loadUser(owner._id);
    const planned = await planBatchMove(crowi, { actor, moves: s.moves });
    if (!planned.ok || !planned.plan.previewToken) throw new Error(JSON.stringify(planned));
    const key = batchKey();
    expect(
      await executeBatchMoveCommand(crowi, {
        actor,
        moves: s.moves,
        previewToken: planned.plan.previewToken,
        idempotencyKey: key,
        source: 'web',
        dispatcher: dispatcher(),
      }),
    ).toMatchObject({ kind: 'pending' });
    jest.restoreAllMocks();
    const target = ((await operations().findOne({ idempotencyKey: key })) as Record<string, any>)._id as Types.ObjectId;
    await operations().updateOne({ _id: target }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });

    expect(await closeOf(target)).toMatchObject({ outcome: 'failed' });

    const others = [s.ids[0], s.ids[2], s.ids[3]];
    for (const id of others) expect((await rowOf(id)).accessPolicyTransition ?? null).toBeNull();
    expect(await decide(others, owner._id)).toEqual(others.map(() => 'allow'));
    expect((await rowOf(s.ids[1])).accessPolicyTransition).toBeTruthy();

    await pages().updateOne({ _id: s.ids[1] }, { $set: { grant: 1 } });
    await operations().updateOne({ _id: target }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
    expect(await closeOf(target)).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven' });
    await expectClosedWhereTheyAre(target, s);
  });

  it('keeps a private subtree private when it is closed with only its anchor moved (AC-20)', async () => {
    const outsider = await makeUser(crowi);
    const head = await rootHead();
    await readyPage(under('/pub'), owner, { head });
    const anchor = await readyPage(under('/pub/priv'), owner, { head });
    const child = await readyPage(under('/pub/priv/c'), owner, { head });
    const own = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: anchor._id });
    for (const page of [anchor, child]) await pages().updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: own._id } });
    const before = await Promise.all([anchor, child].map(async (page) => (await rowOf(page._id)).effectiveAccessPolicyId));
    const target = await stopped([move('/pub/priv', '/moved', { include_descendants: true })], {
      module: transitionModule,
      name: 'enterJointTransition',
      call: 0,
      when: 'after',
    });

    const closed = await closeOf(target);

    expect(closed).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven' });
    await expectClosedUnproven(target, closed.operationId);
    for (const page of [anchor, child]) expect((await rowOf(page._id)).accessPolicyTransition ?? null).toBeNull();
    expect((await rowOf(anchor._id)).path).toBe(under('/moved'));
    expect((await rowOf(child._id)).path).toBe(under('/pub/priv/c'));
    expect(await decide([anchor._id, child._id], outsider._id)).not.toContain('allow');
    expect(await decide([anchor._id, child._id], owner._id)).toEqual(['allow', 'allow']);
    expect(await Promise.all([anchor, child].map(async (page) => (await rowOf(page._id)).effectiveAccessPolicyId))).toEqual(before);
    expect(await collectionOf('pagehistoryevents' as never).countDocuments({ kind: 'access_policy_changed' })).toBe(0);
  });

  it('still refuses a flagged single move that holds markers (AC-23)', async () => {
    const id = await pageUnder(await rootHead(), { path: under('/single') });
    const target = await stuck('page-transition', 'pages.hierarchy.rename', {
      mode: 'hierarchy-move',
      transition: { kind: 'hierarchy', targetDigest: 'a'.repeat(64), region: { kind: 'path-prefix', prefix: under('') } },
      pointer: { actorId: hexOf(admin._id), anchorPageId: null },
      audit: null,
      invalidation: { kind: 'page', pageId: hexOf(id) },
    });
    await setPageAccessTransition(crowi, { operationId: target, kind: 'hierarchy', targetDigest: 'a'.repeat(64), pageId: id });
    expect(await repairModule.previewRecoveryRepair(crowi, { kind: 'close-unproven-operation', operationId: hexOf(target) })).toMatchObject({
      executable: false,
      code: 'REPAIR_CHILD_PENDING',
    });
  });
});
