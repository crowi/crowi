import type { RecoveryRepairCommand } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import { AuthorizationModelValidationError } from 'src/models/authorization-model-support';
import * as operationModel from 'src/models/authorization-operation';
import { beginAuthorizationOperationRow, claimOperationForRepair, readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModule from 'src/models/pointer-operation-gate';
import { readEveryoneRole } from 'src/models/role';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as eventCommandModule from 'src/service/page-history/page-event-command';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newDriverFailure,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as captureModule from './access-change-capture';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as anchorResolverModule from './anchor-resolver';
import type { AuthorizationOperationPorts } from './authorization-operations';
import * as operationsModule from './authorization-operations';
import * as transitionModule from './page-transition';
import { computeFence, setPageAccessTransition } from './page-transition';
import { buildRecoveryReport } from './recovery-inventory';
import { previewRecoveryRepair } from './recovery-repair';
import { openRecoveryMaintenance, resumeMaintenanceRecoveryRepair, runMaintenanceRecoveryRepair } from './recovery-repair-maintenance';
import * as pageModule from './recovery-repair-page';
import { readRecoveryPageMetadata, repairDivergedPageUnderAccessTransition } from './recovery-repair-page';

/**
 * The Page side of the recovery repair (D-5 / D-6 / D-8): the diverged write under an operation's own marker, the
 * `recovery-pointer` re-point of one broken pointer, and the adoption of a marker no known operation can finish —
 * each against real Page rows, with crashes injected at the boundaries the spec names.
 */

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const revisions = () => collectionOf('revisions' as never);
const gates = () => collectionOf('pointeroperationgates' as never);

let keySeq = 0;
const nextKey = () => `page-repair-${Date.now()}-${keySeq++}`;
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

async function requestFor(command: RecoveryRepairCommand) {
  const preview = await previewRecoveryRepair(crowi, command);
  return {
    preview,
    request: {
      command,
      expected: preview.expected,
      confirmationDigest: preview.confirmationDigest,
      confirm: true as const,
      ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
    },
  };
}

async function apply(command: RecoveryRepairCommand, options: { key?: string; actorId?: Types.ObjectId } = {}) {
  const { request } = await requestFor(command);
  return runMaintenanceRecoveryRepair(
    crowi,
    { actorId: options.actorId ?? admin._id, idempotencyKey: options.key ?? nextKey(), dispatcher: dispatcher() },
    request,
    capability(),
  );
}

const resultOf = (outcome: Awaited<ReturnType<typeof apply>>) => {
  if (outcome.kind !== 'result') throw new Error(`expected a result, got ${JSON.stringify(outcome)}`);
  return outcome.result;
};

/** A "follows the default" policy of `owner`, anchored on `pageId`: it stores only the owner and composes the root in. */
async function publishFollowsDefault(owner: Types.ObjectId, pageId: Types.ObjectId): Promise<PolicySnapshotHead> {
  const rows = [binding('user', owner, 'manage')];
  const canonical = canonicalizeBindings(rows as never, { followsDefault: true });
  const policyId = newId();
  const policyRevision = hexOf(newId());
  await collectionOf('pageaccesspolicies').insertOne({
    _id: policyId,
    scopeKey: `page:${hexOf(pageId)}`,
    anchorPageId: pageId,
    headRevision: policyRevision,
    authorizationEpoch: 1,
    headPrincipals: [...canonical.principalKeys],
  });
  await collectionOf('pageaccesssnapshotmanifests').insertOne({
    policyId,
    policyRevision,
    digest: canonical.digest,
    principalKeys: [...canonical.principalKeys],
    bindingCount: 1,
    state: 'complete',
  });
  await collectionOf('pageaccessgrants').insertOne({ policyId, policyRevision, ...rows[0] });
  const head = await readCurrentPolicy(crowi, policyId);
  if (!head) throw new Error('setup: no follows-default policy');
  return head;
}

const uniquePath = (label: string) => `/${label}-${hexOf(newId()).slice(-10)}`;

/** An install of a policy on `anchor` that stopped after marking its region, before any final was written. */
async function stoppedInstall(owner: Types.ObjectId, memberCount = 1) {
  // Each stopped install keeps the topology gate; a fresh one needs it free.
  await gates().deleteMany({});
  const root = await rootHead();
  const anchorPath = uniquePath('div');
  const anchor = await pageUnder(root, { path: anchorPath, creator: owner });
  const members: Types.ObjectId[] = [];
  for (let i = 0; i < memberCount; i++) members.push(await pageUnder(root, { path: `${anchorPath}/m${i}`, grantedUsers: [newId(), newId()] }));
  const state = await readPageAccessPolicyState(crowi, anchor);
  if (!state || state.kind !== 'inherited') throw new Error('setup: not inherited');
  const key = nextKey();
  const write = jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch').mockRejectedValueOnce(new Error('stopped'));
  await expect(
    writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: owner,
      idempotencyKey: key,
      dispatcher: dispatcher(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', owner, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
      },
    }),
  ).rejects.toThrow('stopped');
  write.mockRestore();
  const operation = await operations().findOne({ idempotencyKey: key });
  if (!operation) throw new Error('setup: no operation');
  await expireLease(operations(), operation._id);
  return { operationId: operation._id as Types.ObjectId, anchor, members, root };
}

/** A pending lifecycle transition over the given Pages, marked on each, flagged for a person. */
async function pendingLifecycle(pageIds: Types.ObjectId[], options: { flagged?: boolean } = {}) {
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
      transition: { kind: 'lifecycle', status: 'deprecated', targetDigest: 'd'.repeat(64), region: { kind: 'pages', pageIds: pageIds.map(hexOf) } },
      audit: null,
      invalidation: { kind: 'page', pageId: hexOf(pageIds[0]) },
    },
    progress: {
      firstDurableStep: true,
      applyStarted: true,
      ...(options.flagged === false ? {} : { recovery: 'required', recoveryCode: 'marker-source-mismatch' }),
    },
    result: null,
    lease: { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' },
    createdAt: new Date(),
    updatedAt: new Date(),
    finishedAt: null,
  });
  for (const pageId of pageIds) {
    const set = await setPageAccessTransition(crowi, { operationId: id, kind: 'lifecycle', targetDigest: 'd'.repeat(64), pageId });
    if (set.kind !== 'set') throw new Error(`setup: marker ${set.kind}`);
  }
  return id;
}

/** A Page holding a marker of an operation that does not exist. */
async function orphanMarked(path = uniquePath('orphan'), fields: Record<string, unknown> = {}) {
  const root = await rootHead();
  const pageId = await pageUnder(root, { path, ...fields });
  const set = await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
  if (set.kind !== 'set') throw new Error('setup: marker');
  const row = await pages().findOne({ _id: pageId });
  return {
    pageId,
    root,
    oldOperationId: (row?.accessPolicyTransition as { operationId: Types.ObjectId }).operationId,
    generation: row?.accessGeneration as number,
  };
}

beforeEach(async () => {
  admin = await makeAdmin();
  await enableArmsForTest('page-marker-producers');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
});

afterEach(async () => {
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
  await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents');
  await revisions().deleteMany({});
  await gates().deleteMany({});
  await resetNonRootPolicies();
});

describe('recovery page repair', () => {
  // ---------------------------------------------------------------------------------------------
  // D-5: the diverged write
  // ---------------------------------------------------------------------------------------------

  describe('overwrite fieldのmissing/null/value、stored-order array、preserve mismatch/foreign fence/renew loss、Revision不変', () => {
    /** The stopped install claimed by a repair, its one member diverged with `pointer` (absent when undefined). */
    async function divergedMember(pointer: Types.ObjectId | null | 'absent') {
      const { operationId, members } = await stoppedInstall(admin._id);
      const member = members[0];
      const revision = newId();
      await pages().updateOne({ _id: member }, { $set: { revision } });
      if (pointer === 'absent') await pages().updateOne({ _id: member }, { $unset: { effectiveAccessPolicyId: '' } });
      else await pages().updateOne({ _id: member }, { $set: { effectiveAccessPolicyId: pointer } });
      const claimed = await claimOperationForRepair(crowi, { id: operationId, repairOperationId: newId(), owner: 'test', capability: capability() });
      if (claimed.kind !== 'claimed') throw new Error(`setup: claim ${claimed.kind}`);
      const observed = await readRecoveryPageMetadata(crowi, member);
      if (observed.kind !== 'readable') throw new Error('setup: unreadable');
      return { operationId, member, token: claimed.token, observed: observed.evidence, revision };
    }

    it('writes the fixed final over a missing, null or foreign pointer, keeps the content and every preserved field, and pins the stored order', async () => {
      for (const pointer of ['absent', null, newId()] as const) {
        const { operationId, member, token, observed, revision } = await divergedMember(pointer);
        const before = await pages().findOne({ _id: member });
        expect(await repairDivergedPageUnderAccessTransition(crowi, { operationId, token, pageId: member, observed, capability: capability() })).toBe(
          'written',
        );
        const after = await pages().findOne({ _id: member });
        const operation = await readAuthorizationOperationPrimary(crowi, operationId);
        const target = (operation?.intent as { pointer: { targetPolicyId: string } }).pointer.targetPolicyId;
        expect({ pointer: hexOf(after?.effectiveAccessPolicyId), path: after?.authorizationPath }).toEqual({ pointer: target, path: before?.path });
        // Nothing else moved: the content pointer, the stored-order array, the marker and the generation.
        expect(after?.revision).toEqual(revision);
        expect(after?.grantedUsers).toEqual(before?.grantedUsers);
        expect(after?.accessPolicyTransition).toEqual(before?.accessPolicyTransition);
        expect(after?.accessGeneration).toBe(before?.accessGeneration);
      }
    });

    it("writes nothing when a preserved field moved, the marker is another operation's, or the lease is gone", async () => {
      const preserved = await divergedMember(newId());
      await pages().updateOne(
        { _id: preserved.member },
        { $set: { grantedUsers: [...((await pages().findOne({ _id: preserved.member }))?.grantedUsers ?? [])].reverse() } },
      );
      const reordered = await readRecoveryPageMetadata(crowi, preserved.member);
      if (reordered.kind !== 'readable') throw new Error('unreadable');
      const before = await pages().findOne({ _id: preserved.member });
      expect(
        await repairDivergedPageUnderAccessTransition(crowi, {
          operationId: preserved.operationId,
          token: preserved.token,
          pageId: preserved.member,
          observed: reordered.evidence,
          capability: capability(),
        }),
      ).toBe('not-repairable');
      expect(await pages().findOne({ _id: preserved.member })).toEqual(before);

      const foreign = await divergedMember(newId());
      const other = await divergedMember(newId());
      expect(
        await repairDivergedPageUnderAccessTransition(crowi, {
          operationId: foreign.operationId,
          token: foreign.token,
          pageId: other.member,
          observed: other.observed,
          capability: capability(),
        }),
      ).toBe('marker-conflict');

      const lost = await divergedMember(newId());
      expect(
        await repairDivergedPageUnderAccessTransition(crowi, {
          operationId: lost.operationId,
          token: 'not-the-token',
          pageId: lost.member,
          observed: lost.observed,
          capability: capability(),
        }),
      ).toBe('lease-lost');
      // A Page that moved between the read and the write matches nothing and is reported once.
      const raced = await divergedMember(newId());
      await pages().updateOne({ _id: raced.member }, { $set: { effectiveAccessPolicyId: newId() } });
      expect(
        await repairDivergedPageUnderAccessTransition(crowi, {
          operationId: raced.operationId,
          token: raced.token,
          pageId: raced.member,
          observed: raced.observed,
          capability: capability(),
        }),
      ).toBe('zero-match');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-6: the recovery pointer
  // ---------------------------------------------------------------------------------------------

  describe('MANAGE無しactive adminのdangling pointerを `recovery-pointer` variantで修復（観測pointerでmarkし `region-pointer-missing` にならない、元policy不在でもR-3でabandonしない）、非admin/capability欠損/健康pointer/別Page・target拒否、通常MANAGE拒否を保持、`resolveNearestAnchor` の事前unavailableはmarkゼロ、mark後失敗→同ID再開、pointer適用後/clear前の停止は健康なown finalから再開', () => {
    it('re-points a dangling pointer without MANAGE over anything, and keeps the ordinary MANAGE check', async () => {
      const root = await rootHead();
      // An anchor only another user manages: the administrator holds no MANAGE anywhere on this path.
      const owner = await makeUser(crowi);
      const anchorId = newId();
      const anchorHead = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      const base = uniquePath('nomanage');
      await pageUnder(anchorHead, { _id: anchorId, path: base, creator: owner._id });
      const pageId = await pageUnder(anchorHead, { path: `${base}/dangling`, effectiveAccessPolicyId: newId(), accessGeneration: 6 });
      const result = resultOf(await apply({ kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(anchorHead._id) }));
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({
        effectiveAccessPolicyId: anchorHead._id,
        accessPolicyTransition: null,
        accessGeneration: 8,
      });
      const child = await readAuthorizationOperationPrimary(crowi, oid(result.targetOperationId as string));
      expect(child).toMatchObject({ kind: 'page-transition', state: 'succeeded', progress: { repairOperationId: oid(result.operationId) } });
      // A Page with no pointer at all under model authority is broken too, and is marked with its observed (missing) pointer.
      const missing = await pageUnder(root, { path: uniquePath('missing') });
      await pages().updateOne({ _id: missing }, { $unset: { effectiveAccessPolicyId: '' } });
      expect(resultOf(await apply({ kind: 'repoint-page', pageId: hexOf(missing), targetPolicyId: hexOf(root._id) }))).toMatchObject({ outcome: 'repaired' });
      expect(await pages().findOne({ _id: missing })).toMatchObject({ effectiveAccessPolicyId: root._id });

      // The ordinary command still requires MANAGE: the administrator is refused there.
      const state = await readPageAccessPolicyState(crowi, pageId);
      const refused = await writePageAccessPolicyCommand(crowi, {
        pageId,
        actorId: admin._id,
        idempotencyKey: nextKey(),
        dispatcher: dispatcher(),
        source: 'web',
        action: {
          kind: 'put',
          bindings: [binding('user', admin._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: { policyId: hexOf(anchorHead._id), headRevision: (state as { effective: { headRevision: string } }).effective.headRevision },
        },
      });
      // Not even readable to the administrator: refused as hidden, never applied.
      expect(['forbidden', 'hidden']).toContain(refused.outcome);
    });

    it('records on a tracked Page that a repair made it follow its canonical anchor, naming no Page as the cause', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, {
        path: uniquePath('tracked'),
        effectiveAccessPolicyId: newId(),
        historyTracking: { state: 'ready', trackingStartedAt: new Date() },
        historySequence: 0,
      });
      const result = resultOf(await apply({ kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) }));
      expect(result).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      const entries = await collectionOf('pagehistoryevents' as never)
        .find({ page: pageId, kind: 'access_policy_changed' })
        .toArray();
      // The broken pointer has no snapshot to read: the entry says what happened, without the bindings.
      expect(entries.map((entry) => entry.payload)).toEqual([{ action: 'follow', operationId: result.targetOperationId, cause: 'recovery' }]);
      expect(entries[0]?.actor).toEqual(admin._id);
    });

    it('refuses to re-point a Page with no pointer whose legacy grant is not public, rather than publish it under the root', async () => {
      const root = await rootHead();
      for (const grant of [2, 3, 4]) {
        const restricted = await pageUnder(null, { path: uniquePath('legacy-private'), grant });
        const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(restricted), targetPolicyId: hexOf(root._id) };
        expect(await previewRecoveryRepair(crowi, command)).toMatchObject({ executable: false, code: 'REPAIR_EVIDENCE_UNPROVEN' });
        expect(await apply(command)).not.toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
        expect(await pages().findOne({ _id: restricted })).toMatchObject({ grant });
        expect((await pages().findOne({ _id: restricted }))?.effectiveAccessPolicyId ?? null).toBeNull();
      }
      // A public one is still re-pointed.
      const open = await pageUnder(null, { path: uniquePath('legacy-public'), grant: 1 });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(open), targetPolicyId: hexOf(root._id) })).toMatchObject({
        executable: true,
      });
    });

    it('refuses a non-admin, a missing capability, a healthy pointer and a target that is not canonical', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: uniquePath('refuse'), effectiveAccessPolicyId: newId() });
      const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) };
      const plain = await makeUser(crowi);
      expect(await apply(command, { actorId: plain._id })).toEqual({ kind: 'not-admin' });
      const { request } = await requestFor(command);
      expect(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() }, request, null)).toEqual({
        kind: 'refused',
        code: 'REPAIR_MAINTENANCE_REQUIRED',
      });
      const healthy = await pageUnder(root, { path: uniquePath('healthy') });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(healthy), targetPolicyId: hexOf(root._id) })).toMatchObject({
        executable: false,
        code: 'REPAIR_EVIDENCE_UNPROVEN',
      });
      // A target that is not the canonical anchor is refused, naming the one that is.
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(newId()) })).toMatchObject({
        executable: false,
        code: 'REPAIR_PREVIEW_STALE',
        expected: { canonicalTargetPolicyId: hexOf(root._id) },
      });
      expect(await operations().countDocuments()).toBe(0);
    });

    it('places no marker when the anchor cannot be resolved before the mark, and resumes the same child after a failure past it', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: uniquePath('unavail'), effectiveAccessPolicyId: newId(), accessGeneration: 2 });
      const command: RecoveryRepairCommand = { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) };
      const { request } = await requestFor(command);
      const real = anchorResolverModule.resolveRepairTarget;
      // The child's check before its marker finds the target unavailable.
      let calls = 0;
      jest.spyOn(anchorResolverModule, 'resolveRepairTarget').mockImplementation(async (...args) => (++calls === 1 ? { kind: 'unavailable' } : real(...args)));
      const refused = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() }, request, capability()),
      );
      jest.restoreAllMocks();
      expect(refused).toMatchObject({ outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: false });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessGeneration: 2 });
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null).toBeNull();

      // Now the check after the marker fails once: the marker stays, and the same child finishes on resume.
      const { request: again } = await requestFor(command);
      calls = 0;
      jest.spyOn(anchorResolverModule, 'resolveRepairTarget').mockImplementation(async (...args) => (++calls === 2 ? { kind: 'unavailable' } : real(...args)));
      const key = nextKey();
      const waiting = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, again, capability()),
      );
      jest.restoreAllMocks();
      expect(waiting).toMatchObject({ outcome: 'pending', code: 'REPAIR_RESOLVER_UNAVAILABLE' });
      const marked = await pages().findOne({ _id: pageId });
      expect(marked?.accessPolicyTransition).toBeTruthy();
      const repairId = oid(waiting.operationId);
      const child = (await readAuthorizationOperationPrimary(crowi, repairId))?.progress as { targetOperationId: string };
      await expireLease(operations(), repairId);
      await expireLease(operations(), oid(child.targetOperationId));
      const resumed = await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repairId, capability());
      expect(resumed).toMatchObject({ kind: 'result', result: { outcome: 'repaired', targetOperationId: child.targetOperationId } });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
      expect(await operations().countDocuments({ kind: 'page-transition' })).toBe(2);
    });

    it('resumes from its own healthy final when it stopped after the pointer write and before the clear', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: uniquePath('clear'), effectiveAccessPolicyId: newId() });
      const { request } = await requestFor({ kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) });
      // The re-pointed Page is released by the write that also records its history entry.
      jest.spyOn(eventCommandModule, 'runPageEventCommand').mockRejectedValueOnce(new Error('stopped'));
      const key = nextKey();
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      // The pointer is already healthy; the resend must not refuse it for that.
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: root._id });
      for (const row of await operations().find({}).toArray()) await expireLease(operations(), row._id);
      const resent = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      );
      expect(resent).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // The choice of target: the Page's own policy, or the one above it
  // ---------------------------------------------------------------------------------------------

  describe('the target a repair chooses never widens who can read a Page without an acknowledgement', () => {
    type Level = 'read' | 'manage';
    type Bindings = Parameters<typeof publishPolicy>[1];
    const users = async (n: number) => Promise.all(Array.from({ length: n }, () => makeUser(crowi)));
    const bind = (user: { _id: Types.ObjectId }, level: Level = 'manage') => binding('user', user._id, level);

    /** An anchor above, and a Page below it that has a policy of its own. */
    async function hierarchy(upper: Bindings, own: Bindings, fields: Record<string, unknown> = {}, base = uniquePath('choose')) {
      const anchorId = newId();
      const above = await publishPolicy(crowi, upper, { kind: 'page', anchorPageId: anchorId });
      await pageUnder(above, { _id: anchorId, path: base });
      const pageId = newId();
      const ownHead = await publishPolicy(crowi, own, { kind: 'page', anchorPageId: pageId });
      await pageUnder(ownHead, { _id: pageId, path: `${base}/p`, ...fields });
      return { pageId, path: `${base}/p`, above, ownHead, anchorId, base };
    }
    const unsetPointer = (pageId: Types.ObjectId) => pages().updateOne({ _id: pageId }, { $unset: { effectiveAccessPolicyId: '' } });
    const setPointer = (pageId: Types.ObjectId, policyId: Types.ObjectId) =>
      pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: policyId } });
    const orphanMark = async (pageId: Types.ObjectId) => {
      const set = await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
      if (set.kind !== 'set') throw new Error(`setup: marker ${set.kind}`);
      return ((await pages().findOne({ _id: pageId }))?.accessPolicyTransition as { operationId: Types.ObjectId }).operationId;
    };
    const repointOf = (pageId: Types.ObjectId, policyId: Types.ObjectId): RecoveryRepairCommand => ({
      kind: 'repoint-page',
      pageId: hexOf(pageId),
      targetPolicyId: hexOf(policyId),
    });
    const adoptOf = (pageId: Types.ObjectId, operationId: Types.ObjectId, policyId: Types.ObjectId): RecoveryRepairCommand => ({
      kind: 'adopt-marker',
      pageId: hexOf(pageId),
      operationId: hexOf(operationId),
      targetPolicyId: hexOf(policyId),
    });
    const accessOf = async (command: RecoveryRepairCommand) => {
      const preview = await previewRecoveryRepair(crowi, command);
      return Object.fromEntries((preview.targets ?? []).map((target) => [target.source, target.access]));
    };
    /** Apply exactly as previewed, without acknowledging anything. */
    const applyUnacknowledged = async (command: RecoveryRepairCommand) => {
      const preview = await previewRecoveryRepair(crowi, command);
      return runMaintenanceRecoveryRepair(
        crowi,
        { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() },
        { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
        capability(),
      );
    };
    const pointerOf = async (pageId: Types.ObjectId) => hexOf((await pages().findOne({ _id: pageId }))?.effectiveAccessPolicyId);
    const historyOf = async (pageId: Types.ObjectId) =>
      (
        await collectionOf('pagehistoryevents' as never)
          .find({ page: pageId, kind: 'access_policy_changed' })
          .toArray()
      ).map((entry) => entry.payload as { before?: { source: string }; after?: { source: string } });
    const tracked = { historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 };

    describe('the readers a preview counts for each target', () => {
      const readersOf = async (command: RecoveryRepairCommand) => {
        const preview = await previewRecoveryRepair(crowi, command);
        return Object.fromEntries((preview.targets ?? []).map((target) => [target.source, target.readers]));
      };
      const activeUsers = () => collectionOf('users').countDocuments({ status: crowi.model('User').STATUS_ACTIVE });
      const roleBinding = (roleId: Types.ObjectId, level: Level = 'manage') => binding('role', roleId, level);
      const everyoneReads = async () => roleBinding((await readEveryoneRole(crowi))?._id as Types.ObjectId, 'read');

      it('tells apart two targets that both may widen, for both repairs', async () => {
        const [owner] = await users(3);
        for (const repair of ['repoint', 'adopt'] as const) {
          const { pageId, ownHead } = await hierarchy([await everyoneReads()], [bind(owner)]);
          await unsetPointer(pageId);
          const operationId = repair === 'adopt' ? await orphanMark(pageId) : null;
          const command = operationId ? adoptOf(pageId, operationId, ownHead._id) : repointOf(pageId, ownHead._id);
          const everyone = await activeUsers();
          expect({ repair, access: await accessOf(command), readers: await readersOf(command) }).toEqual({
            repair,
            access: { own: 'may-widen', inherited: 'may-widen' },
            readers: {
              own: { total: 1, onlyHere: 0, byLink: false },
              inherited: { total: everyone, onlyHere: everyone - 1, byLink: false },
            },
          });
        }
      });

      it('counts a named user against the Roles above, leaving out inactive Roles, suspended users and exact none', async () => {
        const [keeper, alice, bob, carol] = await users(4);
        const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
        for (const inRole of [true, false]) {
          const active = await makeRole(crowi);
          const retired = await makeRole(crowi);
          for (const member of [carol, suspended, ...(inRole ? [alice] : [])]) await joinRole(crowi, active, member._id);
          await joinRole(crowi, retired, bob._id);
          const { pageId, ownHead } = await hierarchy(
            [bind(keeper), roleBinding(active, 'read'), roleBinding(retired, 'read'), binding('user', carol._id, 'none')],
            [bind(keeper), bind(alice, 'read')],
          );
          await collectionOf('roles').updateOne({ _id: retired }, { $set: { status: 'deleted' } });
          await unsetPointer(pageId);
          const readers = await readersOf(repointOf(pageId, ownHead._id));
          expect({ inRole, readers }).toEqual({
            inRole,
            readers: {
              own: { total: 2, onlyHere: inRole ? 0 : 1, byLink: false },
              inherited: { total: inRole ? 2 : 1, onlyHere: 0, byLink: false },
            },
          });
        }
      });

      it('gives the owner of a user page no exception, and counts a draft like a published Page', async () => {
        const [keeper, owner] = await users(2);
        for (const status of ['published', 'draft']) {
          const base = uniquePath('user/owner');
          const { pageId, ownHead } = await hierarchy([bind(keeper)], [bind(keeper), bind(owner)], { status, creator: owner._id }, base);
          await unsetPointer(pageId);
          expect({ status, readers: await readersOf(repointOf(pageId, ownHead._id)) }).toEqual({
            status,
            readers: { own: { total: 2, onlyHere: 1, byLink: false }, inherited: { total: 1, onlyHere: 0, byLink: false } },
          });
        }
      });

      it('marks only a link-shared target byLink, and does not count who only reads through the link', async () => {
        const [alice, visitor] = await users(2);
        const { pageId, ownHead } = await hierarchy([bind(alice)], [bind(alice), binding('linkClaimant', '*', 'read')]);
        await claimPageFor(crowi, visitor._id, pageId);
        await unsetPointer(pageId);
        expect(await readersOf(repointOf(pageId, ownHead._id))).toEqual({
          own: { total: 1, onlyHere: 0, byLink: true },
          inherited: { total: 1, onlyHere: 0, byLink: false },
        });
      });

      it('has no onlyHere for a single target, and nothing for bindings it cannot verify', async () => {
        const [alice, bob] = await users(2);
        const single = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        const operationId = await orphanMark(single.pageId);
        expect(await readersOf(adoptOf(single.pageId, operationId, single.ownHead._id))).toEqual({ own: { total: 1, onlyHere: null, byLink: false } });

        const broken = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        await unsetPointer(broken.pageId);
        await collectionOf('pageaccessgrants').deleteMany({ policyId: broken.above._id });
        expect(await readersOf(repointOf(broken.pageId, broken.ownHead._id))).toEqual({ own: { total: 1, onlyHere: null, byLink: false }, inherited: null });
      });

      it('returns the same preview without counts when the users, the memberships, the time or everyone cannot be had', async () => {
        const [alice, bob] = await users(2);
        const { pageId, ownHead } = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        await unsetPointer(pageId);
        const command = repointOf(pageId, ownHead._id);
        const counted = await previewRecoveryRepair(crowi, command);
        expect(counted.targets?.map((target) => target.readers?.total)).toEqual([1, 2]);
        const uncounted = { ...counted, targets: counted.targets?.map((target) => ({ ...target, readers: null })) };

        const realBudget = captureModule.newCaptureBudget;
        const everyoneRole = await readEveryoneRole(crowi);
        const setEveryone = (isProtected: boolean) => collectionOf('roles').updateOne({ _id: everyoneRole?._id }, { $set: { protected: isProtected } });
        const failures: Record<string, () => Promise<() => unknown>> = {
          users: async () => {
            // `find` answers with a cursor, not a promise, so this failure has to be thrown.
            const proto = mongoose.mongo.Collection.prototype;
            const find = proto.find;
            const spy = jest.spyOn(proto, 'find').mockImplementation(function (this: { collectionName: string }, ...args: unknown[]) {
              if (this.collectionName === 'users') throw newDriverFailure();
              return find.apply(this, args as never) as never;
            } as never);
            return () => spy.mockRestore();
          },
          memberships: async () => failQueriesOf('UserAuthorizationState').restore,
          deadline: async () => {
            const spy = jest.spyOn(captureModule, 'newCaptureBudget').mockImplementation((input) => realBudget({ ...input, deadline: Date.now() - 1 }));
            return () => spy.mockRestore();
          },
          everyone: async () => {
            await setEveryone(false);
            return () => setEveryone(true);
          },
        };
        for (const [failure, arrange] of Object.entries(failures)) {
          const restore = await arrange();
          try {
            expect({ failure, preview: await previewRecoveryRepair(crowi, command) }).toEqual({ failure, preview: uncounted });
          } finally {
            await restore();
          }
        }
      });

      it('counts every active user past the first batch', async () => {
        const ids = Array.from({ length: 101 }, () => newId());
        await collectionOf('users').insertMany(
          ids.map((id) => ({ _id: id, username: `r${hexOf(id)}`, email: `r${hexOf(id)}@example.com`, status: crowi.model('User').STATUS_ACTIVE })),
        );
        try {
          const [alice] = await users(1);
          const { pageId, ownHead } = await hierarchy([await everyoneReads()], [bind(alice)]);
          await unsetPointer(pageId);
          const everyone = await activeUsers();
          expect(everyone).toBeGreaterThan(101);
          expect((await readersOf(repointOf(pageId, ownHead._id))).inherited).toMatchObject({ total: everyone, onlyHere: everyone - 1 });
        } finally {
          await collectionOf('users').deleteMany({ _id: { $in: ids } });
        }
      });
    });

    it('takes an orphaned marker off a Page that follows its own policy, offering no other target, even under a broken ancestor', async () => {
      const [alice, bob] = await users(2);
      const { pageId, above, ownHead, anchorId } = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
      const operationId = await orphanMark(pageId);
      await setPointer(anchorId, newId());
      expect(await previewRecoveryRepair(crowi, adoptOf(pageId, operationId, above._id))).toMatchObject({
        executable: false,
        code: 'REPAIR_PREVIEW_STALE',
        expected: { canonicalTargetPolicyId: hexOf(ownHead._id) },
      });
      expect(await accessOf(adoptOf(pageId, operationId, ownHead._id))).toEqual({ own: 'kept' });
      expect(resultOf(await applyUnacknowledged(adoptOf(pageId, operationId, ownHead._id)))).toMatchObject({ outcome: 'repaired' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: ownHead._id, accessPolicyTransition: null });
    });

    it('offers a narrower policy of its own without acknowledgement and the wider one above only with it, for both repairs', async () => {
      const [alice, bob] = await users(2);
      for (const repair of ['repoint', 'adopt'] as const) {
        const { pageId, above, ownHead } = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        await unsetPointer(pageId);
        const operationId = repair === 'adopt' ? await orphanMark(pageId) : null;
        const commandTo = (policyId: Types.ObjectId) => (operationId ? adoptOf(pageId, operationId, policyId) : repointOf(pageId, policyId));
        expect({ repair, access: await accessOf(commandTo(ownHead._id)) }).toEqual({ repair, access: { own: 'not-wider', inherited: 'may-widen' } });
        const widening = await previewRecoveryRepair(crowi, commandTo(above._id));
        expect(widening).toMatchObject({ executable: true, code: 'REPAIR_ACCESS_MAY_WIDEN', expected: { access: 'may-widen' } });
        const operationsBefore = await operations().countDocuments();
        const before = await pages().findOne({ _id: pageId });
        expect(await applyUnacknowledged(commandTo(above._id))).toEqual({ kind: 'refused', code: 'REPAIR_ACCESS_MAY_WIDEN' });
        expect(await operations().countDocuments()).toBe(operationsBefore);
        expect(await pages().findOne({ _id: pageId })).toEqual(before);
        expect(resultOf(await apply(commandTo(above._id)))).toMatchObject({ outcome: 'repaired' });
        expect(await pointerOf(pageId)).toBe(hexOf(above._id));

        const other = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        await unsetPointer(other.pageId);
        const otherOperation = repair === 'adopt' ? await orphanMark(other.pageId) : null;
        const own = otherOperation ? adoptOf(other.pageId, otherOperation, other.ownHead._id) : repointOf(other.pageId, other.ownHead._id);
        expect(resultOf(await applyUnacknowledged(own))).toMatchObject({ outcome: 'repaired' });
        expect(await pointerOf(other.pageId)).toBe(hexOf(other.ownHead._id));
      }
    });

    it('compares bindings in both directions: a wider own policy, an equal one, and one that cannot be ordered', async () => {
      const [alice, bob] = await users(2);
      const cases = [
        { upper: [bind(alice)], own: [bind(alice), bind(bob)], access: { own: 'may-widen', inherited: 'not-wider' } },
        { upper: [bind(alice)], own: [bind(alice)], access: { own: 'not-wider', inherited: 'not-wider' } },
        { upper: [bind(alice)], own: [bind(bob)], access: { own: 'may-widen', inherited: 'may-widen' } },
      ];
      for (const { upper, own, access } of cases) {
        const { pageId, ownHead } = await hierarchy(upper, own);
        await unsetPointer(pageId);
        expect(await accessOf(repointOf(pageId, ownHead._id))).toEqual(access);
      }
    });

    it('cannot vouch for any target when the pointer names a policy that does not exist, and only asks past a different policy when it widens', async () => {
      const [alice, bob] = await users(2);
      const gone = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
      await setPointer(gone.pageId, newId());
      expect(await accessOf(repointOf(gone.pageId, gone.ownHead._id))).toEqual({ own: 'may-widen', inherited: 'may-widen' });

      const other = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
      const elsewhere = await publishPolicy(crowi, [bind(alice)]);
      await setPointer(other.pageId, elsewhere._id);
      expect(await accessOf(repointOf(other.pageId, other.ownHead._id))).toEqual({ own: 'not-wider', inherited: 'may-widen' });
    });

    it('trusts the pointer a marker sealed, not the one its stopped operation wrote, whether its row is gone or waits for a person', async () => {
      const [alice, bob] = await users(2);
      for (const row of ['gone', 'waiting'] as const) {
        for (const direction of ['leaving a narrow policy', 'taking a wide one'] as const) {
          const leaving = direction === 'leaving a narrow policy';
          const narrow = [bind(alice)];
          const wide = [bind(alice), bind(bob)];
          // Leaving its own narrow policy, the Page sealed it and was written to the one above; the other way round it
          // sealed the one above and was written to its own wide policy.
          const { pageId, above, ownHead } = await hierarchy(leaving ? wide : narrow, leaving ? narrow : wide);
          if (!leaving) await setPointer(pageId, above._id);
          const operationId = row === 'gone' ? await orphanMark(pageId) : await pendingLifecycle([pageId]);
          await setPointer(pageId, leaving ? above._id : ownHead._id);
          const expected = leaving ? { own: 'kept', inherited: 'may-widen' } : { own: 'may-widen', inherited: 'kept' };
          expect({ row, direction, access: await accessOf(adoptOf(pageId, operationId, above._id)) }).toEqual({ row, direction, access: expected });
          // Whichever target is the wider one is refused until it is acknowledged.
          const wider = leaving ? above._id : ownHead._id;
          expect(await applyUnacknowledged(adoptOf(pageId, operationId, wider))).toEqual({ kind: 'refused', code: 'REPAIR_ACCESS_MAY_WIDEN' });
        }
      }
    });

    it('under a broken marker asks for anything wider than any of the pointer, its own policy and the one above', async () => {
      const [alice, bob, carol] = await users(3);
      // The pointer the Page holds now is narrower than both, so neither can be told to be within it.
      const { pageId, above } = await hierarchy([bind(alice), bind(bob)], [bind(alice), bind(carol)]);
      await setPointer(pageId, (await publishPolicy(crowi, [bind(alice)]))._id);
      const operationId = await orphanMark(pageId);
      await pages().updateOne({ _id: pageId }, { $unset: { 'accessPolicyTransition.fence': '' } });
      expect(await accessOf(adoptOf(pageId, operationId, above._id))).toEqual({ own: 'may-widen', inherited: 'may-widen' });
    });

    const resume = async (key: string) => {
      const repair = await operations().findOne({ kind: 'recovery-repair', idempotencyKey: key });
      if (!repair) throw new Error('setup: no repair');
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      return resultOf(await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repair._id, capability()));
    };
    const gateHolder = async () => (await gates().findOne({}))?.operationId ?? null;
    /** Stop an adoption where 2.0.10 did: the gate is taken and writing the receipt throws. */
    const stopAtReceipt = (error: Error) => {
      const real = operationsModule.advanceOperationProgress;
      let thrown = false;
      jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (thrown || !('adopt' in patch)) return real(handle, patch);
        thrown = true;
        throw error;
      });
    };
    /** A Page whose own narrow policy an adoption restores without acknowledgement, until the one above cannot be compared. */
    async function adoptable(fields: Record<string, unknown> = {}) {
      const [alice, bob] = await users(2);
      const set = await hierarchy([bind(alice), bind(bob)], [bind(alice)], fields);
      await unsetPointer(set.pageId);
      return set;
    }
    const spoil = (policyId: Types.ObjectId) => collectionOf('pageaccessgrants').deleteMany({ policyId });

    it.each([0, 1, 3])('adopts a marker on a Page whose grantedUsers array holds %i entries', async (count) => {
      const { pageId, ownHead } = await adoptable({ grantedUsers: Array.from({ length: count }, () => newId()) });
      const operationId = await orphanMark(pageId);
      expect(resultOf(await applyUnacknowledged(adoptOf(pageId, operationId, ownHead._id)))).toMatchObject({ outcome: 'repaired' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: ownHead._id, accessPolicyTransition: null });
      expect(await gateHolder()).toBeNull();
    });

    it('takes no gate when the receipt of an adoption could not be stored', async () => {
      const { pageId, ownHead } = await adoptable({ grantedUsers: Array.from({ length: 4097 }, () => newId()) });
      const operationId = await orphanMark(pageId);
      const acquire = jest.spyOn(gateModule, 'acquirePointerOperationGate');
      expect(resultOf(await applyUnacknowledged(adoptOf(pageId, operationId, ownHead._id)))).toMatchObject({ outcome: 'failed', partial: false });
      expect(acquire).not.toHaveBeenCalled();
    });

    it('gives the gate back when the receipt is refused after it was taken', async () => {
      const { pageId, ownHead } = await adoptable();
      const operationId = await orphanMark(pageId);
      stopAtReceipt(new AuthorizationModelValidationError('authorization-operation', 'envelope-depth'));
      expect(resultOf(await applyUnacknowledged(adoptOf(pageId, operationId, ownHead._id)))).toMatchObject({ outcome: 'failed', partial: false });
      expect(await gateHolder()).toBeNull();
    });

    it.each(['resume', 'the same key'])('finishes an adoption that stopped holding the gate with no receipt, by %s, and frees the gate', async (how) => {
      const { pageId, ownHead } = await adoptable({ grantedUsers: [newId()] });
      const command = adoptOf(pageId, await orphanMark(pageId), ownHead._id);
      const { request } = await requestFor(command);
      const key = nextKey();
      const run = () => runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability());
      stopAtReceipt(new Error('stopped'));
      await expect(run()).rejects.toThrow('stopped');
      expect(await gateHolder()).not.toBeNull();
      // 2.0.10 fixed no access.
      await operations().updateOne({ idempotencyKey: key }, { $unset: { 'intent.repair.expected.access': '' } });
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      expect(how === 'resume' ? await resume(key) : resultOf(await run())).toMatchObject({ outcome: 'repaired' });
      expect(await gateHolder()).toBeNull();
    });

    it('frees the gate its repair holds when the stored receipt does not name it', async () => {
      const { pageId, ownHead } = await adoptable();
      const operationId = await orphanMark(pageId);
      const real = operationsModule.advanceOperationProgress;
      jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation((handle, patch) => {
        const { adoptGate: _dropped, ...rest } = patch as Record<string, unknown>;
        return real(handle, rest);
      });
      expect(resultOf(await applyUnacknowledged(adoptOf(pageId, operationId, ownHead._id)))).toMatchObject({ outcome: 'repaired' });
      expect(await gateHolder()).toBeNull();
    });

    it('finishes an adoption that stopped right after releasing its marker, and frees the gate', async () => {
      const { pageId, ownHead } = await adoptable();
      const { request } = await requestFor(adoptOf(pageId, await orphanMark(pageId), ownHead._id));
      const key = nextKey();
      const real = operationsModule.advanceOperationProgress;
      jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if ((patch.adoptSteps as Record<string, unknown> | undefined)?.cleared === true) throw new Error('stopped');
        return real(handle, patch);
      });
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      expect(await resume(key)).toMatchObject({ outcome: 'repaired' });
      expect(await gateHolder()).toBeNull();
    });

    /** A finished, failed adoption that still holds the gate, as a build that never gave it back left it. */
    async function strandedGate() {
      const { pageId, ownHead } = await adoptable();
      const { request } = await requestFor(adoptOf(pageId, await orphanMark(pageId), ownHead._id));
      const key = nextKey();
      const run = () => runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability());
      jest.spyOn(pageModule, 'adoptOrphanPageMarker').mockResolvedValueOnce('zero-match');
      jest.spyOn(gateModule, 'releasePointerOperationGate').mockResolvedValue(undefined as never);
      expect(resultOf(await run())).toMatchObject({ outcome: 'failed' });
      jest.restoreAllMocks();
      expect(await gateHolder()).not.toBeNull();
      return { pageId, key, run, repairId: (await gateHolder()) as Types.ObjectId };
    }
    const gateRow = async () => (await buildRecoveryReport(crowi)).categories['pointer-gate'].items[0];

    it.each(['resume', 'the same key'])('gives back the gate a finished repair still holds, by %s', async (how) => {
      const { key, run, repairId } = await strandedGate();
      expect(await gateRow()).toMatchObject({
        code: 'gate-holder-terminal',
        repairActions: [{ kind: 'resume-repair', available: true, repairOperationId: hexOf(repairId) }],
      });
      expect(how === 'resume' ? await resume(key) : resultOf(await run())).toMatchObject({ outcome: 'failed' });
      expect(await gateHolder()).toBeNull();
    });

    it('keeps the gate of a finished repair while one of its markers is left', async () => {
      const { key, repairId } = await strandedGate();
      const other = await pageUnder(null, { path: uniquePath('left') });
      await pages().updateOne({ _id: other }, { $set: { accessPolicyTransition: { operationId: repairId } } });
      expect(await gateRow()).toMatchObject({ repairActions: expect.arrayContaining([expect.objectContaining({ kind: 'resume-repair', available: false })]) });
      await resume(key);
      expect(await gateHolder()).toEqual(repairId);
    });

    it.each([
      'the old marker is no longer the expected one',
      'its own marker is gone',
    ])('gives the gate back when an adoption fails after its receipt: %s', async (why) => {
      const { pageId, ownHead } = await adoptable();
      const { request } = await requestFor(adoptOf(pageId, await orphanMark(pageId), ownHead._id));
      const key = nextKey();
      const run = () => runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability());
      if (why === 'its own marker is gone') {
        jest.spyOn(transitionModule, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
        await expect(run()).rejects.toThrow('stopped');
        jest.restoreAllMocks();
        await pages().updateOne({ _id: pageId }, { $set: { accessPolicyTransition: null } });
        expect(await resume(key)).toMatchObject({ outcome: 'failed' });
      } else {
        jest.spyOn(pageModule, 'adoptOrphanPageMarker').mockResolvedValueOnce('zero-match');
        expect(resultOf(await run())).toMatchObject({ outcome: 'failed' });
      }
      expect(await gateHolder()).toBeNull();
    });

    it('says that a repair still owing its notification is going to end as failed', async () => {
      const { pageId, ownHead } = await adoptable();
      const { request } = await requestFor(adoptOf(pageId, await orphanMark(pageId), ownHead._id));
      jest.spyOn(pageModule, 'adoptOrphanPageMarker').mockResolvedValueOnce('zero-match');
      const failing = createAdminAuthorizationDispatcher(crowi, {
        invalidationPublisher: async () => {
          throw new Error('not reachable');
        },
      });
      const outcome = await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: failing }, request, capability());
      expect(resultOf(outcome)).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING', expectedOutcome: 'failed' });
    });

    it.each([
      'before',
      'after',
    ] as const)('judges a confirmed not-wider adoption again on resume, and leaves a waiting owner flagged when stopped %s claiming it', async (stage) => {
      const { pageId, above, ownHead } = await adoptable();
      const owner = await pendingLifecycle([pageId]);
      const command = adoptOf(pageId, owner, ownHead._id);
      const { request } = await requestFor(command);
      const key = nextKey();
      if (stage === 'before') jest.spyOn(operationModel, 'claimOperationForRepair').mockRejectedValueOnce(new Error('stopped'));
      else stopAtReceipt(new Error('stopped'));
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      await spoil(above._id);
      const before = await pages().findOne({ _id: pageId });
      expect(await resume(key)).toMatchObject({ outcome: 'failed', partial: false });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
      expect(await gateHolder()).toBeNull();
      expect((await operations().findOne({ _id: owner }))?.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch' });
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      expect(await previewRecoveryRepair(crowi, command)).toMatchObject({ executable: true, code: 'REPAIR_ACCESS_MAY_WIDEN' });
    });

    it('judges a confirmed not-wider re-point again on resume', async () => {
      const { pageId, above, ownHead } = await adoptable();
      const { request } = await requestFor(repointOf(pageId, ownHead._id));
      const key = nextKey();
      jest.spyOn(pageModule, 'repointSinglePage').mockRejectedValueOnce(new Error('stopped'));
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      await spoil(above._id);
      const before = await pages().findOne({ _id: pageId });
      expect(await resume(key)).toMatchObject({ outcome: 'failed', partial: false });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
    });

    it('does not count the portal twin of a Page among the Pages below it', async () => {
      const { pageId, path, ownHead } = await adoptable();
      await pageUnder(ownHead, { path: `${path}/` });
      await pageUnder(ownHead, { path: `${path}/child` });
      expect((await previewRecoveryRepair(crowi, repointOf(pageId, ownHead._id))).evidence).toMatchObject({ pagesFollowingOwn: 1 });
    });

    it('refuses a restricted legacy Page with no pointer and no policy of its own, and takes a public one without acknowledgement', async () => {
      const root = await rootHead();
      const restricted = await pageUnder(null, { path: uniquePath('none-private'), grant: 4 });
      expect(await previewRecoveryRepair(crowi, repointOf(restricted, root._id))).toMatchObject({ executable: false, code: 'REPAIR_EVIDENCE_UNPROVEN' });
      const open = await pageUnder(null, { path: uniquePath('none-public'), grant: 1 });
      expect(await previewRecoveryRepair(crowi, repointOf(open, root._id))).toMatchObject({ executable: true, expected: { access: 'not-wider' } });
    });

    it('compares a policy that follows the default with the default composed in, and counts a link share that only it adds', async () => {
      const [alice] = await users(1);
      const root = await rootHead();
      // Only the link share differs from the policy the Page follows.
      const shared = newId();
      const ownShared = await publishPolicy(crowi, [bind(alice), binding('linkClaimant', '*', 'read')], { kind: 'page', anchorPageId: shared });
      await pageUnder(null, { _id: shared, path: uniquePath('shared-own') });
      await setPointer(shared, (await publishPolicy(crowi, [bind(alice)]))._id);
      expect(await accessOf(repointOf(shared, ownShared._id))).toMatchObject({ own: 'may-widen' });

      // A default-following policy stores only its owner; what it decides is the root's bindings composed with them.
      const own = newId();
      const ownDefault = await publishFollowsDefault(alice._id, own);
      await pageUnder(null, { _id: own, path: uniquePath('default-own') });
      await setPointer(own, (await publishPolicy(crowi, [bind(alice)]))._id);
      const preview = await previewRecoveryRepair(crowi, repointOf(own, ownDefault._id));
      const target = preview.targets?.find((candidate) => candidate.source === 'own');
      expect(target).toMatchObject({ access: 'may-widen' });
      expect(target?.bindings?.length).toBeGreaterThan(1);
      expect(await accessOf(repointOf(own, root._id))).toMatchObject({ own: 'may-widen' });
    });

    it('offers only the policy above, with an acknowledgement, when its own row cannot be verified, and never fails the preview', async () => {
      const [alice, bob] = await users(2);
      const breakage = {
        scope: (id: Types.ObjectId) => collectionOf('pageaccesspolicies').updateOne({ _id: id }, { $unset: { anchorPageId: '' } }),
        manifest: (id: Types.ObjectId) => collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: id }),
        bindings: (id: Types.ObjectId) => collectionOf('pageaccessgrants').deleteMany({ policyId: id }),
      };
      for (const [label, damage] of Object.entries(breakage)) {
        const missing = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        await unsetPointer(missing.pageId);
        await damage(missing.ownHead._id);
        const preview = await previewRecoveryRepair(crowi, repointOf(missing.pageId, missing.above._id));
        expect({ label, code: preview.code, access: await accessOf(repointOf(missing.pageId, missing.above._id)) }).toEqual({
          label,
          code: 'REPAIR_ACCESS_MAY_WIDEN',
          access: { inherited: 'may-widen' },
        });

        const sealed = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
        const operationId = await orphanMark(sealed.pageId);
        await damage(sealed.ownHead._id);
        expect({ label, access: await accessOf(adoptOf(sealed.pageId, operationId, sealed.above._id)) }).toEqual({ label, access: { inherited: 'may-widen' } });
        expect(resultOf(await apply(adoptOf(sealed.pageId, operationId, sealed.above._id)))).toMatchObject({ outcome: 'repaired' });

        // The same when the pointer itself names the broken row, and the acknowledged re-point goes through.
        const named = await hierarchy([bind(alice), bind(bob)], [bind(alice)], tracked);
        await damage(named.ownHead._id);
        if (label === 'scope') {
          expect({ label, access: await accessOf(repointOf(named.pageId, named.above._id)) }).toEqual({ label, access: { inherited: 'may-widen' } });
          expect(resultOf(await apply(repointOf(named.pageId, named.above._id)))).toMatchObject({ outcome: 'repaired' });
        }
      }
    });

    it('returns the targets and the evidence of a Page, naming only ids', async () => {
      const [alice, bob] = await users(2);
      const { pageId, above, ownHead, path } = await hierarchy([bind(alice), bind(bob)], [bind(alice)], tracked);
      await pageUnder(ownHead, { path: `${path}/child` });
      await pageUnder(above, { path: `${path}/other` });
      await unsetPointer(pageId);
      const command = repointOf(pageId, above._id);
      const first = await previewRecoveryRepair(crowi, command);
      expect(first.targets).toEqual([
        { policyId: hexOf(ownHead._id), source: 'own', access: 'not-wider', bindings: [bind(alice)], readers: { total: 1, onlyHere: 0, byLink: false } },
        {
          policyId: hexOf(above._id),
          source: 'inherited',
          access: 'may-widen',
          bindings: expect.arrayContaining([bind(alice), bind(bob)]),
          readers: { total: 2, onlyHere: 1, byLink: false },
        },
      ]);
      expect(first.evidence).toEqual({ lastChange: null, pagesFollowingOwn: 1, unusableOwnPolicyId: null });
      expect(JSON.stringify(first)).not.toContain('choose');
      resultOf(await apply(command));
      await setPointer(pageId, newId());
      expect((await previewRecoveryRepair(crowi, command)).evidence).toEqual({ lastChange: 'follow', pagesFollowingOwn: 1, unusableOwnPolicyId: null });
    });

    it('counts the Pages following its own policy even when the scope of that row is broken', async () => {
      const [alice, bob] = await users(2);
      const { pageId, above, ownHead, path } = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
      await pageUnder(ownHead, { path: `${path}/child` });
      await unsetPointer(pageId);
      await collectionOf('pageaccesspolicies').updateOne({ _id: ownHead._id }, { $unset: { anchorPageId: '' } });
      expect((await previewRecoveryRepair(crowi, repointOf(pageId, above._id))).evidence).toEqual({
        lastChange: null,
        pagesFollowingOwn: 1,
        unusableOwnPolicyId: hexOf(ownHead._id),
      });
    });

    const unusableOf = async (command: RecoveryRepairCommand) => {
      const preview = await previewRecoveryRepair(crowi, command);
      return { sources: preview.targets?.map((target) => target.source), unusable: preview.evidence?.unusableOwnPolicyId };
    };

    it('names its own policy when that row is too broken to be chosen, for both repairs, until add-manager mends it', async () => {
      const [alice, bob] = await users(2);
      const breakage = {
        scope: (id: Types.ObjectId) => collectionOf('pageaccesspolicies').updateOne({ _id: id }, { $unset: { anchorPageId: '' } }),
        bindings: (id: Types.ObjectId) => collectionOf('pageaccessgrants').deleteMany({ policyId: id }),
      };
      for (const [label, damage] of Object.entries(breakage)) {
        for (const repair of ['repoint', 'adopt'] as const) {
          const { pageId, above, ownHead } = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
          if (repair === 'repoint') await unsetPointer(pageId);
          const operationId = repair === 'adopt' ? await orphanMark(pageId) : null;
          const commandFor = (target: Types.ObjectId) => (operationId ? adoptOf(pageId, operationId, target) : repointOf(pageId, target));
          await damage(ownHead._id);
          expect({ label, repair, ...(await unusableOf(commandFor(above._id))) }).toEqual({
            label,
            repair,
            sources: ['inherited'],
            unusable: hexOf(ownHead._id),
          });
          if (label !== 'bindings') continue;

          const mended = resultOf(await apply({ kind: 'add-manager', policyId: hexOf(ownHead._id), principalType: 'user', principalId: hexOf(alice._id) }));
          const after = await unusableOf(commandFor(ownHead._id));
          if (!operationId) {
            expect({ mended, after }).toMatchObject({ mended: { outcome: 'repaired' }, after: { sources: ['own', 'inherited'], unusable: null } });
            continue;
          }
          // The rows are written at once, but the operation waits for the marker the adoption takes off.
          expect({ mended, after }).toMatchObject({
            mended: { outcome: 'pending', code: 'REPAIR_CHILD_PENDING' },
            after: { sources: ['own'], unusable: null },
          });
          expect(resultOf(await apply(commandFor(ownHead._id)))).toMatchObject({ outcome: 'repaired' });
          for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
          const resumed = await resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, oid(mended.operationId), capability());
          expect(resumed).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
        }
      }
    });

    it('names no unusable policy on a Page whose own policy can be chosen, that has no row of its own, or at the top', async () => {
      const [alice, bob] = await users(2);
      const healthy = await hierarchy([bind(alice), bind(bob)], [bind(alice)]);
      await unsetPointer(healthy.pageId);
      expect(await unusableOf(repointOf(healthy.pageId, healthy.ownHead._id))).toEqual({ sources: ['own', 'inherited'], unusable: null });

      const bare = await pageUnder(healthy.above, { path: `${healthy.base}/bare`, effectiveAccessPolicyId: newId() });
      expect(await unusableOf(repointOf(bare, healthy.above._id))).toEqual({ sources: ['inherited'], unusable: null });

      const root = await rootHead();
      const top = await pageUnder(root, { path: '/', effectiveAccessPolicyId: newId() });
      const topOwn = await publishPolicy(crowi, [bind(alice)], { kind: 'page', anchorPageId: top });
      await collectionOf('pageaccessgrants').deleteMany({ policyId: topOwn._id });
      expect(await unusableOf(repointOf(top, root._id))).toEqual({ sources: ['inherited'], unusable: null });
    });

    it('takes the last change from a history entry that is not written out yet', async () => {
      const [alice] = await users(1);
      const { pageId, path } = await hierarchy([bind(alice)], [bind(alice)]);
      await collectionOf('pagehistoryevents' as never).insertOne({ page: pageId, kind: 'access_policy_changed', sequence: 1, payload: { action: 'install' } });
      await pages().updateOne({ _id: pageId }, { $set: { pendingHistoryEntry: { event: { kind: 'access_policy_changed', payload: { action: 'replace' } } } } });
      expect(await pageModule.readRepairEvidence(crowi, { pageId, path, ownPolicyId: null })).toEqual({ lastChange: 'replace', pagesFollowingOwn: 0 });
    });

    it('re-points to its own policy from a row whose scope is broken, recording no side rather than an ancestor', async () => {
      const [alice, bob] = await users(2);
      const { pageId, ownHead } = await hierarchy([bind(alice), bind(bob)], [bind(alice)], tracked);
      const other = await publishPolicy(crowi, [bind(bob)], { kind: 'page', anchorPageId: newId() });
      await collectionOf('pageaccesspolicies').updateOne({ _id: other._id }, { $unset: { anchorPageId: '' } });
      await setPointer(pageId, other._id);
      expect(resultOf(await apply(repointOf(pageId, ownHead._id)))).toMatchObject({ outcome: 'repaired' });
      expect(await pointerOf(pageId)).toBe(hexOf(ownHead._id));
      expect(await historyOf(pageId)).toEqual([expect.objectContaining({ action: 'follow', cause: 'recovery' })]);
      expect((await historyOf(pageId))[0]).not.toHaveProperty('after');
    });

    it('records the own side of a re-point to its own policy as own, and leaves the Pages below where they were', async () => {
      const [alice, bob] = await users(2);
      for (const repair of ['repoint', 'adopt'] as const) {
        const { pageId, above, ownHead, path } = await hierarchy([bind(alice), bind(bob)], [bind(alice)], tracked);
        const child = await pageUnder(above, { path: `${path}/child` });
        // A pointer at another readable policy, so the entry has a predecessor to record.
        await setPointer(pageId, repair === 'repoint' ? (await publishPolicy(crowi, [bind(bob)]))._id : above._id);
        const operationId = repair === 'adopt' ? await orphanMark(pageId) : null;
        const command = operationId ? adoptOf(pageId, operationId, ownHead._id) : repointOf(pageId, ownHead._id);
        expect(resultOf(await apply(command))).toMatchObject({ outcome: 'repaired' });
        expect({ repair, sides: (await historyOf(pageId)).map((entry) => entry.after?.source) }).toEqual({ repair, sides: ['own'] });
        expect(await pointerOf(child)).toBe(hexOf(above._id));
      }
    });
  });

  describe('own anchor/segment ancestor/壊れた祖先、target head変更、legacy null、trash/stub保持', () => {
    it('picks the canonical anchor across segment boundaries and never falls back to the root over a broken ancestor', async () => {
      const root = await rootHead();
      const anchorId = newId();
      const anchorHead = await publishPolicy(crowi, [binding('user', admin._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      const base = uniquePath('seg');
      await pageUnder(anchorHead, { _id: anchorId, path: base });
      const below = await pageUnder(root, { path: `${base}/child`, effectiveAccessPolicyId: newId() });
      const beside = await pageUnder(root, { path: `${base}x`, effectiveAccessPolicyId: newId() });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(below), targetPolicyId: hexOf(anchorHead._id) })).toMatchObject({
        executable: true,
      });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(beside), targetPolicyId: hexOf(root._id) })).toMatchObject({
        executable: true,
      });
      // The anchor is the Page's own: it is not repaired by re-pointing.
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(anchorId), targetPolicyId: hexOf(root._id) })).toMatchObject({
        executable: false,
        code: 'REPAIR_EVIDENCE_UNPROVEN',
      });
      // A broken ancestor pointer: unavailable, no root fallback.
      const brokenBase = uniquePath('broken');
      await pageUnder(root, { path: brokenBase, effectiveAccessPolicyId: newId() });
      const underBroken = await pageUnder(root, { path: `${brokenBase}/leaf`, effectiveAccessPolicyId: newId() });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(underBroken), targetPolicyId: hexOf(root._id) })).toMatchObject({
        executable: false,
        code: 'REPAIR_RESOLVER_UNAVAILABLE',
      });
    });

    it('refuses when the target head moved since the preview, keeps a legacy missing pointer, and never re-points trash or a stub', async () => {
      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      const base = uniquePath('moved');
      await pageUnder(head, { _id: anchorId, path: base });
      const child = await pageUnder(head, { path: `${base}/c`, effectiveAccessPolicyId: newId() });
      const { request } = await requestFor({ kind: 'repoint-page', pageId: hexOf(child), targetPolicyId: hexOf(head._id) });
      await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $inc: { authorizationEpoch: 1 } });
      expect(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() }, request, capability()),
      ).toEqual({
        kind: 'refused',
        code: 'REPAIR_PREVIEW_STALE',
      });

      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 0 });
      const legacy = await pageUnder(null, { path: uniquePath('legacy') });
      expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(legacy), targetPolicyId: hexOf((await rootHead())._id) })).toMatchObject({
        executable: false,
        code: 'REPAIR_EVIDENCE_UNPROVEN',
      });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });

      const root = await rootHead();
      const trashed = await pageUnder(root, { path: uniquePath('trash'), status: 'deleted', effectiveAccessPolicyId: newId() });
      const stub = await pageUnder(root, { path: uniquePath('stub'), redirectTo: '/elsewhere', effectiveAccessPolicyId: newId() });
      for (const pageId of [trashed, stub]) {
        expect(await previewRecoveryRepair(crowi, { kind: 'repoint-page', pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) })).toMatchObject({
          executable: false,
          code: 'RESTORE_METADATA_REQUIRED',
        });
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  // D-8: adoption
  // ---------------------------------------------------------------------------------------------

  describe('X不存在/unknown marker kind/fence不一致/terminal-diverged、Y receipt/採用CAS/clear各境界の停止、同identity再送、同Xの2 Pageを別Yで採用し旧Yの通知待ち中に相関交代', () => {
    it('adopts a marker whose operation is missing, unknown, mis-fenced or finished-diverged, and re-points the Page to its canonical anchor', async () => {
      const missing = await orphanMarked();
      const adopted = resultOf(
        await apply({
          kind: 'adopt-marker',
          pageId: hexOf(missing.pageId),
          operationId: hexOf(missing.oldOperationId),
          targetPolicyId: hexOf(missing.root._id),
        }),
      );
      expect(adopted).toMatchObject({ outcome: 'repaired', resolution: 'applied', targetOperationId: hexOf(missing.oldOperationId) });
      expect(await pages().findOne({ _id: missing.pageId })).toMatchObject({
        accessPolicyTransition: null,
        accessGeneration: missing.generation + 2,
        effectiveAccessPolicyId: missing.root._id,
      });
      expect(await readAuthorizationOperationPrimary(crowi, missing.oldOperationId)).toBeNull();

      // An operation of a kind this build does not know.
      const unknown = await orphanMarked();
      await operations().insertOne({
        _id: unknown.oldOperationId,
        kind: 'a-future-kind',
        state: 'pending',
        actorKey: 'a',
        command: 'c',
        idempotencyKey: 'k',
        requestFingerprint: 'f'.repeat(64),
        intent: {},
        progress: {},
        result: null,
        lease: null,
      });
      expect(
        resultOf(
          await apply({
            kind: 'adopt-marker',
            pageId: hexOf(unknown.pageId),
            operationId: hexOf(unknown.oldOperationId),
            targetPolicyId: hexOf(unknown.root._id),
          }),
        ),
      ).toMatchObject({ outcome: 'repaired' });
      expect(await readAuthorizationOperationPrimary(crowi, unknown.oldOperationId)).toMatchObject({ kind: 'a-future-kind', state: 'pending', progress: {} });
    });

    it('records on a tracked Page an adoption re-pointed that a repair made it follow its canonical anchor', async () => {
      const orphan = await orphanMarked(uniquePath('orphan-tracked'), {
        effectiveAccessPolicyId: newId(),
        historyTracking: { state: 'ready', trackingStartedAt: new Date() },
        historySequence: 0,
      });
      const adopted = resultOf(
        await apply({ kind: 'adopt-marker', pageId: hexOf(orphan.pageId), operationId: hexOf(orphan.oldOperationId), targetPolicyId: hexOf(orphan.root._id) }),
      );
      expect(adopted).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await pages().findOne({ _id: orphan.pageId })).toMatchObject({ accessPolicyTransition: null, effectiveAccessPolicyId: orphan.root._id });
      const entries = await collectionOf('pagehistoryevents' as never)
        .find({ page: orphan.pageId, kind: 'access_policy_changed' })
        .toArray();
      expect(entries.map((entry) => entry.payload)).toEqual([{ action: 'follow', operationId: adopted.operationId, cause: 'recovery' }]);
    });

    it('resumes the same adoption after a stop at the receipt, at the compare-and-set and before the clear', async () => {
      for (const stopAt of ['receipt', 'cas', 'clear'] as const) {
        const orphan = await orphanMarked();
        const command: RecoveryRepairCommand = {
          kind: 'adopt-marker',
          pageId: hexOf(orphan.pageId),
          operationId: hexOf(orphan.oldOperationId),
          targetPolicyId: hexOf(orphan.root._id),
        };
        const { request } = await requestFor(command);
        const key = nextKey();
        if (stopAt === 'cas') jest.spyOn(pageModule, 'adoptOrphanPageMarker').mockRejectedValueOnce(new Error('stopped'));
        if (stopAt === 'clear') jest.spyOn(transitionModule, 'clearPageAccessTransition').mockRejectedValueOnce(new Error('stopped'));
        if (stopAt === 'receipt') jest.spyOn(transitionModule, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
        await expect(
          runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
        ).rejects.toThrow('stopped');
        jest.restoreAllMocks();
        for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
        const resent = resultOf(
          await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
        );
        expect({ stopAt, resent }).toMatchObject({ stopAt, resent: { outcome: 'repaired', resolution: 'applied' } });
        expect(await pages().findOne({ _id: orphan.pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: orphan.generation + 2 });
      }
      expect(await operations().countDocuments({ kind: 'recovery-repair' })).toBe(3);
    });

    it('adopts two Pages of one pending operation with two repairs, handing the operation over while the first still owes its notification', async () => {
      const root = await rootHead();
      const p1 = await pageUnder(root, { path: uniquePath('two-a') });
      const p2 = await pageUnder(root, { path: uniquePath('two-b') });
      const x = await pendingLifecycle([p1, p2]);
      const unregistered = createAdminAuthorizationDispatcher(crowi, {
        invalidationPublisher: async () => {
          throw new (await import('./authorization-operations')).PortNotRegisteredError('invalidation');
        },
      });
      const first = await requestFor({ kind: 'adopt-marker', pageId: hexOf(p1), operationId: hexOf(x), targetPolicyId: hexOf(root._id) });
      const y1 = resultOf(
        await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: unregistered }, first.request, capability()),
      );
      expect(y1).toMatchObject({ outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
      expect(await readAuthorizationOperationPrimary(crowi, x)).toMatchObject({
        progress: { repairOperationId: oid(y1.operationId), repairRegionAdoptedAway: true, recovery: 'required' },
      });
      // The handover waits for neither the operation nor the first repair to hold a live lease.
      await expireLease(operations(), x);
      const blocked = resultOf(await apply({ kind: 'adopt-marker', pageId: hexOf(p2), operationId: hexOf(x), targetPolicyId: hexOf(root._id) }));
      expect(blocked).toMatchObject({ outcome: 'pending', code: 'REPAIR_BUSY' });
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      const y2 = resultOf(
        await runMaintenanceRecoveryRepair(
          crowi,
          { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: dispatcher() },
          (await requestFor({ kind: 'adopt-marker', pageId: hexOf(p2), operationId: hexOf(x), targetPolicyId: hexOf(root._id) })).request,
          capability(),
        ),
      );
      expect(y2).toMatchObject({ outcome: 'repaired', resolution: 'applied' });
      expect(await readAuthorizationOperationPrimary(crowi, x)).toMatchObject({
        state: 'pending',
        progress: { repairOperationId: oid(y2.operationId), repairRegionAdoptedAway: true },
      });
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': x })).toBe(0);
    });
  });

  describe('terminal Xのstate/result/progress不変、Y intentからwrite/clear fence再計算、Y markerを別Yで採用/clear/closeできない', () => {
    it('adopts from a finished operation without writing it, fences its own marker from its intent, and keeps its marker from every other repair', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: uniquePath('term') });
      const x = await pendingLifecycle([pageId], { flagged: false });
      await operations().updateOne({ _id: x }, { $set: { state: 'succeeded', result: { kind: 'applied' }, lease: null } });
      // Diverged: neither its source nor its final status.
      await pages().updateOne({ _id: pageId }, { $set: { status: 'wip' } });
      const before = await operations().findOne({ _id: x });
      const command: RecoveryRepairCommand = { kind: 'adopt-marker', pageId: hexOf(pageId), operationId: hexOf(x), targetPolicyId: hexOf(root._id) };
      const { request } = await requestFor(command);
      const key = nextKey();
      // Stop right after the compare-and-set: the Page carries the repair's own marker.
      jest.spyOn(transitionModule, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      const repair = await operations().findOne({ kind: 'recovery-repair' });
      const marker = (await pages().findOne({ _id: pageId }))?.accessPolicyTransition as {
        operationId: Types.ObjectId;
        fence: string;
        sourceDigestInputs: never;
      };
      expect(marker.operationId).toEqual(repair?._id);
      const transition = (repair?.intent as { transition: { targetDigest: string } }).transition;
      expect(
        computeFence({
          operationId: repair?._id,
          kind: 'pointer',
          targetDigest: transition.targetDigest,
          pageId,
          sourceDigestInputs: marker.sourceDigestInputs,
        }),
      ).toBe(marker.fence);

      // No other repair can adopt, release or close the repair's own marker.
      for (const other of [
        { kind: 'adopt-marker', pageId: hexOf(pageId), operationId: hexOf(repair?._id), targetPolicyId: hexOf(root._id) },
        { kind: 'repair-marker', pageId: hexOf(pageId), operationId: hexOf(repair?._id) },
        { kind: 'close-unproven-operation', operationId: hexOf(repair?._id) },
      ] as RecoveryRepairCommand[]) {
        expect(await previewRecoveryRepair(crowi, other)).toMatchObject({ executable: false, code: 'REPAIR_MAINTENANCE_REQUIRED' });
      }
      await expireLease(operations(), repair?._id);
      expect(
        resultOf(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability())),
      ).toMatchObject({
        outcome: 'repaired',
      });
      expect(await operations().findOne({ _id: x })).toEqual(before);
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ status: 'wip', accessPolicyTransition: null, effectiveAccessPolicyId: root._id });
    });
  });

  describe('lifecycle/hierarchyのP1/P2でP2 marker-conflict→adopt→別Y resume-operation拒否→残marker採用/復元→close-unproven、元再送は409でappliedを返さない、latch保存/CAS前後crash・相関交代でも保持、確定候補付きXの採用拒否', () => {
    it('never lets an operation with an adopted Page succeed again, and closes it once its last marker is gone', async () => {
      const root = await rootHead();
      const p1 = await pageUnder(root, { path: uniquePath('p1') });
      const p2 = await pageUnder(root, { path: uniquePath('p2') });
      const x = await pendingLifecycle([p1, p2]);
      await pages().updateOne({ _id: p2 }, { $set: { status: 'wip' } });
      // The adoption stops after its latch and before its compare-and-set: the latch stays.
      const command: RecoveryRepairCommand = { kind: 'adopt-marker', pageId: hexOf(p2), operationId: hexOf(x), targetPolicyId: hexOf(root._id) };
      const { request } = await requestFor(command);
      const key = nextKey();
      jest.spyOn(pageModule, 'adoptOrphanPageMarker').mockRejectedValueOnce(new Error('stopped'));
      await expect(
        runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      expect(await readAuthorizationOperationPrimary(crowi, x)).toMatchObject({ progress: { repairRegionAdoptedAway: true } });
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      expect(
        resultOf(await runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability())),
      ).toMatchObject({
        outcome: 'repaired',
      });

      // Its own owner may not resume it to a success any more.
      expect(await previewRecoveryRepair(crowi, { kind: 'resume-operation', operationId: hexOf(x) })).toMatchObject({
        executable: false,
        code: 'REPAIR_EVIDENCE_UNPROVEN',
      });
      // Its other marker is adopted too (the latch survives the handover), then it is closed as unproven.
      await expireLease(operations(), x);
      expect(resultOf(await apply({ kind: 'adopt-marker', pageId: hexOf(p1), operationId: hexOf(x), targetPolicyId: hexOf(root._id) }))).toMatchObject({
        outcome: 'repaired',
      });
      expect(await readAuthorizationOperationPrimary(crowi, x)).toMatchObject({ progress: { repairRegionAdoptedAway: true } });
      await expireLease(operations(), x);
      expect(resultOf(await apply({ kind: 'close-unproven-operation', operationId: hexOf(x) }))).toMatchObject({
        outcome: 'repaired',
        resolution: 'closed-unproven',
      });

      // The original request's resend replays the closed failure; it never answers applied.
      const stored = await operations().findOne({ _id: x });
      const replay = await beginAuthorizationOperationRow(crowi, {
        kind: 'page-transition',
        actorKey: stored?.actorKey,
        command: stored?.command,
        idempotencyKey: stored?.idempotencyKey,
        requestFingerprint: stored?.requestFingerprint,
        intent: stored?.intent,
        owner: 'resend',
      });
      expect(replay).toMatchObject({ kind: 'replay', state: 'failed', result: { failure: { code: 'repair-closed-unproven' } } });
    });

    it('refuses to adopt from an operation whose result candidate is already fixed', async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: uniquePath('cand') });
      const x = await pendingLifecycle([pageId]);
      await operations().updateOne(
        { _id: x },
        {
          $set: {
            'progress.repairObligationCandidate': {
              version: 1,
              repairOperationId: hexOf(newId()),
              result: { kind: 'applied' },
              audit: null,
              invalidation: { kind: 'page', pageId: hexOf(pageId) },
            },
          },
        },
      );
      expect(
        await previewRecoveryRepair(crowi, { kind: 'adopt-marker', pageId: hexOf(pageId), operationId: hexOf(x), targetPolicyId: hexOf(root._id) }),
      ).toMatchObject({
        executable: false,
        code: 'REPAIR_BUSY',
      });
    });
  });

  describe('leaf 6の未採用stage/foreign/missing/published、revision-less正規Page、本文projection無し', () => {
    it('adopts only over content pointers this Page owns, reads metadata without a body, and accepts a Page with no content yet', async () => {
      const revisionless = await orphanMarked();
      expect(
        await previewRecoveryRepair(crowi, {
          kind: 'adopt-marker',
          pageId: hexOf(revisionless.pageId),
          operationId: hexOf(revisionless.oldOperationId),
          targetPolicyId: hexOf(revisionless.root._id),
        }),
      ).toMatchObject({
        executable: true,
      });

      const own = newId();
      const published = await orphanMarked(uniquePath('published'), { revision: own, currentRevision: own });
      await revisions().insertOne({
        _id: own,
        page: published.pageId,
        body: 'the body',
        format: 'markdown',
        authorizationStage: { id: newId(), pageId: published.pageId, accessVectorDigest: 'v' },
      } as never);
      expect(
        await previewRecoveryRepair(crowi, {
          kind: 'adopt-marker',
          pageId: hexOf(published.pageId),
          operationId: hexOf(published.oldOperationId),
          targetPolicyId: hexOf(published.root._id),
        }),
      ).toMatchObject({
        executable: true,
      });

      const foreignRevision = newId();
      const foreign = await orphanMarked(uniquePath('foreign'), { revision: foreignRevision });
      await revisions().insertOne({ _id: foreignRevision, page: newId(), body: 'someone else', format: 'markdown' } as never);
      const missing = await orphanMarked(uniquePath('norev'), { revision: newId() });
      for (const target of [foreign, missing]) {
        expect(
          await previewRecoveryRepair(crowi, {
            kind: 'adopt-marker',
            pageId: hexOf(target.pageId),
            operationId: hexOf(target.oldOperationId),
            targetPolicyId: hexOf(target.root._id),
          }),
        ).toMatchObject({
          executable: false,
          code: 'RESTORE_METADATA_REQUIRED',
        });
      }

      // The metadata read never projects a body or a title.
      const find = jest.spyOn((await import('mongoose')).default.model('Page').collection, 'findOne');
      await readRecoveryPageMetadata(crowi, published.pageId);
      const projection = (find.mock.calls[0]?.[1] as { projection?: Record<string, unknown> })?.projection ?? {};
      expect(Object.keys(projection)).not.toEqual(expect.arrayContaining(['body']));
      expect(Object.keys(projection).some((key) => ['body', 'title'].includes(key))).toBe(false);
    });
  });
});

describe('the recovery re-point never aims `/` at a page-scope policy', () => {
  it('resolves the canonical target of `/` to the root even when `/` holds its own policy', async () => {
    const root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
    const top = newId();
    const own = await publishPolicy(crowi, [binding('user', admin._id, 'manage')], { kind: 'page', anchorPageId: top });
    await pageUnder(own, { _id: top, path: '/', authorizationPath: '/' });
    const evidence = await loadRawPageVersionEvidence(crowi, top);
    if (!evidence) throw new Error('no evidence');
    expect(await pageModule.readCanonicalTarget(crowi, evidence)).toMatchObject({ kind: 'ok', policyId: root._id, headRevision: root.headRevision });
  });
});
