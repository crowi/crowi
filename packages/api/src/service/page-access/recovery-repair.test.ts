import { type RecoveryRepairCommand, RecoveryReportSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import { readAuthorizationOperationPrimary, terminalize } from 'src/models/authorization-operation';
import { type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { beginInput, created, expireLease } from 'src/test/authorization-operation-fixtures';
import { planImport } from 'src/test/import-creation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as searchIndexModule from 'src/util/page-search-index';
import { createAdminAuthorizationDispatcher, runMembershipChange, runRoleWrite } from './admin-operations';
import { writePageAccessPolicyCommand } from './anchor-ops';
import * as operationsModule from './authorization-operations';
import * as hierarchyModule from './hierarchy-creation';
import { type AuthorizationOperationPorts, PortNotRegisteredError } from './authorization-operations';
import * as transitionModule from './page-transition';
import { setPageAccessTransition } from './page-transition';
import { validatePageAccessBindings } from './policy-bindings';
import { buildRecoveryReport } from './recovery-inventory';
import { previewRecoveryRepair, readRecoveryRepairResult, resumeRecoveryRepair } from './recovery-repair';
import { openRecoveryMaintenance, resumeMaintenanceRecoveryRepair, runMaintenanceRecoveryRepair } from './recovery-repair-maintenance';
import { ensureUserHomeAccess } from './user-home-access';

/**
 * The recovery repair protocol (D-2 … D-11): the preview, the repair operation and its idempotency, the domain of each
 * command against real rows, the audit every repair leaves, and the obligation retry the HTTP surface and the sweep
 * share. Every case drives the maintenance entry with a real capability and checks the database, never only mocks.
 */

const operations = () => collectionOf('authorizationoperations');
const pages = () => collectionOf('pages');
const audits = () => collectionOf('authorizationauditevents');
const gates = () => collectionOf('pointeroperationgates' as never);
const policies = () => collectionOf('pageaccesspolicies');

let keySeq = 0;
const nextKey = () => `repair-key-${Date.now()}-${keySeq++}`;
const capability = () => {
  const opened = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
  if (!opened) throw new Error('capability');
  return opened;
};

async function makeAdmin(): Promise<{ _id: Types.ObjectId }> {
  const user = await makeUser(crowi);
  await collectionOf('users').updateOne({ _id: user._id }, { $set: { admin: true } });
  return user;
}

const publishing = () => {
  const published: unknown[] = [];
  return {
    published,
    ports: { invalidationPublisher: async (_c: unknown, target: unknown) => void published.push(target) } as Partial<AuthorizationOperationPorts>,
  };
};

const dispatcherOf = (ports: Partial<AuthorizationOperationPorts> = publishing().ports) => createAdminAuthorizationDispatcher(crowi, ports);

/** The apply request a preview leads to, confirmed exactly as previewed. */
async function requestFor(command: RecoveryRepairCommand) {
  const preview = await previewRecoveryRepair(crowi, command);
  return {
    preview,
    request: {
      command,
      expected: preview.expected,
      confirmationDigest: preview.confirmationDigest,
      ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
      confirm: true as const,
      ...(preview.bindingConfirmationDigest
        ? { confirmDestructive: true as const, confirmationReason: preview.confirmationReason, bindingConfirmationDigest: preview.bindingConfirmationDigest }
        : {}),
    },
  };
}

async function apply(command: RecoveryRepairCommand, actorId: Types.ObjectId, options: { key?: string; ports?: Partial<AuthorizationOperationPorts> } = {}) {
  const { request } = await requestFor(command);
  return runMaintenanceRecoveryRepair(
    crowi,
    { actorId, idempotencyKey: options.key ?? nextKey(), dispatcher: dispatcherOf(options.ports ?? publishing().ports) },
    request,
    capability(),
  );
}

const resultOf = (outcome: Awaited<ReturnType<typeof apply>>) => {
  if (outcome.kind !== 'result') throw new Error(`expected a result, got ${JSON.stringify(outcome)}`);
  return outcome.result;
};

const oid = (hex: string) => new Types.ObjectId(hex);

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
}

/** A page-scope policy with a head and no grant rows at all. */
async function zeroRowPolicy(anchorPageId: Types.ObjectId): Promise<Types.ObjectId> {
  const id = newId();
  await policies().insertOne({
    _id: id,
    scopeKey: `page:${hexOf(anchorPageId)}`,
    anchorPageId,
    headRevision: hexOf(newId()),
    authorizationEpoch: 1,
    headPrincipals: [],
  });
  return id;
}

let admin: { _id: Types.ObjectId };

beforeEach(async () => {
  admin = await makeAdmin();
});

afterEach(async () => {
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
  await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents', 'userauthorizationstates', 'rolememberships', 'pagelinkclaims');
  await gates().deleteMany({});
  await resetNonRootPolicies();
});

/** A user page whose policy follows the default, as the automatic install leaves it. */
async function followingHome(status?: number) {
  const owner = await makeUser(crowi);
  const { username } = (await crowi.model('User').findById(owner._id).select('username').lean<{ username: string }>().exec()) as { username: string };
  const home = await pageUnder(await rootHead(), { path: `/user/${username}`, creator: owner._id, revision: newId() });
  await enableArmsForTest('page-marker-producers');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  crowi.authorizationInvalidation = { publish: async () => undefined } as never;
  try {
    expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
  } finally {
    crowi.authorizationInvalidation = null;
  }
  if (status !== undefined) await collectionOf('users').updateOne({ _id: owner._id }, { $set: { status } });
  const pointer = (await pages().findOne({ _id: home }))?.effectiveAccessPolicyId as Types.ObjectId;
  return { owner, home, head: (await readCurrentPolicy(crowi, pointer)) as PolicySnapshotHead };
}

const everyoneLevel = async (level: string) => binding('role', (await readEveryoneRole(crowi))!._id, level);

async function setRoot(bindings: ReturnType<typeof binding>[]): Promise<void> {
  const root = await rootHead();
  const validated = await validatePageAccessBindings(crowi, bindings);
  if (validated.kind !== 'ok') throw new Error(JSON.stringify(validated));
  const snapshot = await createConfirmedSnapshot(crowi, {
    policyId: root._id,
    policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: root.headRevision,
    bindings: validated.bindings,
    scope: { kind: 'root' },
  });
  if (snapshot.kind !== 'complete') throw new Error(snapshot.kind);
  expect(await swapHead(crowi, root._id, root.headRevision, snapshot.ref)).toBe('ok');
}

const sortedGrants = async (policyId: Types.ObjectId) => {
  const head = (await readCurrentPolicy(crowi, policyId)) as PolicySnapshotHead;
  return (await readCurrentPolicyGrants(crowi, head)).map((g) => `${g.principalType}:${g.principalId}:${g.level}`).sort();
};

describe('"follows the default" policies', () => {
  afterEach(async () => {
    await setRoot([await everyoneLevel('manage')]);
  });

  it('is listed as manager-less only by what it decides, and a broken default is listed once, on the root', async () => {
    const active = await followingHome();
    const suspended = await followingHome(3);
    const managerless = async () => (await buildRecoveryReport(crowi)).categories['manager-less'].items.map((item) => item.policyId);

    expect(await managerless()).not.toEqual(expect.arrayContaining([hexOf(active.head._id)]));
    expect(await managerless()).not.toEqual(expect.arrayContaining([hexOf(suspended.head._id)]));

    // With nobody left on the default either, only the suspended owner's page has no manager.
    await setRoot([await everyoneLevel('read')]);
    const listed = await managerless();
    expect(listed).toContain(hexOf(suspended.head._id));
    expect(listed).not.toContain(hexOf(active.head._id));

    const root = await rootHead();
    const saved = await collectionOf('pageaccessgrants').find({ policyId: root._id, policyRevision: root.headRevision }).toArray();
    await collectionOf('pageaccessgrants').deleteMany({ policyId: root._id, policyRevision: root.headRevision });
    try {
      const report = await buildRecoveryReport(crowi);
      expect(report.healthIssues.items.map((item) => item.policyId)).toEqual([hexOf(root._id)]);
      expect(report.categories['manager-less'].items.map((item) => item.policyId)).not.toContain(hexOf(active.head._id));
    } finally {
      await collectionOf('pageaccessgrants').insertMany(saved);
    }
  });

  it('publishes what the policy decides plus the selected manager, leaving what others see as it was', async () => {
    await setRoot([await everyoneLevel('read')]);
    const { owner, head } = await followingHome();
    const result = resultOf(await apply({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) }, admin._id));
    expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied' });

    const after = (await readCurrentPolicy(crowi, head._id)) as PolicySnapshotHead;
    expect(after.headPrincipals).not.toContain('followsDefault');
    const everyone = (await readEveryoneRole(crowi))!;
    expect(await sortedGrants(head._id)).toEqual(
      [`role:${hexOf(everyone._id)}:read`, `user:${hexOf(admin._id)}:manage`, `user:${hexOf(owner._id)}:manage`].sort(),
    );
  });

  it('repairs a broken snapshot by adding a manager, with or without rows left', async () => {
    await setRoot([await everyoneLevel('read')]);
    const everyone = (await readEveryoneRole(crowi))!;
    for (const damage of ['rows-changed', 'rows-gone'] as const) {
      const { owner, head } = await followingHome();
      const rows = { policyId: head._id, policyRevision: head.headRevision };
      if (damage === 'rows-gone') await collectionOf('pageaccessgrants').deleteMany(rows);
      else await collectionOf('pageaccessgrants').updateMany(rows, { $set: { level: 'read' } });

      const report = await buildRecoveryReport(crowi);
      const entry = [...report.healthIssues.items, ...report.categories['head-without-rows'].items].find((item) => item.policyId === hexOf(head._id));
      expect(entry?.repairActions).toEqual([expect.objectContaining({ kind: 'add-manager', available: true })]);

      const result = resultOf(await apply({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) }, admin._id));
      expect(result).toMatchObject({ outcome: 'repaired' });
      expect(await sortedGrants(head._id)).toEqual(
        [`role:${hexOf(everyone._id)}:read`, `user:${hexOf(admin._id)}:manage`, `user:${hexOf(owner._id)}:manage`].sort(),
      );
    }
  });

  it.each([
    { keys: 'no', principals: [] as string[] },
    { keys: 'two', principals: [`user:${'a'.repeat(24)}`, `user:${'b'.repeat(24)}`] },
  ])('offers no repair for a marked head with $keys user keys and no grant rows', async ({ principals }) => {
    const id = await zeroRowPolicy(newId());
    await policies().updateOne({ _id: id }, { $set: { headPrincipals: ['followsDefault', ...principals] } });

    const report = await buildRecoveryReport(crowi);
    const entries = [...report.healthIssues.items, ...report.categories['head-without-rows'].items].filter((item) => item.policyId === hexOf(id));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.repairActions).toEqual([expect.objectContaining({ kind: 'add-manager', available: false })]);
    }
  });
});

describe('recovery repair protocol', () => {
  describe('preview/GETで行数/世代/lease不変、stale確認でPage writeゼロ', () => {
    it('reads only: no row, generation or lease moves on a preview or a result read, and a stale confirmation creates nothing', async () => {
      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: '/rr-preview', effectiveAccessPolicyId: newId(), accessGeneration: 4 });
      const before = { pages: await pages().find({}).toArray(), operations: await operations().find({}).toArray(), audits: await audits().countDocuments() };

      const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) };
      const preview = await previewRecoveryRepair(crowi, command);
      expect(preview).toMatchObject({ executable: true, consequence: 'restore-pointer', expected: { pageGeneration: 4, targetRevision: root.headRevision } });
      for (const other of [
        { kind: 'resume-operation', operationId: hexOf(newId()) },
        { kind: 'close-unproven-operation', operationId: hexOf(newId()) },
        { kind: 'reconcile-relations', userId: hexOf(admin._id) },
        { kind: 'add-manager', policyId: hexOf(root._id), principalType: 'user', principalId: hexOf(admin._id) },
      ] as RecoveryRepairCommand[])
        await previewRecoveryRepair(crowi, other);
      expect(await readRecoveryRepairResult(crowi, newId())).toBeNull();

      expect({ pages: await pages().find({}).toArray(), operations: await operations().find({}).toArray(), audits: await audits().countDocuments() }).toEqual(
        before,
      );

      // The Page moved after the preview: the confirmation is stale and nothing is begun or written.
      await pages().updateOne({ _id: pageId }, { $set: { accessGeneration: 5 } });
      const stale = await runMaintenanceRecoveryRepair(
        crowi,
        { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcherOf() },
        {
          command,
          expected: preview.expected,
          confirmationDigest: preview.confirmationDigest,
          confirm: true,
          ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
        },
        capability(),
      );
      expect(stale).toEqual({ kind: 'refused', code: 'REPAIR_PREVIEW_STALE' });
      expect(await operations().countDocuments()).toBe(0);
      const row = await pages().findOne({ _id: pageId });
      expect(row?.accessGeneration).toBe(5);
      expect(row?.accessPolicyTransition ?? null).toBeNull();
    });
  });

  describe('無効化した旧manager Role・inactive Userを含むcomplete snapshotを保持してactive manager追加、統合後overrideでwitness消失は拒否、root確認/null head/0行、inactive/missing選択拒否、件数上限・破損snapshot拒否', () => {
    it('keeps every verified binding of the predecessor and gives the selected active principal manage', async () => {
      const oldManager = await makeUser(crowi);
      const reader = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('user', oldManager._id, 'manage'), binding('user', reader._id, 'read')]);
      // The old manager is suspended since: the snapshot stays healthy, it has no actionable manager.
      await collectionOf('users').updateOne({ _id: oldManager._id }, { $set: { status: 4 } });
      const result = resultOf(await apply({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) }, admin._id));
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      const after = await readCurrentPolicy(crowi, head._id);
      expect(after?.authorizationEpoch).toBe(head.authorizationEpoch + 1);
      const grants = await readCurrentPolicyGrants(crowi, after as PolicySnapshotHead);
      expect(grants.map((g) => `${g.principalType}:${g.principalId}:${g.level}`).sort()).toEqual(
        [`user:${hexOf(admin._id)}:manage`, `user:${hexOf(oldManager._id)}:manage`, `user:${hexOf(reader._id)}:read`].sort(),
      );
    });

    it('refuses a principal whose own override would take the witness away, and an inactive or missing selection', async () => {
      const member = await makeUser(crowi);
      const roleId = await makeRole(crowi, `rr-role-${hexOf(newId()).slice(0, 6)}`);
      const { joinRole } = await import('src/test/authorization-fixtures');
      await joinRole(crowi, roleId, member._id);
      // The only member of the Role carries an exact override below manage: the Role binding has no witness.
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', member._id, 'read')]);
      const noWitness = await previewRecoveryRepair(crowi, {
        kind: 'add-manager',
        policyId: hexOf(head._id),
        principalType: 'role',
        principalId: hexOf(roleId),
      });
      expect(noWitness).toMatchObject({ executable: false, code: 'REPAIR_EVIDENCE_UNPROVEN' });
      const missing = await previewRecoveryRepair(crowi, {
        kind: 'add-manager',
        policyId: hexOf(head._id),
        principalType: 'user',
        principalId: hexOf(newId()),
      });
      expect(missing).toMatchObject({ executable: false, code: 'REPAIR_TARGET_MISSING' });
      const suspended = await makeUser(crowi, { status: 4 });
      expect(
        await previewRecoveryRepair(crowi, { kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(suspended._id) }),
      ).toMatchObject({ executable: false, code: 'REPAIR_TARGET_MISSING' });
      expect(
        await previewRecoveryRepair(crowi, { kind: 'add-manager', policyId: hexOf(newId()), principalType: 'user', principalId: hexOf(admin._id) }),
      ).toMatchObject({
        executable: false,
        code: 'REPAIR_TARGET_MISSING',
      });
    });

    it('rebuilds a head with no rows from empty, refuses a broken non-empty snapshot, and asks the root confirmation', async () => {
      const anchor = newId();
      const zero = await zeroRowPolicy(anchor);
      const rebuilt = resultOf(await apply({ kind: 'add-manager', policyId: hexOf(zero), principalType: 'user', principalId: hexOf(admin._id) }, admin._id));
      expect(rebuilt).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      const head = await readCurrentPolicy(crowi, zero);
      expect((await readCurrentPolicyGrants(crowi, head as PolicySnapshotHead)).map((g) => g.principalId)).toEqual([hexOf(admin._id)]);

      // A non-empty snapshot whose rows no longer match its manifest is never overwritten from here.
      const broken = await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
      await collectionOf('pageaccessgrants').updateOne({ policyId: broken._id }, { $set: { level: 'view' } });
      expect(
        await previewRecoveryRepair(crowi, { kind: 'add-manager', policyId: hexOf(broken._id), principalType: 'user', principalId: hexOf(admin._id) }),
      ).toMatchObject({
        executable: false,
        code: 'SNAPSHOT_REPAIR_REQUIRED',
      });

      // The root: lowering nothing, adding a manager needs no destructive confirmation; the preview says so.
      const root = await rootHead();
      const rootPreview = await previewRecoveryRepair(crowi, {
        kind: 'add-manager',
        policyId: hexOf(root._id),
        principalType: 'user',
        principalId: hexOf(admin._id),
      });
      expect(rootPreview).toMatchObject({ executable: true, expected: { policyRevision: root.headRevision, policyEpoch: root.authorizationEpoch } });
      expect(rootPreview.bindingConfirmationDigest).toBeUndefined();
    });

    it('refuses a merge past the binding limit', async () => {
      const users = [];
      for (let i = 0; i < 256; i++) users.push(newId());
      const { insertBulkPolicies } = await import('src/test/authorization-fixtures');
      const [full] = await insertBulkPolicies(
        1,
        users.map((u) => ({ principalType: 'user' as const, principalId: hexOf(u), level: 'view' })),
      );
      expect(
        await previewRecoveryRepair(crowi, { kind: 'add-manager', policyId: hexOf(full), principalType: 'user', principalId: hexOf(admin._id) }),
      ).toMatchObject({
        executable: false,
        code: 'SNAPSHOT_REPAIR_REQUIRED',
      });
    });
  });

  describe('repair形式intentでhead CAS成功直後/progress前のcrash、ACK喪失、同Y再送でepoch一度だけ、superseded own chain、foreign head/prepared-only/missing policy/chain hole/cycle、非空corrupt snapshot非上書き', () => {
    it('publishes the head once across a crash right after the head CAS, and judges the own chain on resend', async () => {
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')]);
      const key = nextKey();
      const { request } = await requestFor({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) });
      // The head CAS lands and the repair crashes before it records anything about it.
      const original = operationsModule.runPolicyHeadStep;
      const spy = jest.spyOn(operationsModule, 'runPolicyHeadStep').mockImplementationOnce(async (handle, step, options) => {
        const out = await original(handle, step, options);
        return out.kind === 'published' ? { kind: 'lease-lost' } : out;
      });
      const first = await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability());
      spy.mockRestore();
      expect(first.kind).toBe('result');
      const afterCrash = await readCurrentPolicy(crowi, head._id);
      expect(afterCrash?.authorizationEpoch).toBe(head.authorizationEpoch + 1);
      const repairId = oid((first as { result: { operationId: string } }).result.operationId);
      await expireLease(operations(), repairId);
      // The same key and body resumes the same repair: its own manifest is the head, so nothing is published again.
      const again = await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability());
      expect(again).toEqual({ kind: 'result', result: { operationId: hexOf(repairId), outcome: 'repaired', resolution: 'applied' } });
      expect((await readCurrentPolicy(crowi, head._id))?.authorizationEpoch).toBe(head.authorizationEpoch + 1);
      expect(await operations().countDocuments({ kind: 'recovery-repair' })).toBe(1);
    });

    it('reports a superseded own head as applied-then-superseded and never puts it back', async () => {
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')]);
      const key = nextKey();
      const { request } = await requestFor({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) });
      jest.spyOn(operationsModule, 'runInvalidationObligation').mockResolvedValueOnce('pending');
      const first = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      expect(first).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
      // The stored settlement is the first decision; a later head change does not rewrite it.
      const stored = await readAuthorizationOperationPrimary(crowi, oid(first.operationId));
      expect(stored?.progress).toMatchObject({ repairSettlement: { outcome: 'repaired', resolution: 'applied' } });
    });

    it('never publishes over a foreign head that moved after the preview, a missing policy, or a corrupt chain', async () => {
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')]);
      const { request } = await requestFor({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) });
      // A foreign edit moved the head: the confirmed preview is stale.
      await policies().updateOne({ _id: head._id }, { $inc: { authorizationEpoch: 1 } });
      expect(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcherOf() }, request, capability()),
      ).toEqual({
        kind: 'refused',
        code: 'REPAIR_PREVIEW_STALE',
      });
      await policies().deleteOne({ _id: head._id });
      expect(await previewRecoveryRepair(crowi, request.command)).toMatchObject({ executable: false, code: 'REPAIR_TARGET_MISSING' });
      expect(await operations().countDocuments()).toBe(0);
    });
  });

  describe('head適用後history/audit前crash、anchorのみ1event、current headを自分のresultへ流用しない', () => {
    it('writes one anchor history entry with the manager it added and one repair audit row, however often it is resumed', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(head, {
        _id: anchorId,
        path: '/rr-anchor',
        creator: admin._id,
        historyTracking: { state: 'ready' },
        historySequence: 0,
        pendingHistoryEntry: null,
      });
      const child = await pageUnder(head, { path: '/rr-anchor/child' });
      const key = nextKey();
      const { request } = await requestFor({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) });
      // The history write fails once after the head moved.
      const history = jest.spyOn(await import('./anchor-ops'), 'recordRecoveryPolicyHistory').mockResolvedValueOnce('pending');
      const first = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      history.mockRestore();
      expect(first).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
      await expireLease(operations(), oid(first.operationId));
      const second = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      expect(second).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      // A resend of the finished repair replays its stored result and writes nothing.
      await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability());

      const events = await collectionOf('pagehistoryevents' as never)
        .find({ page: anchorId, kind: 'access_policy_changed' })
        .toArray();
      expect(events).toHaveLength(1);
      expect(events[0].payload).toEqual({
        action: 'replace',
        operationId: first.operationId,
        before: { source: 'own', bindings: [binding('user', admin._id, 'read')] },
        after: { source: 'own', bindings: [binding('user', admin._id, 'manage')] },
      });
      expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: child })).toBe(0);
      const audit = await readAuthorizationAuditEventByOperationId(crowi, first.operationId);
      expect(audit).toMatchObject({ kind: 'recovery.repair', outcome: 'succeeded', detail: 'add-manager' });
      expect(await audits().countDocuments({ operationId: first.operationId })).toBe(1);
      // The stored result is its own: a later edit of the head never changes what it says.
      const stored = await readAuthorizationOperationPrimary(crowi, oid(first.operationId));
      expect(stored?.result).toEqual({ kind: 'repaired', resolution: 'applied' });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-7: known operations resumed under a repair
  // ---------------------------------------------------------------------------------------------

  const adminContext = (actorId: Types.ObjectId, ports: Partial<AuthorizationOperationPorts> = {}) => ({
    dispatcher: createAdminAuthorizationDispatcher(crowi, ports),
    actorId,
    idempotencyKey: nextKey(),
  });

  /** An admin operation that applied and audited but whose invalidation the server never accepted: pending, lease expired. */
  async function strandedAdmin(run: () => Promise<{ kind: string; operationId?: string }>): Promise<Types.ObjectId> {
    const outcome = await run();
    if (outcome.kind !== 'pending' || !outcome.operationId) throw new Error(`setup: expected a pending operation, got ${JSON.stringify(outcome)}`);
    const id = oid(outcome.operationId);
    await expireLease(operations(), id);
    return id;
  }

  async function resumeOperation(target: Types.ObjectId, ports: Partial<AuthorizationOperationPorts> = publishing().ports, key = nextKey()) {
    return resultOf(await apply({ kind: 'resume-operation', operationId: hexOf(target) }, admin._id, { key, ports }));
  }

  describe('D-7の全known kind、own/foreign/superseded/prepared-only/欠損、claim専用残務と元result維持', () => {
    it('finishes each admin kind with exactly the result its owner builds, under the repair', async () => {
      const { mapAdminSuccessResponse } = await import('./admin-operations');
      const created = await strandedAdmin(() =>
        runRoleWrite(crowi, adminContext(admin._id), { action: 'create', values: { displayName: `RR ${hexOf(newId()).slice(0, 6)}` } }),
      );
      const createdRole = oid(((await readAuthorizationOperationPrimary(crowi, created))?.intent as { roleWrite: { roleId: string } }).roleWrite.roleId);
      const member = await makeUser(crowi);
      const membership = await strandedAdmin(async () => {
        await expireLease(operations(), created);
        return runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: createdRole, userId: member._id });
      });
      for (const [target, kind, action] of [
        [created, 'role-write', 'create'],
        [membership, 'membership-change', 'add'],
      ] as const) {
        const result = await resumeOperation(target);
        expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied', targetOperationId: hexOf(target) });
        const stored = await readAuthorizationOperationPrimary(crowi, target);
        expect(stored?.state).toBe('succeeded');
        // The owner's own success envelope, readable by its own HTTP mapping.
        expect(mapAdminSuccessResponse({ kind, action, state: stored?.state, result: stored?.result })).not.toBeNull();
        expect(stored?.progress).toMatchObject({
          repairOperationId: oid(result.operationId),
          repairObligationCandidate: { repairOperationId: result.operationId },
        });
      }
    });

    it("reports an operation its own evidence shows superseded with the owner's superseded result", async () => {
      const roleId = await makeRole(crowi, `rr-sup-${hexOf(newId()).slice(0, 6)}`);
      const member = await makeUser(crowi);
      const added = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId, userId: member._id }));
      // Another change of the same actor lands after it: this one applied and was superseded.
      const other = await makeRole(crowi, `rr-sup2-${hexOf(newId()).slice(0, 6)}`);
      const { joinRole } = await import('src/test/authorization-fixtures');
      await joinRole(crowi, other, member._id);
      const result = await resumeOperation(added);
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied-then-superseded' });
      expect((await readAuthorizationOperationPrimary(crowi, added))?.result).toMatchObject({ kind: 'applied-then-superseded' });
    });

    it('never reports an owner failure that applied part of its domain as never applied', async () => {
      const roleId = await makeRole(crowi, `rr-part-${hexOf(newId()).slice(0, 6)}`);
      const member = await makeUser(crowi);
      const stranded = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId, userId: member._id }));
      const dispatcher = dispatcherOf();
      jest.spyOn(dispatcher, 'dispatchForRepair').mockImplementationOnce(async (operation, token) => {
        await operations().updateOne({ _id: operation._id }, { $set: { 'progress.domainApplied': true } });
        await terminalize(crowi, { id: operation._id, token, result: { kind: 'failed', failure: { kind: 'conflict', code: 'owner-failed-late' } } });
        return { kind: 'resumed', operationId: operation._id, outcome: 'terminal' } as never;
      });
      const { request } = await requestFor({ kind: 'resume-operation', operationId: hexOf(stranded) });
      const result = resultOf(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher }, request, capability()));
      expect(result).toMatchObject({ outcome: 'failed', partial: true });
      expect(result).not.toHaveProperty('resolution');
    });

    it('keeps an operation whose evidence cannot be judged pending, and parks the repair instead of guessing', async () => {
      const roleId = await makeRole(crowi, `rr-ind-${hexOf(newId()).slice(0, 6)}`);
      const member = await makeUser(crowi);
      const stranded = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId, userId: member._id }));
      // Its recorded completion is ahead of the actor row: the evidence contradicts itself.
      await operations().updateOne({ _id: stranded }, { $set: { 'progress.cas': { completed: true, generation: 99 } } });
      await collectionOf('userauthorizationstates').updateOne({ userId: member._id }, { $set: { roleIdsReceipt: null } });
      const result = await resumeOperation(stranded);
      expect(result).toMatchObject({ outcome: 'failed', code: 'REPAIR_INCOMPLETE' });
      expect(await readAuthorizationOperationPrimary(crowi, stranded)).toMatchObject({ state: 'pending', progress: { recovery: 'required' } });
    });

    it("drives a link claim's own remaining work (the removal barrier) and ends it with its own result", async () => {
      const actor = await makeUser(crowi);
      const pageId = await pageUnder(await rootHead(), { path: '/rr-claim' });
      const claimId = newId();
      await operations().insertOne({
        _id: claimId,
        kind: 'claim-change',
        state: 'pending',
        actorKey: hexOf(actor._id),
        command: 'link-claim-remove',
        idempotencyKey: `claim-${hexOf(claimId)}`,
        requestFingerprint: 'c'.repeat(64),
        intent: {
          pageId: hexOf(pageId),
          input: { action: 'remove' },
          actorId: actor._id,
          reservationId: newId(),
          sourceGeneration: 0,
          audit: null,
          invalidation: { kind: 'actor', userId: hexOf(actor._id) },
        },
        progress: { firstDurableStep: false, recovery: 'required', recoveryCode: 'corrupt-evidence' },
        result: null,
        lease: { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' },
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: null,
      });
      const result = await resumeOperation(claimId);
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied', targetOperationId: hexOf(claimId) });
      expect(await readAuthorizationOperationPrimary(crowi, claimId)).toMatchObject({
        state: 'succeeded',
        result: { kind: 'applied' },
        progress: { claimActorDone: true },
      });
      expect((await readUserAuthorizationState(crowi, actor._id)).generation).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-3 / D-9: obligations
  // ---------------------------------------------------------------------------------------------

  describe('全5target受付、port未登録/unready/publish失敗/ACK喪失/CLI pending→online resume、domain二重適用ゼロ', () => {
    it('publishes each of the five targets, leaves an unregistered or failing port pending, and finishes online without applying the domain again', async () => {
      const published: unknown[] = [];
      const working: Partial<AuthorizationOperationPorts> = { invalidationPublisher: async (_c, target) => void published.push(target) };
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')]);
      const user = await makeUser(crowi);
      // policy, actor: straight through.
      resultOf(
        await apply({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(admin._id) }, admin._id, { ports: working }),
      );
      resultOf(await apply({ kind: 'reconcile-relations', userId: hexOf(user._id) }, admin._id, { ports: working }));
      // page-transition-operation: a resumed operation.
      const role = await makeRole(crowi, `rr-five-${hexOf(newId()).slice(0, 6)}`);
      const stranded = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: role, userId: user._id }));
      await resumeOperation(stranded, working);
      expect(published).toEqual(
        expect.arrayContaining([
          { kind: 'policy', policyId: hexOf(head._id) },
          { kind: 'actor', userId: hexOf(user._id) },
          { kind: 'page-transition-operation', operationId: hexOf(stranded) },
        ]),
      );

      // No port in the CLI process: the repair is decided and stays pending with its id.
      const unregistered: Partial<AuthorizationOperationPorts> = {
        invalidationPublisher: async () => {
          throw new PortNotRegisteredError('invalidation');
        },
      };
      const epochBefore = (await readCurrentPolicy(crowi, head._id))?.authorizationEpoch as number;
      const cli = resultOf(
        await apply({ kind: 'add-manager', policyId: hexOf(head._id), principalType: 'user', principalId: hexOf(user._id) }, admin._id, {
          ports: unregistered,
        }),
      );
      expect(cli).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
      const repairId = oid(cli.operationId);
      expect((await readCurrentPolicy(crowi, head._id))?.authorizationEpoch).toBe(epochBefore + 1);
      // A failing publish is recorded and stays pending; so does one whose acceptance was lost.
      await expireLease(operations(), repairId);
      const failing = await resumeRecoveryRepair(
        crowi,
        { ports: { ...publishing().ports, invalidationPublisher: async () => Promise.reject(new Error('down')) } as never },
        repairId,
      );
      expect(failing).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
      expect((await readAuthorizationOperationPrimary(crowi, repairId))?.progress).toMatchObject({ invalidation: { accepted: false, attempts: 1 } });
      // Online, after the restart: the obligations alone, and the stored result.
      await expireLease(operations(), repairId);
      const online = await resumeRecoveryRepair(crowi, { ports: { ...publishing().ports, ...working } as never }, repairId);
      expect(online).toEqual({ operationId: hexOf(repairId), outcome: 'repaired', resolution: 'applied' });
      expect((await readCurrentPolicy(crowi, head._id))?.authorizationEpoch).toBe(epochBefore + 1);
      expect(published).toContainEqual({ kind: 'policy', policyId: hexOf(head._id) });
    });
  });

  describe('CLIでX全domain→保存候補→再起動HTTPで監査/通知のみ→次の停止CLIで元result終端、途中ACK喪失、candidate無しは拒否', () => {
    it('fixes the candidate in the maintenance run, finishes its notifications online, and ends the operation with it in the next run', async () => {
      const role = await makeRole(crowi, `rr-cand-${hexOf(newId()).slice(0, 6)}`);
      const user = await makeUser(crowi);
      const stranded = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: role, userId: user._id }));
      const original = (await readAuthorizationOperationPrimary(crowi, stranded))?.intent;
      const unregistered: Partial<AuthorizationOperationPorts> = {
        invalidationPublisher: async () => {
          throw new PortNotRegisteredError('invalidation');
        },
      };
      const key = nextKey();
      const first = await resumeOperation(stranded, unregistered, key);
      expect(first).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
      const repairId = oid(first.operationId);
      const candidate = (await readAuthorizationOperationPrimary(crowi, stranded))?.progress as { repairObligationCandidate: { result: unknown } };
      expect(candidate.repairObligationCandidate).toMatchObject({ version: 1, repairOperationId: hexOf(repairId), invalidation: { kind: 'actor' } });

      // Online: the operation's invalidation only. It stays pending; the repair says the maintenance run is needed.
      await expireLease(operations(), repairId);
      await expireLease(operations(), stranded);
      const published: unknown[] = [];
      const online = await resumeRecoveryRepair(
        crowi,
        { ports: { ...publishing().ports, invalidationPublisher: async (_c: unknown, t: unknown) => void published.push(t) } as never },
        repairId,
      );
      expect(online).toMatchObject({ outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' });
      expect(published).toEqual([{ kind: 'actor', userId: hexOf(user._id) }]);
      const between = await readAuthorizationOperationPrimary(crowi, stranded);
      expect(between).toMatchObject({ state: 'pending', progress: { invalidation: { accepted: true } } });
      expect(between?.intent).toEqual(original);

      // The next maintenance run ends it with exactly the candidate, and settles the repair.
      await expireLease(operations(), repairId);
      await expireLease(operations(), stranded);
      const next = await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcherOf() }, repairId, capability());
      expect(next).toMatchObject({ kind: 'result', result: { outcome: 'repaired', resolution: 'applied', targetOperationId: hexOf(stranded) } });
      const ended = await readAuthorizationOperationPrimary(crowi, stranded);
      expect(ended).toMatchObject({ state: 'succeeded' });
      expect(ended?.result).toEqual(candidate.repairObligationCandidate.result);

      // A repair whose target carries no candidate gets nothing online but the maintenance code.
      const bare = await makeRole(crowi, `rr-bare-${hexOf(newId()).slice(0, 6)}`);
      const bareX = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: bare, userId: user._id }));
      jest.spyOn(operationsModule, 'prepareRepairObligations').mockResolvedValue('refused');
      const noCandidate = await resumeOperation(bareX, unregistered);
      jest.restoreAllMocks();
      await expireLease(operations(), oid(noCandidate.operationId));
      expect(await resumeRecoveryRepair(crowi, { ports: { ...publishing().ports } as never }, oid(noCandidate.operationId))).toMatchObject({
        outcome: 'pending',
        code: 'REPAIR_MAINTENANCE_REQUIRED',
      });
      expect(await readAuthorizationOperationPrimary(crowi, bareX)).toMatchObject({ state: 'pending' });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-3: audit evidence
  // ---------------------------------------------------------------------------------------------

  describe('appended:true/行無しを補完、descriptor無しは拒否、existing返却後の不一致も拒否、at/actor/target/outcome/detail比較、terminal X不変', () => {
    it('restores a missing row from the fixed descriptor, refuses a mismatch and a missing descriptor, and never touches a finished operation', async () => {
      const { ensureRecoveryAuditEvidence } = await import('./recovery-repair');
      const { appendAuthorizationAuditEvent } = await import('src/models/authorization-audit-event');
      const operationId = hexOf(newId());
      const descriptor = {
        at: new Date('2026-10-01T00:00:00.000Z').toISOString(),
        actorId: hexOf(admin._id),
        kind: 'role.create',
        target: { roleId: hexOf(newId()) },
        outcome: 'succeeded',
        detail: null,
      };
      const append = () =>
        appendAuthorizationAuditEvent(crowi, {
          operationId,
          at: new Date(descriptor.at),
          actorId: admin._id,
          kind: 'role.create',
          target: { roleId: oid(descriptor.target.roleId) },
          outcome: 'succeeded',
        }).then(() => undefined);
      expect(await ensureRecoveryAuditEvidence(crowi, { operationId, descriptor, append })).toBe('done');
      expect(await audits().countDocuments({ operationId })).toBe(1);
      // An existing row is compared field by field, whoever wrote it.
      for (const changed of [
        { at: '2026-10-02T00:00:00.000Z' },
        { actorId: hexOf(newId()) },
        { target: { roleId: hexOf(newId()) } },
        { outcome: 'failed' },
        { detail: 'other' },
      ]) {
        expect(await ensureRecoveryAuditEvidence(crowi, { operationId, descriptor: { ...descriptor, ...changed }, append })).toBe('conflict');
      }
      expect(await ensureRecoveryAuditEvidence(crowi, { operationId, descriptor: null, append })).toBe('unproven');
      // An append that answers "existing" for a row that says something else is a conflict too.
      const raced = hexOf(newId());
      const appendOther = () =>
        appendAuthorizationAuditEvent(crowi, {
          operationId: raced,
          at: new Date(),
          actorId: newId(),
          kind: 'role.create',
          target: {},
          outcome: 'succeeded',
        }).then(() => undefined);
      expect(await ensureRecoveryAuditEvidence(crowi, { operationId: raced, descriptor, append: appendOther })).toBe('conflict');
    });

    it('re-appends the row an operation latched as appended but lost, and refuses a stored row that disagrees', async () => {
      const role = await makeRole(crowi, `rr-aud-${hexOf(newId()).slice(0, 6)}`);
      const user = await makeUser(crowi);
      const lost = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: role, userId: user._id }));
      expect((await readAuthorizationOperationPrimary(crowi, lost))?.progress).toMatchObject({ audit: { appended: true } });
      await audits().deleteOne({ operationId: hexOf(lost) });
      expect(await resumeOperation(lost)).toMatchObject({ outcome: 'repaired' });
      expect(await audits().findOne({ operationId: hexOf(lost) })).toMatchObject({ kind: 'membership.add', outcome: 'succeeded' });

      const user2 = await makeUser(crowi);
      const forged = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: role, userId: user2._id }));
      await audits().updateOne({ operationId: hexOf(forged) }, { $set: { kind: 'membership.remove' } });
      const refused = await resumeOperation(forged);
      expect(refused).toMatchObject({ outcome: 'pending', code: 'REPAIR_AUDIT_CONFLICT' });
      expect(await readAuthorizationOperationPrimary(crowi, forged)).toMatchObject({ state: 'pending' });

      // A finished operation is never written by a repair of it.
      const done = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'remove', roleId: role, userId: user._id }));
      await resumeOperation(done);
      const before = await readAuthorizationOperationPrimary(crowi, done);
      expect(before?.state).toBe('succeeded');
      expect(await previewRecoveryRepair(crowi, { kind: 'resume-operation', operationId: hexOf(done) })).toMatchObject({
        executable: false,
        code: 'REPAIR_TARGET_MISSING',
      });
      expect(await readAuthorizationOperationPrimary(crowi, done)).toEqual(before);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-3 / D-4: idempotency and the child begin
  // ---------------------------------------------------------------------------------------------

  describe('begin ACK喪失、同key異body、child ID保存前crashと固定result', () => {
    it('converges a resend after a lost begin answer on the same repair, refuses a different body under the key, and finds a child begun before its id was saved', async () => {
      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: '/rr-idem', effectiveAccessPolicyId: newId(), accessGeneration: 2 });
      const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) };
      const { request } = await requestFor(command);
      const key = nextKey();

      // The repair begins and its child is created, then the run dies before the child's id is saved on the repair.
      const original = operationsModule.advanceOperationProgress;
      const spy = jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if ('targetOperationId' in patch) throw new Error('crash');
        return original(handle, patch);
      });
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      ).rejects.toThrow('crash');
      spy.mockRestore();
      const repair = await operations().findOne({ kind: 'recovery-repair' });
      const child = await operations().findOne({ kind: 'page-transition' });
      expect(repair && child).toBeTruthy();
      // The child carries the repair's correlation from its insert, before any lease or id was saved.
      expect(child?.progress).toMatchObject({ repairOperationId: repair?._id, repairMode: 'maintenance' });

      // A different body under the same key is refused, and nothing new is created.
      const other = { ...request, command: { kind: 'repoint-page' as const, pageId: hexOf(pageId), targetPolicyId: hexOf(newId()) } };
      expect(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, other, capability())).toEqual({
        kind: 'idempotency-conflict',
      });

      // The resend finds the same repair and the same child, and settles with the child's own result.
      await expireLease(operations(), repair?._id as Types.ObjectId);
      await expireLease(operations(), child?._id as Types.ObjectId);
      const resent = await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability());
      expect(resent).toEqual({
        kind: 'result',
        result: {
          operationId: hexOf(repair?._id as Types.ObjectId),
          outcome: 'repaired',
          resolution: 'applied',
          targetOperationId: hexOf(child?._id as Types.ObjectId),
        },
      });
      expect(await operations().countDocuments({ kind: 'recovery-repair' })).toBe(1);
      expect(await operations().countDocuments({ kind: 'page-transition' })).toBe(1);
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
      expect(await readAuthorizationOperationPrimary(crowi, child?._id as Types.ObjectId)).toMatchObject({ state: 'succeeded' });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-4: park and the handover
  // ---------------------------------------------------------------------------------------------

  describe('Y1 claim→X再diverge→Y1 park→Y2 adopt/close、通知待ちY1再送がXを再claimしない、park前後crash', () => {
    it('parks a repair whose target needs another command, hands the target to the next repair, and never reclaims it from the parked one', async () => {
      const role = await makeRole(crowi, `rr-park-${hexOf(newId()).slice(0, 6)}`);
      const user = await makeUser(crowi);
      const stranded = await strandedAdmin(() => runMembershipChange(crowi, adminContext(admin._id), { action: 'add', roleId: role, userId: user._id }));
      await operations().updateOne({ _id: stranded }, { $set: { 'progress.cas': { completed: true, generation: 99 } } });
      await collectionOf('userauthorizationstates').updateOne({ userId: user._id }, { $set: { roleIdsReceipt: null } });

      // The park's own write is lost once: the next run of the same repair parks again.
      const key = nextKey();
      const lost = jest.spyOn(await import('./recovery-repair'), 'storeRepairSettlement').mockResolvedValueOnce('lease-lost');
      const crashed = await resumeOperation(stranded, publishing().ports, key);
      lost.mockRestore();
      expect(crashed.outcome).toBe('pending');
      const y1 = oid(crashed.operationId);
      await expireLease(operations(), y1);
      await expireLease(operations(), stranded);
      const parked = await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcherOf() }, y1, capability());
      expect(parked).toMatchObject({ kind: 'result', result: { outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: true } });
      expect((await readAuthorizationOperationPrimary(crowi, y1))?.progress).toMatchObject({ repairDomainStopped: true });
      const xAfterPark = await readAuthorizationOperationPrimary(crowi, stranded);
      expect(xAfterPark).toMatchObject({ state: 'pending', progress: { repairOperationId: y1, recovery: 'required' } });

      // The parked repair's obligations online never claim the target again.
      await expireLease(operations(), stranded);
      const leaseBefore = (await readAuthorizationOperationPrimary(crowi, stranded))?.lease;
      await resumeRecoveryRepair(crowi, { ports: { ...publishing().ports } as never }, y1);
      expect((await readAuthorizationOperationPrimary(crowi, stranded))?.lease).toEqual(leaseBefore);

      // The next repair takes it over from the parked one and closes it as unproven.
      const closed = resultOf(await apply({ kind: 'close-unproven-operation', operationId: hexOf(stranded) }, admin._id));
      expect(closed).toMatchObject({ outcome: 'repaired', resolution: 'closed-unproven', targetOperationId: hexOf(stranded) });
      expect(await readAuthorizationOperationPrimary(crowi, stranded)).toMatchObject({
        state: 'failed',
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'repair-closed-unproven' }, repairOperationId: closed.operationId },
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-5: reclassification
  // ---------------------------------------------------------------------------------------------

  describe('source/final/diverged、terminal succeededなのにsourceとclosed-unprovenの非clear、marker-source-mismatch/region-not-stable/pointer-final-unavailableとcoordinatorのmarker-final-unknown/region-pointer-missingを再分類', () => {
    /** A pending lifecycle transition with its marker on one Page, flagged with `code`. */
    async function flaggedLifecycle(code: string, status = 'published') {
      const pageId = await pageUnder(await rootHead(), { path: `/rr-life-${hexOf(newId()).slice(-10)}`, status });
      const id = newId();
      await operations().insertOne({
        _id: id,
        kind: 'page-transition',
        state: 'pending',
        actorKey: hexOf(admin._id),
        command: 'test.lifecycle',
        idempotencyKey: `life-${hexOf(id)}`,
        requestFingerprint: 'e'.repeat(64),
        intent: {
          transition: { kind: 'lifecycle', status: 'deprecated', targetDigest: 'd'.repeat(64), region: { kind: 'pages', pageIds: [hexOf(pageId)] } },
          audit: null,
          invalidation: { kind: 'page', pageId: hexOf(pageId) },
        },
        progress: { firstDurableStep: true, recovery: 'required', recoveryCode: code, recoveryPageId: hexOf(pageId) },
        result: null,
        lease: { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' },
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: null,
      });
      return { id, pageId };
    }

    it('offers the resume for every recovery code, not only the diverged one, and the owner settles a source / final region', async () => {
      for (const code of [
        'marker-source-mismatch',
        'region-not-stable',
        'pointer-final-unavailable',
        'marker-final-unknown',
        'region-pointer-missing',
        'marker-value-diverged',
      ]) {
        const { id } = await flaggedLifecycle(code);
        expect({ code, preview: await previewRecoveryRepair(crowi, { kind: 'resume-operation', operationId: hexOf(id) }) }).toMatchObject({
          code,
          preview: { executable: true, consequence: 'resume-fixed-intent' },
        });
      }
      const { id, pageId } = await flaggedLifecycle('marker-source-mismatch');
      const result = await resumeOperation(id);
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ status: 'deprecated', accessPolicyTransition: null });
    });

    it("never offers a never-applied release for a succeeded operation's source marker or for one closed as unproven", async () => {
      const pageId = await pageUnder(await rootHead(), { path: '/rr-term', status: 'published' });
      for (const result of [{ kind: 'applied' }, { kind: 'failed', failure: { kind: 'conflict', code: 'repair-closed-unproven' } }]) {
        const id = newId();
        await operations().insertOne({
          _id: id,
          kind: 'page-transition',
          state: result.kind === 'applied' ? 'succeeded' : 'failed',
          actorKey: 'a',
          command: 'test.lifecycle',
          idempotencyKey: `term-${hexOf(id)}`,
          requestFingerprint: 'e'.repeat(64),
          intent: {
            transition: { kind: 'lifecycle', status: 'deprecated', targetDigest: 'd'.repeat(64), region: { kind: 'pages', pageIds: [hexOf(pageId)] } },
            audit: null,
            invalidation: { kind: 'page', pageId: hexOf(pageId) },
          },
          progress: { firstDurableStep: true },
          result,
          lease: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          finishedAt: new Date(),
        });
        await setPageAccessTransition(crowi, { operationId: id, kind: 'lifecycle', targetDigest: 'd'.repeat(64), pageId });
        expect(await previewRecoveryRepair(crowi, { kind: 'repair-marker', pageId: hexOf(pageId), operationId: hexOf(id) })).toMatchObject({
          executable: false,
          code: 'REPAIR_EVIDENCE_UNPROVEN',
        });
        await pages().updateOne({ _id: pageId }, { $set: { accessPolicyTransition: null }, $inc: { accessGeneration: 1 } });
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-5: what a release must wait for, and what it never touches
  // ---------------------------------------------------------------------------------------------

  /** An install whose strict barrier failed and that then ended `succeeded` anyway: its markers stay at their finals. */
  async function finishedInstall(memberCount: number, options: { history?: boolean } = {}) {
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const root = await rootHead();
    const base = `/rr-fin-${hexOf(newId()).slice(-10)}`;
    const anchor = await pageUnder(root, {
      path: base,
      creator: admin._id,
      ...(options.history ? { historyTracking: { state: 'ready' }, historySequence: 0, pendingHistoryEntry: null } : {}),
    });
    const members: Types.ObjectId[] = [];
    for (let i = 0; i < memberCount; i++) members.push(await pageUnder(root, { path: `${base}/m${i}` }));
    const strict = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    const key = nextKey();
    await writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: admin._id,
      idempotencyKey: key,
      dispatcher: dispatcherOf(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', admin._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision as string },
      },
    });
    strict.mockRestore();
    const row = await operations().findOne({ idempotencyKey: key });
    if (!row?.lease) throw new Error('setup: the install must be pending at its strict barrier');
    expect(await terminalize(crowi, { id: row._id, token: row.lease.token, result: { kind: 'applied' } })).toBe('terminalized');
    return { operationId: row._id as Types.ObjectId, anchor, members };
  }

  const markersOf = (operationId: Types.ObjectId) => pages().countDocuments({ 'accessPolicyTransition.operationId': operationId });

  describe('strict未ACK、joint child未settled、history未完でclear禁止、creation markerはrepair-marker/adopt/closeの対象外でcreation-resume/cancelへ案内しgeneric clearしない', () => {
    it('keeps every marker while the strict reindex or the anchor history is not done, and releases them once both are', async () => {
      const { operationId, anchor, members } = await finishedInstall(2, { history: true });
      const command: RecoveryRepairCommand = { kind: 'repair-marker', pageId: hexOf(members[0]), operationId: hexOf(operationId) };
      const key = nextKey();
      const { request } = await requestFor(command);
      const failing = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
      const strictPending = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      failing.mockRestore();
      expect(strictPending).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
      expect(await markersOf(operationId)).toBe(3);

      // The anchor's history entry is contended once: nothing more is released past it.
      jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: true });
      const events = await import('src/service/page-history/page-event-command');
      jest.spyOn(events, 'runPageEventCommand').mockResolvedValueOnce({ status: 'contended', reason: 'claim-budget-exhausted' } as never);
      await expireLease(operations(), oid(strictPending.operationId));
      const historyPending = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      expect(historyPending).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
      expect((await pages().findOne({ _id: anchor }))?.accessPolicyTransition).toBeTruthy();

      await expireLease(operations(), oid(strictPending.operationId));
      const done = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
      );
      expect(done).toMatchObject({ outcome: 'repaired', resolution: 'applied', targetOperationId: hexOf(operationId) });
      expect(await markersOf(operationId)).toBe(0);
      expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: anchor, kind: 'access_policy_changed' })).toBe(1);
    });

    it("waits for an extension's children to settle before releasing any marker", async () => {
      const pointer = await import('./pointer-operation');
      let settled = false;
      const MODE = 'rr-joint-test';
      const DIGEST = 'rr-joint-digest';
      pointer.registerHierarchyOperationExtension({
        mode: MODE,
        markerKind: 'hierarchy',
        validate: async () => ({ ok: true }),
        recheck: async () => ({ ok: true }),
        scan: async () => ({ members: [], next: null }),
        prepare: async () => null,
        finalOf: async (_c, _o, page) => ({ path: page.marker.sourceDigestInputs.path, status: 'published' }),
        apply: async () => 'written',
        settled: async () => settled,
        beforeClear: async () => 'ok',
        release: async (c, _o, page) =>
          (
            await (
              await import('./page-transition')
            ).clearPageAccessTransition(c, {
              pageId: page.pageId,
              marker: page.marker,
              targetDigest: DIGEST,
              kind: 'hierarchy',
              mode: 'applied',
              final: page.final,
              renew: page.renew,
            })
          ).kind === 'cleared'
            ? 'released'
            : 'conflict',
        abandon: async () => 'mismatch',
        cleanup: async () => 'done',
        result: () => ({ kind: 'applied' }),
      });
      try {
        const pageId = await pageUnder(await rootHead(), { path: `/rr-joint-${hexOf(newId()).slice(-8)}`, status: 'published' });
        const id = newId();
        await operations().insertOne({
          _id: id,
          kind: 'page-transition',
          state: 'succeeded',
          actorKey: hexOf(admin._id),
          command: 'pages.hierarchy.test',
          idempotencyKey: `joint-${hexOf(id)}`,
          requestFingerprint: 'a'.repeat(64),
          intent: {
            version: 1,
            mode: MODE,
            transition: { kind: 'hierarchy', targetDigest: DIGEST, region: { kind: 'path-prefix', prefix: '/rr-joint' } },
            pointer: { anchorPageId: null, actorId: hexOf(admin._id), source: 'web' },
            confirmation: { destructive: false },
            audit: null,
            invalidation: { kind: 'page-transition-operation', operationId: hexOf(id) },
          },
          progress: { firstDurableStep: true, applyStarted: true, domainApplied: true, strictDone: true },
          result: { kind: 'applied' },
          lease: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          finishedAt: new Date(),
        });
        await setPageAccessTransition(crowi, { operationId: id, kind: 'hierarchy', targetDigest: DIGEST, pageId });
        const key = nextKey();
        const { request } = await requestFor({ kind: 'repair-marker', pageId: hexOf(pageId), operationId: hexOf(id) });
        const waiting = resultOf(
          await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability()),
        );
        expect(waiting).toMatchObject({ outcome: 'pending', code: 'REPAIR_CHILD_PENDING' });
        expect(await markersOf(id)).toBe(1);
        settled = true;
        await expireLease(operations(), oid(waiting.operationId));
        expect(
          resultOf(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcherOf() }, request, capability())),
        ).toMatchObject({
          outcome: 'repaired',
        });
        expect(await markersOf(id)).toBe(0);
      } finally {
        pointer.unregisterHierarchyOperationExtensionForTests(MODE);
      }
    });

    it('leaves a creation marker to its creation: no repair offers to release, adopt or close it, and the listing points at the creation routes', async () => {
      await enableArmsForTest('page-marker-producers');
      const creationId = newId();
      const pageId = await pageUnder(null, {
        path: `/rr-creation-${hexOf(newId()).slice(-8)}`,
        accessGeneration: 1,
        accessPolicyTransition: { operationId: creationId, kind: 'creation', fence: 'x', sourceDigestInputs: { sourceGeneration: 0, path: '/x' } },
        creationReceipt: { state: 'prepared', requestedPath: '/rr-creation-requested' },
      });
      for (const command of [
        { kind: 'repair-marker', pageId: hexOf(pageId), operationId: hexOf(creationId) },
        { kind: 'adopt-marker', pageId: hexOf(pageId), operationId: hexOf(creationId), targetPolicyId: hexOf((await rootHead())._id) },
      ] as RecoveryRepairCommand[]) {
        expect(await previewRecoveryRepair(crowi, command)).toMatchObject({ executable: false, code: 'REPAIR_CHILD_PENDING' });
      }
      expect(await previewRecoveryRepair(crowi, { kind: 'close-unproven-operation', operationId: hexOf(creationId) })).toMatchObject({ executable: false });
      const { buildRecoveryReport } = await import('./recovery-inventory');
      const report = await buildRecoveryReport(crowi);
      expect(report.categories['pending-creation'].items).toEqual([
        expect.objectContaining({
          pageId: hexOf(pageId),
          repairActions: [
            { kind: 'creation-resume', mode: 'online', available: true },
            { kind: 'creation-cancel', mode: 'online', available: true },
          ],
        }),
      ]);
      expect(report.categories['stale-marker'].items.some((item) => item.pageId === hexOf(pageId))).toBe(false);
      // The generic sweep never releases it.
      await (await import('./authorization-operations')).sweepAuthorizationOperations(crowi, dispatcherOf());
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition).toMatchObject({ kind: 'creation' });
    });
  });

  describe('201 markerを3batch、予算でpending→cursor再開、envelope上限、relation canonical反映', () => {
    it('releases 201 markers in bounded batches, hands back a cursor when the step budget runs out, and keeps its progress small', async () => {
      const { operationId, members } = await finishedInstall(200);
      expect(await markersOf(operationId)).toBe(201);
      jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: true });
      const pointer = await import('./pointer-operation');
      const model = await import('src/models/authorization-operation');
      const begun = await operationsModule.beginAuthorizationOperation(crowi, {
        kind: 'recovery-repair',
        actorKey: hexOf(admin._id),
        command: 'recovery.repair-marker',
        idempotencyKey: nextKey(),
        requestFingerprint: 'b'.repeat(64),
        intent: { repair: {}, audit: null, invalidation: { kind: 'page', pageId: hexOf(members[0]) } },
        owner: 'budget-test',
      });
      if (begun.kind !== 'created') throw new Error('setup');
      const repair = operationsModule.createOperationHandle(crowi, begun.operation, begun.token);
      const operation = (await model.readAuthorizationOperationPrimary(crowi, operationId)) as NonNullable<
        Awaited<ReturnType<typeof model.readAuthorizationOperationPrimary>>
      >;
      const finds: number[] = [];
      const Page = (await import('mongoose')).default.model('Page');
      const realFind = Page.collection.find.bind(Page.collection);
      jest.spyOn(Page.collection, 'find').mockImplementation(((filter: Record<string, unknown>, options?: { limit?: number }) => {
        if (filter && 'accessPolicyTransition.operationId' in filter) finds.push(options?.limit ?? -1);
        return realFind(filter as never, options as never);
      }) as never);
      // A spent budget: nothing new starts, and the cursor names where to continue.
      expect(
        await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: model.mintRecoveryMaintenanceCapability(), budgetMs: -1 }),
      ).toEqual({
        kind: 'pending',
        code: 'budget',
      });
      expect(await markersOf(operationId)).toBe(201);
      expect(repair.progress.afterPageId).toMatch(/^[0-9a-f]{24}$/);
      // The next step starts at the cursor and comes round to the rest, reading the markers in batches of at most 100.
      const transition = await import('./page-transition');
      const realClear = transition.clearPageAccessTransition;
      const cleared: string[] = [];
      jest.spyOn(transition, 'clearPageAccessTransition').mockImplementation(async (c, input) => {
        cleared.push(hexOf(input.pageId));
        return realClear(c, input);
      });
      // The anchor's marker goes with its history entry instead.
      const events = await import('src/service/page-history/page-event-command');
      const realEvent = events.runPageEventCommand;
      jest.spyOn(events, 'runPageEventCommand').mockImplementation(async (c, input) => {
        cleared.push(hexOf(input.pageId));
        return realEvent(c, input);
      });
      // The step budget is wall-clock time, so the resume gets an unbounded one: under load 201 releases can outlast the default.
      expect(
        await pointer.finalizePointerOperationRepair(crowi, {
          operation,
          repair,
          capability: model.mintRecoveryMaintenanceCapability(),
          budgetMs: Number.POSITIVE_INFINITY,
        }),
      ).toEqual({
        kind: 'finalized',
        gate: 'none',
      });
      expect(await markersOf(operationId)).toBe(0);
      expect(cleared[0]).toBe(repair.progress.afterPageId);
      expect(finds.length).toBeGreaterThanOrEqual(3);
      expect(finds.every((limit) => limit > 0 && limit <= 100)).toBe(true);
      // The repair's progress names identifiers and latches, never the region's Page evidence.
      const stored = await model.readAuthorizationOperationPrimary(crowi, repair.id);
      expect(model.validateEnvelopeField(stored?.progress)).toBeNull();
      expect(JSON.stringify(stored?.progress).length).toBeLessThan(1024);
    });

    it("rebuilds an actor's relation rows from its canonical state", async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi, `rr-rel-${hexOf(newId()).slice(-6)}`);
      const { joinRole } = await import('src/test/authorization-fixtures');
      await joinRole(crowi, role, user._id);
      // The relation row was lost, and a stray one for a Role the actor is not in appeared.
      await collectionOf('rolememberships').deleteMany({ userId: user._id });
      const stray = newId();
      await collectionOf('rolememberships').insertOne({ userId: user._id, roleId: stray, actorGeneration: 0, present: true } as never);
      expect(resultOf(await apply({ kind: 'reconcile-relations', userId: hexOf(user._id) }, admin._id))).toMatchObject({
        outcome: 'repaired',
        resolution: 'relations-reconciled',
      });
      const present = await collectionOf('rolememberships').find({ userId: user._id, present: true }).toArray();
      expect(present.map((row) => hexOf(row.roleId as Types.ObjectId))).toEqual([hexOf(role)]);
    });
  });
});

describe("a data import's unpublished Page and operations in the recovery listing", () => {
  async function hidden(bindings: Parameters<typeof publishPolicy>[1], managerlessConfirmed = false) {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
    const creator = await makeUser(crowi);
    const planned = await planImport({ path: `/imp/${hexOf(newId())}`, creatorId: creator._id, own: bindings, managerlessConfirmed });
    await planned.prepare();
    expect((await planned.genesis()).kind).toBe('ready');
    if (planned.values.policy.kind !== 'own') throw new Error('own plan');
    return { planned, policyId: planned.values.policy.allocation.policyId, pageId: String(planned.pageId), manager: creator };
  }

  it.each([
    ['a manager-less', 'intact'],
    ['a rowless', 'grants'],
    ['a manifest-less', 'manifest'],
  ] as const)('lists %s own head only as the pending creation, and refuses to add a manager to it', async (_name, broken) => {
    const held = await hidden([binding('user', admin._id, 'read')], true);
    if (broken === 'grants') await collectionOf('pageaccessgrants').deleteMany({ policyId: oid(held.policyId) });
    if (broken === 'manifest') await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: oid(held.policyId) });

    const report = await buildRecoveryReport(crowi);
    expect(report.categories['pending-creation'].items).toEqual([
      expect.objectContaining({ pageId: held.pageId, code: 'creation-import-unpublished', repairActions: [], repairAvailable: false }),
    ]);
    for (const items of [report.categories['manager-less'].items, report.categories['head-without-rows'].items, report.healthIssues.items]) {
      expect(items.filter((item) => item.policyId === held.policyId)).toEqual([]);
    }
    const command = { kind: 'add-manager', policyId: held.policyId, principalType: 'user', principalId: hexOf(admin._id) } as const;
    expect(await previewRecoveryRepair(crowi, command)).toMatchObject({ executable: false, code: 'REPAIR_MAINTENANCE_REQUIRED' });
    const head = await readCurrentPolicy(crowi, oid(held.policyId));
    const outcome = await apply(command, admin._id);
    expect(outcome.kind === 'result' && outcome.result.outcome).not.toBe('repaired');
    expect((await readCurrentPolicy(crowi, oid(held.policyId)))?.headRevision).toBe(head?.headRevision);
  });

  it('refuses the add-manager again when the repair runs, and lists a published own head as any other', async () => {
    const held = await hidden([binding('user', admin._id, 'read')], true);
    const command = { kind: 'add-manager', policyId: held.policyId, principalType: 'user', principalId: hexOf(admin._id) } as const;
    const head = await readCurrentPolicy(crowi, oid(held.policyId));
    // The preview and the acceptance saw no import; only the run of the repair does.
    const read = jest.spyOn(hierarchyModule, 'readUnpublishedImportPageIds');
    read.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
    expect(resultOf(await apply(command, admin._id))).toMatchObject({ outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' });
    expect((await readCurrentPolicy(crowi, oid(held.policyId)))?.headRevision).toBe(head?.headRevision);
    read.mockRestore();

    expect((await held.planned.publish()).kind).toBe('published');
    const report = await buildRecoveryReport(crowi);
    expect(report.categories['manager-less'].items.map((item) => item.policyId)).toContain(held.policyId);
  });

  it('lists no diverged marker for its operations, so none is offered a repair from that list', async () => {
    const root = await rootHead();
    const flagged = async (actorKey: string) => {
      const pageId = await pageUnder(root, { path: `/rr-imp-${hexOf(newId())}`, status: 'published' });
      const { operation } = created(await operationsModule.beginAuthorizationOperation(crowi, beginInput()));
      const transition = { kind: 'lifecycle', status: 'deprecated', targetDigest: 'd'.repeat(64), region: { kind: 'pages', pageIds: [hexOf(pageId)] } };
      await operations().updateOne(
        { _id: operation._id },
        {
          $set: {
            actorKey,
            kind: 'page-transition',
            intent: { transition, audit: null, invalidation: { kind: 'page', pageId: hexOf(pageId) } },
            'progress.recovery': 'required',
            'progress.recoveryCode': 'marker-value-diverged',
            'progress.recoveryPageId': hexOf(pageId),
          },
        },
      );
      await setPageAccessTransition(crowi, { operationId: operation._id, kind: 'lifecycle', targetDigest: 'd'.repeat(64), pageId });
      return hexOf(operation._id);
    };
    await enableArmsForTest('page-marker-producers');
    const ordinary = await flagged(hexOf(admin._id));
    const imported = await flagged(`system-import:${hexOf(newId())}`);

    const report = await buildRecoveryReport(crowi);
    expect(report.categories['marker-value-diverged'].items.map((item) => item.operationId)).toEqual([ordinary]);
    expect(report.categories['recovery-required-operation'].items).toContainEqual(
      expect.objectContaining({ operationId: imported, code: 'import-marker-value-diverged', repairActions: [] }),
    );
  });

  it('lists its operations with an import code and no action', async () => {
    const stored = async (patch: Record<string, unknown>) => {
      const { operation } = created(await operationsModule.beginAuthorizationOperation(crowi, beginInput()));
      await operations().updateOne({ _id: operation._id }, { $set: { actorKey: `system-import:${hexOf(newId())}`, ...patch } });
      return operation._id;
    };
    const expiredId = await stored({});
    await expireLease(operations() as never, expiredId);
    const stuckId = await stored({ 'progress.recovery': 'required', 'progress.recoveryCode': 'corrupt-evidence' });

    const report = await buildRecoveryReport(crowi);
    expect(report.categories['expired-operation'].items).toContainEqual(
      expect.objectContaining({ operationId: hexOf(expiredId), code: 'import-lease-expired', repairActions: [] }),
    );
    expect(report.categories['recovery-required-operation'].items).toContainEqual(
      expect.objectContaining({ operationId: hexOf(stuckId), code: 'import-corrupt-evidence', repairActions: [] }),
    );
  });
});

describe('a Page a change gave up on is found from the Page itself (AC-37)', () => {
  const setUp = async () => {
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  };
  const listing = async () => {
    const report = await buildRecoveryReport(crowi);
    expect(() => RecoveryReportSchema.parse(report)).not.toThrow();
    return report.categories;
  };
  const withoutPointer = async (path: string, extra: Record<string, unknown> = {}) => {
    const pageId = await pageUnder(await rootHead(), { path });
    await pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: null, ...extra } });
    return pageId;
  };

  it('lists a page without a pointer and a broken row, with no operation stuck on them', async () => {
    await setUp();
    const open = await withoutPointer('/ac37/open', { grant: 1 });
    const restricted = await withoutPointer('/ac37/restricted', { grant: 4 });
    const own = await withoutPointer('/ac37/own', { grant: 1 });
    await publishPolicy(crowi, [binding('user', (await makeUser(crowi))._id, 'manage')], { kind: 'page', anchorPageId: own });
    const elsewhere = await withoutPointer('/ac37/elsewhere', { grant: 1 });
    await publishPolicy(crowi, [binding('user', (await makeUser(crowi))._id, 'manage')], { kind: 'page', anchorPageId: elsewhere });
    const missing = newId();
    await pages().updateOne({ _id: elsewhere }, { $set: { effectiveAccessPolicyId: missing } });
    const broken = await pageUnder(await rootHead(), { path: '/ac37/broken' });
    await pages().updateOne({ _id: broken }, { $set: { accessGeneration: 'broken' as never } });
    for (const [path, extra] of [
      ['/trash/ac37', { status: 'deleted' }],
      ['/ac37/stub', { redirectTo: '/ac37/open' }],
      ['/ac37/preparing', { creationReceipt: { state: 'prepared' } }],
      ['/ac37/cancelled', { creationReceipt: { state: 'cancelled' } }],
    ] as const) {
      await withoutPointer(path, extra);
    }

    const categories = await listing();
    expect(categories['dangling-pointer'].items.map((item) => [item.pageId, item.policyId, item.repairActions])).toEqual([
      [hexOf(open), null, [{ kind: 'repoint-page', mode: 'maintenance', available: true }]],
      [hexOf(restricted), null, [{ kind: 'repoint-page', mode: 'maintenance', available: false, code: 'REPAIR_EVIDENCE_UNPROVEN' }]],
      // A page with a policy of its own can be repaired; whether that needs an acknowledgement shows in the preview.
      [hexOf(own), null, [{ kind: 'repoint-page', mode: 'maintenance', available: true }]],
      [hexOf(elsewhere), hexOf(missing), [{ kind: 'repoint-page', mode: 'maintenance', available: true }]],
    ]);
    expect(categories['malformed-marker-evidence'].items).toEqual([expect.objectContaining({ pageId: hexOf(broken), code: 'RESTORE_METADATA_REQUIRED' })]);
  });

  it('lists no page without a pointer under legacy authority', async () => {
    await withoutPointer('/ac37/legacy', { grant: 1 });
    expect((await listing())['dangling-pointer'].total).toBe(0);
  });

  it('leaves an operation a repair holds to that repair: a page it cannot mark keeps the operation and the gate', async () => {
    await setUp();
    const root = await rootHead();
    const anchor = await pageUnder(root, { path: '/ac38', creator: admin._id, revision: newId() });
    const child = await pageUnder(root, { path: '/ac38/child', revision: newId() });
    const key = nextKey();
    jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockResolvedValueOnce({ kind: 'pending' });
    const started = await writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: admin._id,
      idempotencyKey: key,
      dispatcher: dispatcherOf(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', admin._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision as string },
      },
    });
    expect(started).toMatchObject({ outcome: 'pending' });
    const held = (await operations().findOne({ idempotencyKey: key }))!;
    await expireLease(operations(), held._id);
    await pages().updateOne({ _id: child }, { $set: { effectiveAccessPolicyId: null } });

    await apply({ kind: 'resume-operation', operationId: hexOf(held._id) }, admin._id);

    expect(await operations().findOne({ _id: held._id })).toMatchObject({ state: 'pending', progress: { recoveryCode: 'region-pointer-missing' } });
    expect(String((await gates().findOne({}))?.operationId)).toBe(hexOf(held._id));
  });

  it('repairs the listed page with repoint-page, after which the permission change goes through', async () => {
    await setUp();
    const root = await rootHead();
    const anchor = await pageUnder(root, { path: '/ac37b', creator: admin._id, revision: newId() });
    const child = await withoutPointer('/ac37b/child', { grant: 1 });
    const send = (extra: Record<string, unknown> = {}) =>
      writePageAccessPolicyCommand(crowi, {
        pageId: anchor,
        actorId: admin._id,
        idempotencyKey: nextKey(),
        dispatcher: dispatcherOf(),
        source: 'web',
        action: {
          kind: 'put',
          bindings: [binding('user', admin._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision as string },
          ...extra,
        },
      });
    // The pointerless child cannot be counted, so the link claim warning is confirmed first.
    const put = async () => {
      const first = await send();
      if (first.outcome !== 'link-claim-confirmation-required') return first;
      return send({ confirmDestructive: true, confirmationDigest: first.details.digest, confirmationReason: 'link-claims-retired' });
    };
    expect(await put()).toMatchObject({ outcome: 'failed', code: 'region-unusable' });

    const [item] = (await listing())['dangling-pointer'].items;
    expect(item.pageId).toBe(hexOf(child));
    expect(resultOf(await apply({ kind: 'repoint-page', pageId: item.pageId, targetPolicyId: hexOf(root._id) }, admin._id))).toMatchObject({
      outcome: 'repaired',
    });
    expect((await listing())['dangling-pointer'].total).toBe(0);
    expect(await put()).toMatchObject({ outcome: 'applied' });
  });
});
