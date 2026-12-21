import { Types } from 'mongoose';
import { readAuthorizationAuditEvents } from 'src/models/authorization-audit-event';
import { validateEnvelopeField } from 'src/models/authorization-operation';
import { readAuthorizationOperationPrimary, recordProgress, scanRecoveryRequiredOperations } from 'src/models/authorization-operation';
import * as manifestModel from 'src/models/page-access-snapshot-manifest';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readPolicyByScope } from 'src/models/page-access-policy';
import * as roleModel from 'src/models/role';
import * as externalKeyModel from 'src/models/role-external-key';
import * as externalKeyWriteModel from 'src/models/role-external-key-write-state';
import * as membershipModel from 'src/models/role-membership';
import * as actorModel from 'src/models/user-authorization-state';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { binding, clearCollections, collectionOf, hexOf, makeUser, newId, publishPolicy, withPointerGateHeld } from 'src/test/authorization-fixtures';
import { createRecordingPorts, expireLease } from 'src/test/authorization-operation-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { ensureAccessPolicyBootstrap } from './access-policy-bootstrap';
import { readRoleMappingConfirmationFacts } from './admin-role-reads';
import {
  type AdminOperationContext,
  type AdminOperationOutcome,
  createAdminAuditAppender,
  buildPlanAdminRequest,
  createAdminAuthorizationDispatcher,
  createMembershipChangeResumer,
  createRoleDeleteResumer,
  createRoleWriteResumer,
  inspectMembershipIntentEvidence,
  inspectRoleDeleteIntentEvidence,
  inspectRoleWriteIntentEvidence,
  runMembershipChange,
  runRoleDelete,
  runRoleWrite,
  runRootPolicyEdit,
  startAdminOperation,
  validateAdminAuditDescriptor,
} from './admin-operations';
import * as opsModule from './authorization-operations';
import {
  type AuthorizationOperationPorts,
  beginAuthorizationOperation,
  failAuthorizationOperationAfterConflict,
  inspectPolicyIntentEvidence,
  sweepAuthorizationOperations,
} from './authorization-operations';
import * as bindingsModule from './policy-bindings';
import { computeActionableManagers } from './policy-bindings';

const operations = () => collectionOf('authorizationoperations');
const audits = () => collectionOf('authorizationauditevents');
const roles = () => collectionOf('roles');
const states = () => collectionOf('userauthorizationstates');

let admin: { _id: Types.ObjectId };
let keySeq = 0;
const key = (): string => `key-${Date.now()}-${keySeq++}`;
const oid = (hex: string): Types.ObjectId => new Types.ObjectId(hex);

/** A registered invalidation port that records what it accepted. */
function workingPorts() {
  const recording = createRecordingPorts();
  return { recording, ports: { invalidationPublisher: recording.ports.invalidationPublisher } as Partial<AuthorizationOperationPorts> };
}

const contextOf = (
  ports: Partial<AuthorizationOperationPorts> = workingPorts().ports,
  idempotencyKey = key(),
  actorId?: Types.ObjectId,
): AdminOperationContext => ({
  dispatcher: createAdminAuthorizationDispatcher(crowi, ports),
  actorId: actorId ?? admin._id,
  idempotencyKey,
});

const succeeded = (outcome: AdminOperationOutcome | { kind: string }) => {
  if (outcome.kind !== 'succeeded') throw new Error(`expected succeeded, got ${JSON.stringify(outcome)}`);
  return (outcome as Extract<AdminOperationOutcome, { kind: 'succeeded' }>).response;
};

const failed = (outcome: AdminOperationOutcome | { kind: string }) => {
  if (outcome.kind !== 'failed') throw new Error(`expected failed, got ${JSON.stringify(outcome)}`);
  return outcome as Extract<AdminOperationOutcome, { kind: 'failed' }>;
};

const pending = (outcome: AdminOperationOutcome | { kind: string }) => {
  if (outcome.kind !== 'pending') throw new Error(`expected pending, got ${JSON.stringify(outcome)}`);
  return oid((outcome as { operationId: string }).operationId);
};

const createRoleOp = async (displayName = `Role ${hexOf(newId())}`, context = contextOf()) => {
  const response = succeeded(await runRoleWrite(crowi, context, { action: 'create', values: { displayName } }));
  return { response, roleId: oid((response.body.role as { id: string }).id) };
};

const addMember = async (roleId: Types.ObjectId, userId: Types.ObjectId) =>
  succeeded(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId }));

const everyoneId = async () => ((await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId })._id;
const rootHead = async () => (await readPolicyByScope(crowi, { kind: 'root' })) as NonNullable<Awaited<ReturnType<typeof readPolicyByScope>>>;
const auditRowsFor = (operationId: string | Types.ObjectId) =>
  audits()
    .find({ operationId: String(operationId) })
    .toArray();
const operationRow = (id: Types.ObjectId) => operations().findOne({ _id: id });
const readOperationProgressOf = (row: unknown): Record<string, unknown> =>
  ((row as { progress?: Record<string, unknown> } | null)?.progress ?? {}) as Record<string, unknown>;
const latestOperation = async (kind: string) => (await operations().find({ kind }).sort({ _id: -1 }).limit(1).toArray())[0];

/** A Role whose only manager path runs through one member: removing that member loses the manager of a policy. */
async function managerLossSetup() {
  const { roleId } = await createRoleOp();
  const member = await makeUser(crowi);
  const reader = await makeUser(crowi);
  const head = await publishPolicy(crowi, [binding('role', roleId, 'manage'), binding('user', reader._id, 'read')]);
  await addMember(roleId, member._id);
  return { roleId, member, reader, head };
}

/** Resend the same idempotency key after the operation's lease has lapsed. */
async function resendAfterExpiry<T>(operationId: Types.ObjectId, run: () => Promise<T>): Promise<T> {
  await expireLease(operations(), operationId);
  return run();
}

beforeAll(async () => {
  admin = await makeUser(crowi);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections(
    'authorizationoperations',
    'authorizationauditevents',
    'roleexternalkeys',
    'roleexternalkeywritestates',
    'userauthorizationstates',
    'rolememberships',
    'pageaccesspolicies',
    'pageaccessgrants',
    'pageaccesssnapshotmanifests',
  );
  await roles().deleteMany({ normalizedName: { $ne: 'everyone' } });
  // Every case starts from the fresh-install root policy.
  await ensureAccessPolicyBootstrap(crowi);
});

describe('admin operations', () => {
  describe('D-2c 成功終端', () => {
    it('D-2c の全8 action で実 terminalize まで通し succeeded / finishedAt / lease:null・保存 kind・failure field 不在・depth上限を検証。通常完了、各 domain 適用後 crash からの resume、port 登録後の sweep も終端する。membership / policy の applied-current / applied-superseded は完全な results を settle に渡し、bare default に落ちず relation / cleanup / 義務より先に終端しない', async () => {
      const everyone = await everyoneId();
      const runEight = async (ports: Partial<AuthorizationOperationPorts>, finishPending: (id: Types.ObjectId) => Promise<void>) => {
        const ids: Types.ObjectId[] = [];
        const take = async (outcome: AdminOperationOutcome | { kind: string }) => {
          const id =
            outcome.kind === 'succeeded'
              ? oid((outcome as Extract<AdminOperationOutcome, { kind: 'succeeded' }>).response.body.operationId as string)
              : pending(outcome);
          if (outcome.kind !== 'succeeded') await finishPending(id);
          ids.push(id);
        };
        await take(await runRoleWrite(crowi, contextOf(ports), { action: 'create', values: { displayName: `Eight ${hexOf(newId())}` } }));
        const roleId = oid((await operationRow(ids[0]))?.intent.roleWrite.roleId);
        await take(await runRoleWrite(crowi, contextOf(ports), { action: 'update', roleId, values: { description: 'described', color: '#abcdef', order: 2 } }));
        await take(
          await runRoleWrite(crowi, contextOf(ports), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: `g-${hexOf(roleId)}` } }),
        );
        await take(
          await runRoleWrite(crowi, contextOf(ports), { action: 'external-key.unset', roleId, pair: { provider: 'okta', externalId: `g-${hexOf(roleId)}` } }),
        );
        const member = await makeUser(crowi);
        await take(await runMembershipChange(crowi, contextOf(ports), { action: 'add', roleId, userId: member._id }));
        await take(await runMembershipChange(crowi, contextOf(ports), { action: 'remove', roleId, userId: member._id }));
        await take(await runRoleDelete(crowi, contextOf(ports), { roleId }));
        await take(
          await runRootPolicyEdit(crowi, contextOf(ports), {
            expectedRevision: (await rootHead()).headRevision,
            bindings: [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')],
          }),
        );
        return { ids, roleId, member };
      };

      const expectTerminal = async (ids: Types.ObjectId[]) => {
        const shapes: Record<string, string[]> = {};
        for (const id of ids) {
          const row = await operationRow(id);
          expect(row).toMatchObject({ state: 'succeeded', lease: null, result: { operationId: hexOf(id) } });
          expect(row?.finishedAt).toBeInstanceOf(Date);
          expect(row?.result).not.toHaveProperty('failure');
          expect(['applied', 'applied-then-superseded']).toContain(row?.result.kind);
          // A full envelope, not the bare `{ kind }` default, and within the envelope depth limit.
          expect(opsModule.readOperationProgress(row as never).audit?.appended).toBe(true);
          expect(await auditRowsFor(id)).toHaveLength(1);
          shapes[`${row?.kind}:${row?.intent.roleWrite?.action ?? row?.intent.membership?.action ?? ''}`] = Object.keys(row?.result).sort();
        }
        expect(shapes).toEqual({
          'role-write:create': ['kind', 'operationId', 'role'],
          'role-write:update': ['kind', 'operationId', 'role'],
          'role-write:external-key.set': ['externalKey', 'kind', 'operationId'],
          'role-write:external-key.unset': ['externalKey', 'kind', 'operationId'],
          'membership-change:add': ['generation', 'kind', 'operationId', 'roleIds'],
          'membership-change:remove': ['generation', 'kind', 'operationId', 'roleIds'],
          'role-delete:': ['kind', 'operationId', 'roleId', 'status'],
          'policy-edit:': ['kind', 'operationId', 'policyId', 'policyRevision'],
        });
      };

      // 1. Ordinary completion with a registered port.
      const normal = await runEight(workingPorts().ports, async () => {
        throw new Error('nothing should stay pending');
      });
      await expectTerminal(normal.ids);
      const update = await operationRow(normal.ids[1]);
      expect(update?.result.role).toMatchObject({ description: 'described', color: '#abcdef', order: 2, status: 'active' });
      expect(await collectionOf('rolememberships').findOne({ roleId: normal.roleId, userId: normal.member._id })).toMatchObject({ present: false });

      // 2. Each applied, left pending without a port (as after a crash past the domain write), then finished by the sweep once the port is there.
      const swept = await runEight({}, async (id) => {
        const row = await operationRow(id);
        expect(row).toMatchObject({ state: 'pending', result: null });
        await expireLease(operations(), id);
        await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, workingPorts().ports));
      });
      await expectTerminal(swept.ids);
      expect(await collectionOf('roleexternalkeys').countDocuments({ roleId: swept.roleId })).toBe(0);
    });
  });

  describe('D-3 所属変更', () => {
    it('D-3 の add-only / remove、none / loss、65件目、既所属追加は CAS 0回・generation 不変、同じ key の replay。D-4 の remove assessment は scope-mismatch / null head / grant・manifest 破損で failed・CASなし・予約なし、適用済み replay は assessment を呼ばず義務再開', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);

      // add-only, then the same key again: the stored success, not a second change.
      const addKey = key();
      const added = succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId, userId: user._id }));
      expect(added.body).toMatchObject({ outcome: 'applied', roleIds: [hexOf(roleId)], generation: 1 });
      expect(succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId, userId: user._id }))).toEqual(added);

      // An existing member is refused before any CAS, and the generation does not move.
      const cas = jest.spyOn(actorModel, 'compareAndSetRoleIds');
      expect(failed(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id }))).toMatchObject({
        code: 'already-a-member',
        replay: false,
      });
      expect(cas).not.toHaveBeenCalled();
      expect((await readUserAuthorizationState(crowi, user._id)).generation).toBe(1);
      cas.mockRestore();

      // The 65th Role is refused, also without a CAS.
      const crowded = await makeUser(crowi);
      await states().insertOne({ userId: crowded._id, generation: 3, roleIds: Array.from({ length: 64 }, () => newId()), claims: [], roleIdsReceipt: null });
      const capped = jest.spyOn(actorModel, 'compareAndSetRoleIds');
      expect(failed(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: crowded._id })).code).toBe('role-limit-exceeded');
      expect(capped).not.toHaveBeenCalled();
      expect((await readUserAuthorizationState(crowi, crowded._id)).generation).toBe(3);
      capped.mockRestore();

      // A removal that loses nothing needs no confirmation.
      expect(succeeded(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId, userId: user._id })).body).toMatchObject({
        roleIds: [],
        generation: 2,
      });

      // A removal that loses a manager is refused with what it would lose, and succeeds once exactly that is confirmed.
      const loss = await managerLossSetup();
      const refused = failed(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: loss.roleId, userId: loss.member._id }));
      expect(refused).toMatchObject({ code: 'destructive-confirmation-required', replay: false, details: { reason: 'no-actionable-manager' } });
      expect(refused.details?.policies).toEqual([{ policyId: hexOf(loss.head._id), anchorPageId: hexOf(loss.head.anchorPageId as Types.ObjectId) }]);
      expect(
        succeeded(
          await runMembershipChange(crowi, contextOf(), {
            action: 'remove',
            roleId: loss.roleId,
            userId: loss.member._id,
            confirmDestructive: true,
            confirmationDigest: refused.details?.digest,
          }),
        ).body.outcome,
      ).toBe('applied');

      // The assessment reads the Role's policies: any head it cannot trust fails the removal, with no CAS and no reservation.
      for (const corruption of ['null-head', 'grant', 'scope-mismatch'] as const) {
        const { roleId: r } = await createRoleOp();
        const member = await makeUser(crowi);
        await addMember(r, member._id);
        const head = await publishPolicy(crowi, [binding('role', r, 'manage'), binding('user', admin._id, 'manage')]);
        if (corruption === 'null-head') await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { headRevision: null } });
        if (corruption === 'grant') await collectionOf('pageaccessgrants').deleteMany({ policyId: head._id });
        if (corruption === 'scope-mismatch') await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { scopeKey: 'root-ish' } });
        const spy = jest.spyOn(actorModel, 'compareAndSetRoleIds');
        const outcome = failed(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: r, userId: member._id }));
        expect(outcome.code).toBe(corruption === 'scope-mismatch' ? 'policy-scope-mismatch' : 'policy-unusable');
        expect(outcome.details).toMatchObject({ roleId: hexOf(r), userId: hexOf(member._id) });
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
        expect((await roles().findOne({ _id: r }))?.adminWrite?.operationId).not.toEqual((await latestOperation('membership-change'))._id);
        await collectionOf('pageaccesspolicies').deleteOne({ _id: head._id });
      }

      // An applied removal resumed after a crash finishes its obligations without assessing again.
      const again = await managerLossSetup();
      const unregistered = key();
      const first = failed(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: again.roleId, userId: again.member._id }));
      const confirmedRemoval = {
        action: 'remove' as const,
        roleId: again.roleId,
        userId: again.member._id,
        confirmDestructive: true,
        confirmationDigest: first.details?.digest,
      };
      const pendingId = pending(await runMembershipChange(crowi, contextOf({}, unregistered), confirmedRemoval));
      const assess = jest.spyOn(actorModel, 'assessManagerLoss');
      const resumed = await resendAfterExpiry(pendingId, () => runMembershipChange(crowi, contextOf(undefined, unregistered), confirmedRemoval));
      expect(succeeded(resumed).body.outcome).toBe('applied');
      expect(assess).not.toHaveBeenCalled();
      expect(await auditRowsFor(pendingId)).toHaveLength(1);
    });

    it('C-4 R-4 の順序を固定して inactive ID を残し、admin remove の assessment / 確認 / CAS / relation で除去し枠が戻る。inactive add は拒否、既存 replay は mutable Role check より優先', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      // add checks the Role is active; the Role is then deactivated; only then does the add's actor CAS run.
      const real = actorModel.compareAndSetRoleIds;
      jest.spyOn(actorModel, 'compareAndSetRoleIds').mockImplementationOnce(async (c, input) => {
        succeeded(await runRoleDelete(crowi, contextOf(), { roleId }));
        return real(c, input);
      });
      const addKey = key();
      expect(succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId, userId: user._id })).body.outcome).toBe(
        'applied',
      );
      jest.restoreAllMocks();
      expect((await roles().findOne({ _id: roleId }))?.status).toBe('inactive');
      // The inactive id stays in the authoritative set and counts against the 64-Role cap.
      expect((await readUserAuthorizationState(crowi, user._id)).roleIds.map(hexOf)).toEqual([hexOf(roleId)]);

      // A new add of the inactive Role is refused; the earlier request's replay still reports its stored success.
      expect(failed(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id })).code).toBe('role-inactive');
      expect(succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId, userId: user._id })).body.outcome).toBe(
        'applied',
      );

      // The admin removal accepts the inactive id and removes it through the ordinary assessment, CAS and relation write.
      const assess = jest.spyOn(actorModel, 'assessManagerLoss');
      const removed = succeeded(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId, userId: user._id }));
      expect(assess).toHaveBeenCalledTimes(1);
      expect(removed.body).toMatchObject({ roleIds: [], outcome: 'applied' });
      expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);
      expect(await collectionOf('rolememberships').findOne({ roleId, userId: user._id })).toMatchObject({ present: false });
    });
  });

  describe('F-1 / F-0a', () => {
    it('F-1 の remove CAS 後・cas.completed 前 crash と manager-loss digest 変化、relation / audit の完了', async () => {
      const loss = await managerLossSetup();
      const refused = failed(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: loss.roleId, userId: loss.member._id }));
      const removal = {
        action: 'remove' as const,
        roleId: loss.roleId,
        userId: loss.member._id,
        confirmDestructive: true,
        confirmationDigest: refused.details?.digest,
      };
      const removalKey = key();
      // Crash right after the CAS landed, before its completion is recorded.
      const realCas = actorModel.compareAndSetRoleIds;
      jest.spyOn(actorModel, 'compareAndSetRoleIds').mockImplementationOnce(async (c, input) => {
        await realCas(c, input);
        throw new Error('crash after CAS');
      });
      await expect(runMembershipChange(crowi, contextOf(undefined, removalKey), removal)).rejects.toThrow('crash after CAS');
      jest.restoreAllMocks();
      const operation = await latestOperation('membership-change');
      expect(operation.progress.cas).toBeUndefined();
      expect((await readUserAuthorizationState(crowi, loss.member._id)).roleIds).toEqual([]);
      expect(await collectionOf('rolememberships').findOne({ roleId: loss.roleId, userId: loss.member._id })).toMatchObject({ present: true });

      // The loss the confirmation covered is gone now: another manager appears, so a fresh assessment would say "none".
      await addMember(loss.roleId, (await makeUser(crowi))._id);
      const resumed = await resendAfterExpiry(operation._id, () => runMembershipChange(crowi, contextOf(undefined, removalKey), removal));
      expect(succeeded(resumed).body).toMatchObject({ outcome: 'applied', roleIds: [] });
      expect(await collectionOf('rolememberships').findOne({ roleId: loss.roleId, userId: loss.member._id })).toMatchObject({ present: false });
      expect(await auditRowsFor(operation._id)).toHaveLength(1);
    });

    it('F-1 / D-2c の relation 適用後・settle の再検査前に別操作が世代を進めると、reconciliation 後の snapshot を applied-then-superseded として終端保存する', async () => {
      const { roleId: first } = await createRoleOp();
      const { roleId: second } = await createRoleOp();
      const user = await makeUser(crowi);
      const addKey = key();
      let interleaved: Types.ObjectId | null = null;
      const realSettle = opsModule.settleOperationFromEvidence;
      jest.spyOn(opsModule, 'settleOperationFromEvidence').mockImplementationOnce(async (...args) => {
        // The add of `first` has written its CAS and its relation row; another admin adds `second` before it is judged.
        const other = succeeded(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId: second, userId: user._id }));
        interleaved = oid(other.body.operationId as string);
        return realSettle(...args);
      });
      const response = succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId: first, userId: user._id }));
      jest.restoreAllMocks();
      expect(interleaved).not.toBeNull();

      const both = [hexOf(first), hexOf(second)].sort();
      expect(response).toEqual({
        status: 200,
        body: { operationId: response.body.operationId, outcome: 'applied-then-superseded', roleIds: both, generation: 2 },
      });
      const stored = await operationRow(oid(response.body.operationId as string));
      expect(stored?.result).toEqual({ kind: 'applied-then-superseded', operationId: response.body.operationId, roleIds: both, generation: 2 });
      expect(await auditRowsFor(response.body.operationId as string)).toHaveLength(1);
      for (const roleId of [first, second]) {
        expect(await collectionOf('rolememberships').findOne({ roleId, userId: user._id })).toMatchObject({ present: true });
      }
      // The same key replays the stored snapshot, not the state now.
      succeeded(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: second, userId: user._id }));
      expect(succeeded(await runMembershipChange(crowi, contextOf(undefined, addKey), { action: 'add', roleId: first, userId: user._id }))).toEqual(response);
    });

    it('F-1 の begin 後・preflight 完了前 crash からの再開も Role / User / 現在所属の検証を通し、inactive Role・消えた User への add は CAS を発行せず失敗終端する', async () => {
      const user = await makeUser(crowi);
      const { roleId: retired } = await createRoleOp();
      const { roleId: kept } = await createRoleOp();
      const vanishing = await makeUser(crowi);
      const crashBeforePreflight = () => jest.spyOn(roleModel, 'readActiveRoles').mockRejectedValueOnce(new Error('crash before preflight'));

      // The Role is retired while the add that named it lies crashed between begin and its preflight.
      const retiredKey = key();
      crashBeforePreflight();
      await expect(runMembershipChange(crowi, contextOf(undefined, retiredKey), { action: 'add', roleId: retired, userId: user._id })).rejects.toThrow(
        'crash before preflight',
      );
      jest.restoreAllMocks();
      const retiredOp = await latestOperation('membership-change');
      succeeded(await runRoleDelete(crowi, contextOf(), { roleId: retired }));

      // The User row is removed while the other add lies crashed the same way.
      const vanishingKey = key();
      crashBeforePreflight();
      await expect(runMembershipChange(crowi, contextOf(undefined, vanishingKey), { action: 'add', roleId: kept, userId: vanishing._id })).rejects.toThrow(
        'crash before preflight',
      );
      jest.restoreAllMocks();
      const vanishingOp = await latestOperation('membership-change');
      await crowi.model('User').deleteOne({ _id: vanishing._id });

      const cas = jest.spyOn(actorModel, 'compareAndSetRoleIds');
      const retiredOutcome = await resendAfterExpiry(retiredOp._id, () =>
        runMembershipChange(crowi, contextOf(undefined, retiredKey), { action: 'add', roleId: retired, userId: user._id }),
      );
      const vanishingOutcome = await resendAfterExpiry(vanishingOp._id, () =>
        runMembershipChange(crowi, contextOf(undefined, vanishingKey), { action: 'add', roleId: kept, userId: vanishing._id }),
      );
      expect(cas).not.toHaveBeenCalled();
      expect(failed(retiredOutcome).code).toBe('role-inactive');
      expect(failed(vanishingOutcome).code).toBe('not-found');
      for (const [op, userId] of [
        [retiredOp, user._id],
        [vanishingOp, vanishing._id],
      ] as const) {
        expect(await operationRow(op._id)).toMatchObject({ state: 'failed' });
        expect((await readUserAuthorizationState(crowi, userId)).generation).toBe(0);
        expect(await auditRowsFor(op._id)).toHaveLength(0);
      }
    });

    it('F-1 / D-2 の CAS 後・relation 前 crash を後続操作が追い越すと、再開は port 未登録で pending のままでも義務より先に reconciliation を終え所属行が揃う', async () => {
      const { roleId: first } = await createRoleOp();
      const { roleId: second } = await createRoleOp();
      const user = await makeUser(crowi);
      const firstKey = key();
      jest.spyOn(membershipModel, 'addRoleMembership').mockRejectedValueOnce(new Error('crash before relation'));
      await expect(runMembershipChange(crowi, contextOf(undefined, firstKey), { action: 'add', roleId: first, userId: user._id })).rejects.toThrow(
        'crash before relation',
      );
      jest.restoreAllMocks();
      const operation = await latestOperation('membership-change');
      expect(await collectionOf('rolememberships').findOne({ roleId: first, userId: user._id })).toBeNull();

      // Another administrator's add moves the actor past the crashed one and writes only its own relation row.
      succeeded(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId: second, userId: user._id }));
      expect(await collectionOf('rolememberships').findOne({ roleId: first, userId: user._id })).toBeNull();

      const resumed = await resendAfterExpiry(operation._id, () =>
        runMembershipChange(crowi, contextOf({}, firstKey), { action: 'add', roleId: first, userId: user._id }),
      );
      expect(pending(resumed)).toEqual(operation._id);
      for (const roleId of [first, second]) {
        expect(await collectionOf('rolememberships').findOne({ roleId, userId: user._id })).toMatchObject({ present: true });
      }
      expect(await operationRow(operation._id)).toMatchObject({ state: 'pending' });
    });

    it('F-0a の4 inspector の absent / prepared / applied / indeterminate と各失敗 helper、fresh 未発行の generation+2 競合', async () => {
      const opOf = (intent: Record<string, unknown>, progress: Record<string, unknown> = { firstDurableStep: false }) =>
        ({ _id: newId(), kind: 'x', intent, progress }) as never;

      // role-write
      const { roleId } = await createRoleOp();
      const writeIntent = (action = 'update') => ({ roleWrite: { action, roleId: hexOf(roleId), values: {}, pair: { provider: 'okta', externalId: 'g' } } });
      const write = opOf(writeIntent());
      expect(await inspectRoleWriteIntentEvidence(crowi, write)).toEqual({ kind: 'absent' });
      expect(await roleModel.reserveRoleAdminWrite(crowi, { roleId, operationId: (write as { _id: Types.ObjectId })._id })).toBe('reserved');
      expect(await inspectRoleWriteIntentEvidence(crowi, write)).toEqual({ kind: 'prepared-only' });
      expect(
        await roleModel.applyRoleWrite(crowi, { operationId: (write as { _id: Types.ObjectId })._id, intent: { action: 'update', roleId, values: {} } }),
      ).toMatchObject({
        kind: 'applied',
      });
      expect(await inspectRoleWriteIntentEvidence(crowi, write)).toEqual({ kind: 'applied-current' });
      expect(await inspectRoleWriteIntentEvidence(crowi, opOf(writeIntent(), { domainApplied: true }))).toEqual({
        kind: 'indeterminate',
        code: 'corrupt-evidence',
      });
      const setOp = opOf(writeIntent('external-key.set'));
      await collectionOf('roleexternalkeywritestates').insertOne({
        provider: 'okta',
        externalId: 'g',
        roleId,
        action: 'external-key.set',
        operationId: (setOp as { _id: Types.ObjectId })._id,
        phase: 'issuing',
        expectedRowId: null,
      });
      expect(await inspectRoleWriteIntentEvidence(crowi, setOp)).toEqual({ kind: 'indeterminate', code: 'external-key-write-uncertain' });

      // role-delete
      const { roleId: doomed } = await createRoleOp();
      const del = opOf({ roleId: hexOf(doomed) });
      const delId = (del as { _id: Types.ObjectId })._id;
      expect(await inspectRoleDeleteIntentEvidence(crowi, del)).toEqual({ kind: 'absent' });
      expect(await roleModel.reserveRoleAdminWrite(crowi, { roleId: doomed, operationId: delId })).toBe('reserved');
      expect(await inspectRoleDeleteIntentEvidence(crowi, del)).toEqual({ kind: 'prepared-only' });
      const preflight = await roleModel.preflightRoleDeactivation(crowi, doomed);
      if (preflight.kind !== 'clear') throw new Error('expected clear');
      expect(await roleModel.deactivateRole(crowi, { permit: preflight.permit, operationId: delId })).toEqual({ kind: 'deactivated' });
      expect(await inspectRoleDeleteIntentEvidence(crowi, del)).toEqual({ kind: 'applied-current' });
      // Another operation's tombstone is not this one's.
      expect(await inspectRoleDeleteIntentEvidence(crowi, opOf({ roleId: hexOf(doomed) }))).toEqual({ kind: 'absent' });
      expect(await inspectRoleDeleteIntentEvidence(crowi, opOf({ roleId: hexOf(newId()) }, { domainApplied: true }))).toEqual({
        kind: 'indeterminate',
        code: 'corrupt-evidence',
      });

      // membership-change
      const member = await makeUser(crowi);
      const membershipOp = opOf({
        membership: { action: 'add', userId: hexOf(member._id), roleId: hexOf(roleId), expectedGeneration: 0, nextRoleIds: [hexOf(roleId)] },
      });
      const membershipId = (membershipOp as { _id: Types.ObjectId })._id;
      expect(await inspectMembershipIntentEvidence(crowi, membershipOp)).toEqual({ kind: 'absent' });
      await actorModel.compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: membershipId, userId: member._id, expectedGeneration: 0, next: [roleId] });
      expect(await inspectMembershipIntentEvidence(crowi, membershipOp)).toEqual({ kind: 'applied-current' });
      await actorModel.compareAndSetClaims(crowi, { userId: member._id, expectedGeneration: 1, next: [{ pageId: newId() }] });
      expect(await inspectMembershipIntentEvidence(crowi, membershipOp)).toEqual({ kind: 'applied-superseded' });
      // Another user moved on twice without this operation's receipt: not judged.
      const moved = await makeUser(crowi);
      await actorModel.compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: moved._id, expectedGeneration: 0, next: [roleId] });
      await actorModel.compareAndSetClaims(crowi, { userId: moved._id, expectedGeneration: 1, next: [{ pageId: newId() }] });
      const movedOp = opOf({
        membership: { action: 'add', userId: hexOf(moved._id), roleId: hexOf(roleId), expectedGeneration: 0, nextRoleIds: [hexOf(roleId)] },
      });
      expect(await inspectMembershipIntentEvidence(crowi, movedOp)).toEqual({ kind: 'indeterminate', code: 'corrupt-evidence' });

      // policy-edit: the manifest decides first.
      const policyOp = opOf({ policy: { policyId: hexOf((await rootHead())._id), policyRevision: hexOf(newId()), expectedHeadRevision: null } });
      expect(await inspectPolicyIntentEvidence(crowi, policyOp)).toEqual({ kind: 'absent' });

      // The failure helpers follow the evidence: an operation whose own write applied is never failed as a conflict,
      // one with nothing of its own is.
      const { roleId: helperRole } = await createRoleOp();
      const beginHelper = async () =>
        (await opsModule.beginAuthorizationOperation(crowi, {
          kind: 'role-write',
          actorKey: hexOf(admin._id),
          command: 'test',
          idempotencyKey: key(),
          requestFingerprint: 'a'.repeat(64),
          intent: {
            roleWrite: { action: 'update', roleId: hexOf(helperRole), values: {} },
            audit: null,
            invalidation: { kind: 'role', roleId: hexOf(helperRole) },
          },
          owner: 'owner-a',
        })) as Extract<Awaited<ReturnType<typeof opsModule.beginAuthorizationOperation>>, { kind: 'created' }>;
      const appliedOp = await beginHelper();
      await roleModel.reserveRoleAdminWrite(crowi, { roleId: helperRole, operationId: appliedOp.operation._id });
      await roleModel.applyRoleWrite(crowi, { operationId: appliedOp.operation._id, intent: { action: 'update', roleId: helperRole, values: { order: 1 } } });
      expect(
        await failAuthorizationOperationAfterConflict(crowi, appliedOp.operation._id, appliedOp.token, inspectRoleWriteIntentEvidence, { code: 'x' }),
      ).toBe('must-resume');
      const untouchedOp = await beginHelper();
      expect(
        await failAuthorizationOperationAfterConflict(crowi, untouchedOp.operation._id, untouchedOp.token, inspectRoleWriteIntentEvidence, { code: 'x' }),
      ).toBe('failed');

      // A just-created add whose actor moved two generations before its CAS: the unspent permit proves nothing started.
      const racer = await makeUser(crowi);
      const realBegin = opsModule.beginAuthorizationOperation;
      jest.spyOn(opsModule, 'beginAuthorizationOperation').mockImplementationOnce(async (c, input) => {
        await actorModel.compareAndSetClaims(crowi, { userId: racer._id, expectedGeneration: 0, next: [{ pageId: newId() }] });
        await actorModel.compareAndSetClaims(crowi, { userId: racer._id, expectedGeneration: 1, next: [] });
        return realBegin(c, input);
      });
      const raced = await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: racer._id });
      expect(failed(raced).code).toBe('actor-generation-stale');
      const racerOp = await latestOperation('membership-change');
      expect(racerOp).toMatchObject({ state: 'failed', result: { failure: { kind: 'before-start', code: 'actor-generation-stale' } } });
    });

    it('F-0b / D-2a の実障害注入: pair の applied receipt 保存後・Role 転記前、set / unset の raw write 後・receipt 保存前、update / delete の domain 適用後の crash から再開結果・回復 marker・監査非重複', async () => {
      const { roleId } = await createRoleOp();
      const Key = crowi.model('RoleExternalKey');
      const writeStates = () => collectionOf('roleexternalkeywritestates');
      const realApplyRoleWrite = roleModel.applyRoleWrite;

      // 1. The pair record holds its applied receipt, and the process dies before the Role takes it over. The same key
      //    resumes from the pair receipt: the raw command is not issued again, the Role takes the receipt, one audit row.
      for (const action of ['external-key.set', 'external-key.unset'] as const) {
        const request = { action, roleId, pair: { provider: 'okta', externalId: 'transfer' } };
        const requestKey = key();
        jest.spyOn(roleModel, 'applyRoleWrite').mockImplementation(async (c, input) => {
          if ('receipt' in input.intent) throw new Error('crash before transfer');
          return realApplyRoleWrite(c, input);
        });
        await expect(runRoleWrite(crowi, contextOf(undefined, requestKey), request)).rejects.toThrow('crash before transfer');
        jest.restoreAllMocks();
        const op = await latestOperation('role-write');
        expect(await writeStates().findOne({ operationId: op._id })).toMatchObject({ phase: 'applied' });
        expect((await roles().findOne({ _id: roleId }))?.adminWrite).toMatchObject({ operationId: op._id, phase: 'reserved' });
        expect(await auditRowsFor(op._id)).toHaveLength(0);

        const insert = jest.spyOn(Key.collection, 'insertOne');
        const remove = jest.spyOn(Key, 'deleteOne');
        const resumed = succeeded(await resendAfterExpiry(op._id, () => runRoleWrite(crowi, contextOf(undefined, requestKey), request)));
        expect(insert).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        jest.restoreAllMocks();
        expect(resumed.body).toEqual({
          operationId: hexOf(op._id),
          outcome: 'applied',
          externalKey: {
            provider: 'okta',
            externalId: 'transfer',
            roleId: hexOf(roleId),
            present: action === 'external-key.set',
            ...(action === 'external-key.set' ? { label: null } : {}),
          },
        });
        expect((await roles().findOne({ _id: roleId }))?.adminWrite).toMatchObject({ operationId: op._id, phase: 'applied' });
        expect(await operationRow(op._id)).toMatchObject({ state: 'succeeded' });
        expect(opsModule.readOperationProgress((await operationRow(op._id)) as never).recovery).toBeUndefined();
        expect(await auditRowsFor(op._id)).toHaveLength(1);
        expect(await Key.countDocuments({ provider: 'okta', externalId: 'transfer' })).toBe(action === 'external-key.set' ? 1 : 0);
        // A further resend is the stored result, with no second audit row.
        expect(succeeded(await runRoleWrite(crowi, contextOf(undefined, requestKey), request))).toEqual(resumed);
        expect(await auditRowsFor(op._id)).toHaveLength(1);
      }

      // 2. The raw command itself went through and the process died before its receipt was saved. Nothing can tell the
      //    write apart from one that never happened, so the operation is flagged and nothing is issued again.
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'raw-unset' } }));
      const crashes = [
        {
          request: { action: 'external-key.unset' as const, roleId, pair: { provider: 'okta', externalId: 'raw-unset' } },
          inject: () =>
            jest.spyOn(Key, 'deleteOne').mockImplementationOnce(((filter: Record<string, unknown>) =>
              Key.collection.deleteOne(filter).then(() => {
                throw new Error('crash after delete');
              })) as never),
          rawCount: 0,
        },
        {
          request: { action: 'external-key.set' as const, roleId, pair: { provider: 'okta', externalId: 'raw-set' } },
          inject: () => {
            const realInsert = Key.collection.insertOne.bind(Key.collection);
            return jest.spyOn(Key.collection, 'insertOne').mockImplementationOnce((async (doc: Record<string, unknown>) => {
              await realInsert(doc as never);
              throw new Error('crash after insert');
            }) as never);
          },
          rawCount: 1,
        },
      ];
      for (const { request, inject, rawCount } of crashes) {
        const requestKey = key();
        inject();
        await expect(runRoleWrite(crowi, contextOf(undefined, requestKey), request)).rejects.toThrow();
        jest.restoreAllMocks();
        const op = await latestOperation('role-write');
        expect(await writeStates().findOne({ operationId: op._id })).toMatchObject({ phase: 'issuing' });
        expect(await Key.countDocuments({ provider: 'okta', externalId: request.pair.externalId })).toBe(rawCount);

        const insert = jest.spyOn(Key.collection, 'insertOne');
        const remove = jest.spyOn(Key, 'deleteOne');
        expect(await resendAfterExpiry(op._id, () => runRoleWrite(crowi, contextOf(undefined, requestKey), request))).toEqual({ kind: 'internal-error' });
        expect(insert).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        jest.restoreAllMocks();
        const flagged = await operationRow(op._id);
        expect(flagged).toMatchObject({ state: 'pending', result: null, progress: { recovery: 'required', recoveryCode: 'external-key-write-uncertain' } });
        expect(await writeStates().findOne({ operationId: op._id })).toMatchObject({ phase: 'issuing' });
        expect(await Key.countDocuments({ provider: 'okta', externalId: request.pair.externalId })).toBe(rawCount);
        expect(await auditRowsFor(op._id)).toHaveLength(0);
        expect((await scanRecoveryRequiredOperations(crowi)).items.map((item) => hexOf(item._id))).toContain(hexOf(op._id));

        // A resend of the flagged operation neither resumes it nor touches its lease.
        await expireLease(operations(), op._id);
        const leaseBefore = (await operationRow(op._id))?.lease;
        expect(await runRoleWrite(crowi, contextOf(undefined, requestKey), request)).toMatchObject({ kind: 'busy', operationId: hexOf(op._id) });
        expect((await operationRow(op._id))?.lease).toEqual(leaseBefore);
        expect(await auditRowsFor(op._id)).toHaveLength(0);
        // The Role stays held by the flagged operation.
        expect((await roles().findOne({ _id: roleId }))?.adminWrite).toMatchObject({ operationId: op._id, phase: 'reserved' });
        await operations().updateOne(
          { _id: op._id },
          { $set: { state: 'failed', result: { kind: 'failed', failure: { kind: 'conflict', code: 'test-cleanup' } } } },
        );
      }

      // 3. update and delete: the domain write landed and the process died before the first progress record.
      for (const run of [
        (k: string) => runRoleWrite(crowi, contextOf(undefined, k), { action: 'update', roleId, values: { description: 'after crash' } }),
        (k: string) => runRoleDelete(crowi, contextOf(undefined, k), { roleId }),
      ]) {
        const requestKey = key();
        jest.spyOn(opsModule, 'advanceOperationProgress').mockImplementationOnce(async () => {
          throw new Error('crash after write');
        });
        await expect(run(requestKey)).rejects.toThrow('crash after write');
        jest.restoreAllMocks();
        const op = (await operations().find({}).sort({ _id: -1 }).limit(1).toArray())[0];
        expect(await auditRowsFor(op._id)).toHaveLength(0);
        const resumed = succeeded(await resendAfterExpiry(op._id, () => run(requestKey)));
        expect(resumed.body.operationId).toBe(hexOf(op._id));
        expect(await auditRowsFor(op._id)).toHaveLength(1);
        expect(opsModule.readOperationProgress((await operationRow(op._id)) as never).recovery).toBeUndefined();
      }
      expect(await roles().findOne({ _id: roleId })).toMatchObject({ status: 'inactive', description: 'after crash' });
    });

    it('D-3 の二管理者が同一 actor / 世代から同じ add / remove を実行し、勝者だけ成功・監査・capability、敗者は409。loss 確認なしの敗者を確認済みにしない', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      const second = await makeUser(crowi);
      // Both read the actor at the same generation before either writes.
      const [a, b] = await Promise.all([
        runMembershipChange(crowi, contextOf(undefined, key(), admin._id), { action: 'add', roleId, userId: user._id }),
        runMembershipChange(crowi, contextOf(undefined, key(), second._id), { action: 'add', roleId, userId: user._id }),
      ]);
      const outcomes = [a, b];
      expect(outcomes.filter((o) => o.kind === 'succeeded')).toHaveLength(1);
      const loser = outcomes.find((o) => o.kind === 'failed') as Extract<AdminOperationOutcome, { kind: 'failed' }>;
      expect(['actor-generation-stale', 'already-a-member']).toContain(loser.code);
      expect(await audits().countDocuments({ kind: 'membership.add' })).toBe(1);
      expect(await collectionOf('rolememberships').countDocuments({ roleId, userId: user._id, present: true })).toBe(1);

      // Two removals that each lose the only manager, both confirmed with the digest they were shown: one wins, one never succeeds.
      const loss = await managerLossSetup();
      const shown = failed(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId: loss.roleId, userId: loss.member._id }));
      const confirmed = {
        action: 'remove' as const,
        roleId: loss.roleId,
        userId: loss.member._id,
        confirmDestructive: true,
        confirmationDigest: shown.details?.digest,
      };
      const unconfirmedRival = runMembershipChange(crowi, contextOf(undefined, key(), second._id), {
        action: 'remove',
        roleId: loss.roleId,
        userId: loss.member._id,
      });
      const [winner, rival] = await Promise.all([runMembershipChange(crowi, contextOf(), confirmed), unconfirmedRival]);
      expect(winner.kind).toBe('succeeded');
      // The rival that never confirmed is never taken as confirmed by the winner's success.
      expect(rival.kind).toBe('failed');
      expect(['destructive-confirmation-required', 'actor-generation-stale', 'not-a-member']).toContain((rival as { code: string }).code);
      expect(await audits().countDocuments({ kind: 'membership.remove' })).toBe(1);
    });
  });

  describe('D-4: finishのobligations reasonを保持しaudit/publish/terminalize待ちはpendingへ写す。既存audit failureのinternal-error期待を更新し、適用未確認のrecovery-required/別pendingは成功へ変えない', () => {
    it('F-0b / D-2a の write・証拠保存・progress・audit 各境界の crash、外部鍵の曖昧な発行は recovery-required、terminal replay と他要求の結果混入拒否', async () => {
      // Crash after the create inserted its row, before its progress is recorded: the same key finishes it, one Role and one audit.
      const createKey = key();
      const realAdvance = opsModule.advanceOperationProgress;
      jest.spyOn(opsModule, 'advanceOperationProgress').mockImplementationOnce(async () => {
        throw new Error('crash after write');
      });
      await expect(runRoleWrite(crowi, contextOf(undefined, createKey), { action: 'create', values: { displayName: 'Crashy' } })).rejects.toThrow(
        'crash after write',
      );
      jest.restoreAllMocks();
      const createOp = await latestOperation('role-write');
      const resumed = succeeded(
        await resendAfterExpiry(createOp._id, () =>
          runRoleWrite(crowi, contextOf(undefined, createKey), { action: 'create', values: { displayName: 'Crashy' } }),
        ),
      );
      expect(await roles().countDocuments({ normalizedName: 'crashy' })).toBe(1);
      expect((resumed.body.role as { id: string }).id).toBe(createOp.intent.roleWrite.roleId);
      expect(await auditRowsFor(createOp._id)).toHaveLength(1);
      void realAdvance;

      // Crash at the audit append: pending, and the same key converges on one change and one audit row.
      const roleId = oid((resumed.body.role as { id: string }).id);
      const flaky = createAdminAuditAppender();
      let auditFailures = 1;
      const auditPorts: Partial<AuthorizationOperationPorts> = {
        ...workingPorts().ports,
        auditAppender: async (c, payload) => {
          if (auditFailures-- > 0) throw new Error('audit down');
          return flaky(c, payload);
        },
      };
      const updateKey = key();
      const firstUpdate = await runRoleWrite(crowi, contextOf(auditPorts, updateKey), { action: 'update', roleId, values: { description: 'first' } });
      const updateOp = await latestOperation('role-write');
      // The update applied and its audit is owed: accepted-pending with the operation id, never a 500.
      expect(firstUpdate).toEqual({ kind: 'pending', operationId: updateOp._id.toHexString() });
      const updated = succeeded(
        await resendAfterExpiry(updateOp._id, () =>
          runRoleWrite(crowi, contextOf(auditPorts, updateKey), { action: 'update', roleId, values: { description: 'first' } }),
        ),
      );
      expect(updated.body.role).toMatchObject({ description: 'first' });
      expect(await auditRowsFor(updateOp._id)).toHaveLength(1);

      // Another request changes the Role afterwards: the first request's replay still reports its own result.
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'update', roleId, values: { description: 'second' } }));
      expect(succeeded(await runRoleWrite(crowi, contextOf(undefined, updateKey), { action: 'update', roleId, values: { description: 'first' } }))).toEqual(
        updated,
      );

      // An external-key command whose outcome was never recorded is never issued again: the operation waits for a person.
      const setKey = key();
      jest.spyOn(externalKeyWriteModel, 'applyRoleExternalKeyWrite').mockImplementationOnce(async (_c, input) => {
        await collectionOf('roleexternalkeywritestates').updateOne(
          { provider: input.pair.provider, externalId: input.pair.externalId, operationId: input.operationId },
          { $set: { phase: 'issuing' } },
        );
        throw new Error('crash after issuing');
      });
      const set = { action: 'external-key.set' as const, roleId, pair: { provider: 'okta', externalId: 'uncertain' } };
      await expect(runRoleWrite(crowi, contextOf(undefined, setKey), set)).rejects.toThrow('crash after issuing');
      jest.restoreAllMocks();
      const setOp = await latestOperation('role-write');
      const insert = jest.spyOn(crowi.model('RoleExternalKey').collection, 'insertOne');
      expect(await resendAfterExpiry(setOp._id, () => runRoleWrite(crowi, contextOf(undefined, setKey), set))).toEqual({ kind: 'internal-error' });
      expect(insert).not.toHaveBeenCalled();
      expect(await operationRow(setOp._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'external-key-write-uncertain' },
      });
      expect(await auditRowsFor(setOp._id)).toHaveLength(0);
      // A resend of the flagged operation does not resume it.
      expect(await resendAfterExpiry(setOp._id, () => runRoleWrite(crowi, contextOf(undefined, setKey), set))).toMatchObject({ kind: 'busy' });
    });

    it('D-2 の4 kind の descriptor union、port failure と未登録の区別、acceptance 前 terminal 不可、Role / pair 予約保持、登録後に既存 sweep で収束', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      // No invalidation port registered: each change applies and audits, and its operation stays pending, not recovery-required.
      const pendingIds = [
        pending(await runRoleWrite(crowi, contextOf({}), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'held' } })),
        pending(await runMembershipChange(crowi, contextOf({}), { action: 'add', roleId, userId: user._id })),
        pending(
          await runRootPolicyEdit(crowi, contextOf({}), {
            expectedRevision: (await rootHead()).headRevision,
            bindings: [binding('role', await everyoneId(), 'manage')],
          }),
        ),
      ];
      const { roleId: doomed } = await createRoleOp();
      pendingIds.push(pending(await runRoleDelete(crowi, contextOf({}), { roleId: doomed })));
      const invalidations = [];
      for (const id of pendingIds) {
        const row = await operationRow(id);
        expect(row).toMatchObject({ state: 'pending', progress: { audit: { appended: true } } });
        expect(row?.progress.invalidation?.accepted).not.toBe(true);
        expect(row?.progress.recovery).toBeUndefined();
        invalidations.push(row?.intent.invalidation.kind);
      }
      // One descriptor per kind: role for Role writes and deletes, actor for membership, policy for the root.
      expect(invalidations.sort()).toEqual(['actor', 'policy', 'role', 'role']);

      // The pending external-key write keeps its Role and pair reservations: later writes of either are refused as in progress.
      expect(failed(await runRoleWrite(crowi, contextOf(), { action: 'update', roleId, values: { description: 'x' } })).code).toBe(
        'authorization-operation-in-progress',
      );
      const { roleId: other } = await createRoleOp();
      expect(
        failed(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId: other, pair: { provider: 'okta', externalId: 'held' } })).code,
      ).toBe('authorization-operation-in-progress');

      // A registered port that fails is a different case: a recorded attempt, still pending, never terminal.
      const failing = workingPorts();
      failing.recording.failInvalidations(1);
      // The domain change applied: the request answers the accepted-pending outcome with its operation id, never 500.
      const failingOutcome = await runRoleWrite(crowi, contextOf(failing.ports), { action: 'create', values: { displayName: 'Failing Port Role' } });
      const failingRow = await latestOperation('role-write');
      expect(failingOutcome).toEqual({ kind: 'pending', operationId: failingRow._id.toHexString() });
      expect(failingRow).toMatchObject({ state: 'pending', progress: { invalidation: { accepted: false, attempts: 1, lastFailureCode: 'publish-failed' } } });

      // Once the port is registered, the existing sweep finishes every one of them, each with its one audit row.
      for (const id of [...pendingIds, failingRow._id]) await expireLease(operations(), id);
      const working = workingPorts();
      const sweep = await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, working.ports));
      expect(sweep.counts.completed).toBe(5);
      for (const id of [...pendingIds, failingRow._id]) {
        expect((await operationRow(id))?.state).toBe('succeeded');
        expect(await auditRowsFor(id)).toHaveLength(1);
      }
    });

    it('D-2 / F-0b の全 role-write action の audit 失敗後 resume で変更・監査が一組に収束', async () => {
      const appender = createAdminAuditAppender();
      let failNext = false;
      const ports: Partial<AuthorizationOperationPorts> = {
        ...workingPorts().ports,
        auditAppender: async (c, payload) => {
          if (failNext) {
            failNext = false;
            throw new Error('audit down');
          }
          return appender(c, payload);
        },
      };
      const runTwice = async (request: Parameters<typeof runRoleWrite>[2]) => {
        const k = key();
        failNext = true;
        const first = await runRoleWrite(crowi, contextOf(ports, k), request);
        const operation = await latestOperation('role-write');
        // The change applied and only its audit is owed: accepted-pending with the operation id.
        expect(first).toEqual({ kind: 'pending', operationId: operation._id.toHexString() });
        const done = succeeded(await resendAfterExpiry(operation._id, () => runRoleWrite(crowi, contextOf(ports, k), request)));
        expect(await auditRowsFor(operation._id)).toHaveLength(1);
        return { done, operation };
      };
      const created = await runTwice({ action: 'create', values: { displayName: 'Audited' } });
      const roleId = oid(created.operation.intent.roleWrite.roleId);
      expect(await roles().countDocuments({ normalizedName: 'audited' })).toBe(1);
      await runTwice({ action: 'update', roleId, values: { order: 3 } });
      expect((await roles().findOne({ _id: roleId }))?.order).toBe(3);
      await runTwice({ action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'audited' } });
      expect(await collectionOf('roleexternalkeys').countDocuments({ roleId })).toBe(1);
      await runTwice({ action: 'external-key.unset', roleId, pair: { provider: 'okta', externalId: 'audited' } });
      expect(await collectionOf('roleexternalkeys').countDocuments({ roleId })).toBe(0);
      expect(await audits().countDocuments({ 'target.roleId': roleId })).toBe(4);
    });
  });

  describe('D-2 監査と port', () => {
    it('D-2 の action 表を create / update / external-key.set / external-key.unset / delete / add / remove / root replace の8ケースで検証。各 descriptor の必須 field・kind・target・outcome と operationId の監査行への写像、Role action の roleId filter 検索、superseded も成功監査1件。各 action で descriptor 不在 / null / 必須 field 欠落 / action 不一致は begin 0回、拒否・失敗は成功監査0件、再開でも null skip から成功しない', async () => {
      const { roleId } = await createRoleOp('Audit Table');
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'update', roleId, values: { description: 'd' } }));
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'table' } }));
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.unset', roleId, pair: { provider: 'okta', externalId: 'table' } }));
      const user = await makeUser(crowi);
      succeeded(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id }));
      succeeded(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId, userId: user._id }));
      succeeded(await runRoleDelete(crowi, contextOf(), { roleId }));
      const root = await rootHead();
      succeeded(
        await runRootPolicyEdit(crowi, contextOf(), {
          expectedRevision: root.headRevision,
          bindings: [binding('role', await everyoneId(), 'manage'), binding('user', admin._id, 'manage')],
        }),
      );

      const rows = await audits().find({}).sort({ _id: 1 }).toArray();
      expect(rows.map((r) => r.kind)).toEqual([
        'role.create',
        'role.update',
        'external-key.set',
        'external-key.unset',
        'membership.add',
        'membership.remove',
        'role.delete',
        'root-policy.replace',
      ]);
      const roleTarget = { roleId };
      const expectedTargets = [
        roleTarget,
        roleTarget,
        { roleId, provider: 'okta' },
        { roleId, provider: 'okta' },
        { roleId, userId: user._id },
        { roleId, userId: user._id },
        roleTarget,
        { policyId: root._id },
      ];
      for (const [i, row] of rows.entries()) {
        expect(row).toMatchObject({ outcome: 'succeeded', actorId: admin._id });
        expect(row.at).toBeInstanceOf(Date);
        expect(Object.keys(row.target).sort()).toEqual(Object.keys(expectedTargets[i]).sort());
        expect(row.target).toMatchObject(expectedTargets[i]);
        const operation = await operationRow(oid(row.operationId));
        expect(operation?.state).toBe('succeeded');
        expect(operation?.intent.audit.kind).toBe(row.kind);
      }
      // The Role filter finds every Role action of this Role and nothing else.
      const byRole = await readAuthorizationAuditEvents(crowi, { roleId });
      expect(byRole.items.map((e) => e.kind).sort()).toEqual(
        ['role.create', 'role.update', 'external-key.set', 'external-key.unset', 'membership.add', 'membership.remove', 'role.delete'].sort(),
      );

      // Each stored intent with a broken descriptor is refused before begin.
      const intents = await operations().find({ state: 'succeeded' }).toArray();
      for (const operation of intents) {
        const action =
          operation.intent.roleWrite?.action ?? operation.intent.membership?.action ?? (operation.kind === 'role-delete' ? 'delete' : 'root-replace');
        const breakages: ((audit: Record<string, unknown>) => unknown)[] = [
          () => undefined,
          () => null,
          (audit) => ({ ...audit, actorId: undefined }),
          (audit) => ({ ...audit, kind: audit.kind === 'role.create' ? 'role.update' : 'role.create' }),
          (audit) => ({ ...audit, target: { ...(audit.target as object), roleId: hexOf(newId()) } }),
        ];
        for (const breakage of breakages) {
          const before = await operations().countDocuments({});
          const intent = { ...operation.intent, audit: breakage(operation.intent.audit) };
          if (intent.audit === undefined) delete intent.audit;
          const outcome = await startAdminOperation(crowi, contextOf(), {
            kind: operation.kind,
            action,
            command: `broken.${action}`,
            request: { n: key() },
            intent,
          });
          expect(outcome).toEqual({ kind: 'internal-error' });
          expect(await operations().countDocuments({})).toBe(before);
        }
      }

      // A refused change leaves no success audit.
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'create', values: { displayName: 'Taken' } }));
      failed(await runRoleWrite(crowi, contextOf(), { action: 'create', values: { displayName: 'Taken' } }));
      const refusedOp = await latestOperation('role-write');
      expect(refusedOp.state).toBe('failed');
      expect(await auditRowsFor(refusedOp._id)).toHaveLength(0);

      // A resumed operation whose stored descriptor became null does not succeed through the null-means-skip path.
      const nullKey = key();
      const nulled = pending(await runRoleWrite(crowi, contextOf({}, nullKey), { action: 'create', values: { displayName: 'Nulled' } }));
      await audits().deleteMany({ operationId: hexOf(nulled) });
      await operations().updateOne({ _id: nulled }, { $set: { 'intent.audit': null, 'progress.audit': { appended: false } } });
      const resumed = await resendAfterExpiry(nulled, () =>
        runRoleWrite(crowi, contextOf(undefined, nullKey), { action: 'create', values: { displayName: 'Nulled' } }),
      );
      expect(resumed).toMatchObject({ kind: 'failed', code: 'audit-descriptor-missing' });
      expect(await operationRow(nulled)).toMatchObject({ state: 'failed', result: { failure: { kind: 'invalid-intent' } } });
      expect(await auditRowsFor(nulled)).toHaveLength(0);

      // A superseded membership change is still one success audit.
      const { roleId: r2 } = await createRoleOp();
      const superseded = pending(await runMembershipChange(crowi, contextOf({}), { action: 'add', roleId: r2, userId: user._id }));
      await actorModel.compareAndSetClaims(crowi, {
        userId: user._id,
        expectedGeneration: (await readUserAuthorizationState(crowi, user._id)).generation,
        next: [{ pageId: newId() }],
      });
      await expireLease(operations(), superseded);
      await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, workingPorts().ports));
      expect(await operationRow(superseded)).toMatchObject({ state: 'succeeded', result: { kind: 'applied-then-superseded' } });
      expect(await auditRowsFor(superseded)).toHaveLength(1);
    });
  });

  describe('F-0b 予約', () => {
    it('F-0b の Role / pair 予約 busy を failed として保存、blocker 完了・lease 期限後の sweep でも delete / update / set / unset が実行されず、同一 key 再送も失敗 replay', async () => {
      const { roleId } = await createRoleOp('Blocked');
      // The blocker: an applied update waiting for its invalidation, holding the Role.
      const blocker = pending(await runRoleWrite(crowi, contextOf({}), { action: 'update', roleId, values: { description: 'blocker' } }));
      const requests: [string, () => Promise<AdminOperationOutcome>][] = [];
      const keys = { delete: key(), update: key(), set: key(), unset: key() };
      const attempts = {
        delete: () => runRoleDelete(crowi, contextOf(undefined, keys.delete), { roleId }),
        update: () => runRoleWrite(crowi, contextOf(undefined, keys.update), { action: 'update', roleId, values: { description: 'loser' } }),
        set: () =>
          runRoleWrite(crowi, contextOf(undefined, keys.set), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'blocked' } }),
        unset: () =>
          runRoleWrite(crowi, contextOf(undefined, keys.unset), { action: 'external-key.unset', roleId, pair: { provider: 'okta', externalId: 'blocked' } }),
      };
      for (const [name, attempt] of Object.entries(attempts)) requests.push([name, attempt]);
      for (const [, attempt] of requests) expect(failed(await attempt())).toMatchObject({ code: 'authorization-operation-in-progress', replay: false });
      const losers = await operations().find({ state: 'failed' }).toArray();
      expect(losers).toHaveLength(4);
      for (const loser of losers)
        expect(loser.result.failure).toMatchObject({ kind: expect.stringMatching(/before-start|conflict/), code: 'authorization-operation-in-progress' });

      // A pair held by another Role's pending set refuses a set of the same pair, and gives back the Role it had taken.
      const { roleId: holder } = await createRoleOp();
      pending(await runRoleWrite(crowi, contextOf({}), { action: 'external-key.set', roleId: holder, pair: { provider: 'okta', externalId: 'contested' } }));
      const { roleId: contender } = await createRoleOp();
      expect(
        failed(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId: contender, pair: { provider: 'okta', externalId: 'contested' } }))
          .code,
      ).toBe('authorization-operation-in-progress');
      // The contender gave back the Role reservation it had taken before the pair refused it.
      expect((await roles().findOne({ _id: contender }))?.adminWrite).toBeNull();

      // The blocker finishes; the sweep after every lease lapsed does not run any of the refused requests.
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, workingPorts().ports));
      expect((await operationRow(blocker))?.state).toBe('succeeded');
      const role = await roles().findOne({ _id: roleId });
      expect(role).toMatchObject({ status: 'active', description: 'blocker' });
      expect(await collectionOf('roleexternalkeys').countDocuments({ roleId })).toBe(0);
      // And the same keys replay the stored refusal.
      for (const attempt of Object.values(attempts))
        expect(failed(await attempt())).toMatchObject({ code: 'authorization-operation-in-progress', replay: true });
    });
  });

  describe('D-4 削除', () => {
    it('D-4 の tombstone後 crash、cleanup replay、late reference、未完了 key 操作との排他。preflight が予約より先、scope-mismatch / null head / grant・manifest 破損で failed・新規予約なし、crash 後の自分の reserved は解放、後続 rename / delete を妨げず同一 key は E-1 replay', async () => {
      // Crash after the tombstone, before the key cleanup: the same key cleans up and finishes.
      const { roleId } = await createRoleOp('Tombstoned');
      succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId, pair: { provider: 'okta', externalId: 'tomb' } }));
      const deleteKey = key();
      jest.spyOn(externalKeyModel, 'cleanupRoleExternalKeys').mockRejectedValueOnce(new Error('crash after tombstone'));
      await expect(runRoleDelete(crowi, contextOf(undefined, deleteKey), { roleId })).rejects.toThrow('crash after tombstone');
      jest.restoreAllMocks();
      const deleteOp = await latestOperation('role-delete');
      expect(await roles().findOne({ _id: roleId })).toMatchObject({ status: 'inactive', deactivatedByOperationId: deleteOp._id });
      const done = succeeded(await resendAfterExpiry(deleteOp._id, () => runRoleDelete(crowi, contextOf(undefined, deleteKey), { roleId })));
      expect(done.body).toEqual({ operationId: hexOf(deleteOp._id), outcome: 'applied', roleId: hexOf(roleId), status: 'inactive' });
      expect(await collectionOf('roleexternalkeys').countDocuments({ roleId })).toBe(0);
      // The private evidence of the earlier key write survives the cleanup.
      expect(await collectionOf('roleexternalkeywritestates').countDocuments({ roleId })).toBe(1);

      // A pending key operation excludes the delete.
      const { roleId: keyed } = await createRoleOp();
      pending(await runRoleWrite(crowi, contextOf({}), { action: 'external-key.set', roleId: keyed, pair: { provider: 'okta', externalId: 'pending' } }));
      expect(failed(await runRoleDelete(crowi, contextOf(), { roleId: keyed })).code).toBe('authorization-operation-in-progress');

      // The preflight runs before the reservation.
      const { roleId: ordered } = await createRoleOp();
      const calls: string[] = [];
      const realPreflight = roleModel.preflightRoleDeactivation;
      const realReserve = roleModel.reserveRoleAdminWrite;
      jest.spyOn(roleModel, 'preflightRoleDeactivation').mockImplementation(async (c, id) => {
        calls.push('preflight');
        return realPreflight(c, id);
      });
      jest.spyOn(roleModel, 'reserveRoleAdminWrite').mockImplementation(async (c, input) => {
        calls.push('reserve');
        return realReserve(c, input);
      });
      succeeded(await runRoleDelete(crowi, contextOf(), { roleId: ordered }));
      jest.restoreAllMocks();
      expect(calls).toEqual(['preflight', 'reserve']);

      // A policy the preflight cannot trust fails the delete, and no new reservation is taken.
      for (const corruption of ['null-head', 'grant', 'scope-mismatch'] as const) {
        const { roleId: r } = await createRoleOp();
        const head = await publishPolicy(crowi, [binding('role', r, 'read'), binding('user', admin._id, 'manage')]);
        if (corruption === 'null-head') await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { headRevision: null } });
        if (corruption === 'grant') await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: head._id });
        if (corruption === 'scope-mismatch') await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { scopeKey: 'root-ish' } });
        const before = (await roles().findOne({ _id: r }))?.adminWrite;
        const outcome = failed(await runRoleDelete(crowi, contextOf(), { roleId: r }));
        expect(outcome.code).toBe(corruption === 'scope-mismatch' ? 'policy-scope-mismatch' : 'policy-unusable');
        expect(outcome.details).toMatchObject({ roleId: hexOf(r) });
        expect((await roles().findOne({ _id: r }))?.adminWrite).toEqual(before);
        await collectionOf('pageaccesspolicies').deleteOne({ _id: head._id });
      }

      // A crash after the reservation, and a member joins meanwhile: the resume releases its own reservation and fails.
      const { roleId: crashed } = await createRoleOp();
      const crashKey = key();
      jest.spyOn(roleModel, 'deactivateRole').mockRejectedValueOnce(new Error('crash after reserve'));
      await expect(runRoleDelete(crowi, contextOf(undefined, crashKey), { roleId: crashed })).rejects.toThrow('crash after reserve');
      jest.restoreAllMocks();
      const crashedOp = await latestOperation('role-delete');
      expect((await roles().findOne({ _id: crashed }))?.adminWrite).toMatchObject({ operationId: crashedOp._id, phase: 'reserved' });
      await addMember(crashed, (await makeUser(crowi))._id);
      expect(failed(await resendAfterExpiry(crashedOp._id, () => runRoleDelete(crowi, contextOf(undefined, crashKey), { roleId: crashed })))).toMatchObject({
        code: 'role-in-use',
        details: { members: true },
      });
      expect((await roles().findOne({ _id: crashed }))?.adminWrite?.operationId).not.toEqual(crashedOp._id);
      // Later renames and deletes are not blocked, and the same key replays the stored refusal.
      succeeded(
        await runRoleWrite(crowi, contextOf(), {
          action: 'update',
          roleId: crashed,
          expectedNormalizedName: (await roles().findOne({ _id: crashed }))?.normalizedName,
          values: { displayName: 'Renamed After Crash' },
        }),
      );
      expect(failed(await runRoleDelete(crowi, contextOf(undefined, crashKey), { roleId: crashed }))).toMatchObject({ code: 'role-in-use', replay: true });
      expect(failed(await runRoleDelete(crowi, contextOf(undefined, crashKey), { roleId: crashed })).details).toBeUndefined();

      // A late reference: a member that joins between the preflight and the tombstone stays as an inactive id.
      const { roleId: late } = await createRoleOp();
      const lateUser = await makeUser(crowi);
      const realPreflight2 = roleModel.preflightRoleDeactivation;
      jest.spyOn(roleModel, 'preflightRoleDeactivation').mockImplementationOnce(async (c, id) => {
        const result = await realPreflight2(c, id);
        await actorModel.compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: lateUser._id, expectedGeneration: 0, next: [late] });
        return result;
      });
      succeeded(await runRoleDelete(crowi, contextOf(), { roleId: late }));
      expect((await readUserAuthorizationState(crowi, lateUser._id)).roleIds.map(hexOf)).toEqual([hexOf(late)]);
      expect((await roleModel.readActiveRoles(crowi, { ids: [late] })).items).toEqual([]);
    });
  });

  describe('F-3 root policy', () => {
    it('F-3 の incomplete snapshot resume、確認理由優先順、壊れた predecessor の公開前 settle 禁止、applied-superseded / stale-prepared', async () => {
      const everyone = await everyoneId();
      const withAdmin = [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')];

      // A snapshot left writing by a crash is completed by the resume and then published.
      const writingKey = key();
      jest.spyOn(manifestModel, 'completeSnapshotManifest').mockRejectedValueOnce(new Error('crash while writing'));
      const edit = async (k: string, bindings = withAdmin, extra: Partial<Parameters<typeof runRootPolicyEdit>[2]> = {}) =>
        runRootPolicyEdit(crowi, contextOf(undefined, k), { expectedRevision: (await rootHead()).headRevision, bindings, ...extra });
      const expected = (await rootHead()).headRevision;
      await expect(runRootPolicyEdit(crowi, contextOf(undefined, writingKey), { expectedRevision: expected, bindings: withAdmin })).rejects.toThrow(
        'crash while writing',
      );
      jest.restoreAllMocks();
      const writingOp = await latestOperation('policy-edit');
      expect(await collectionOf('pageaccesssnapshotmanifests').findOne({ policyRevision: writingOp.intent.policy.policyRevision })).toMatchObject({
        state: 'writing',
      });
      const published = succeeded(
        await resendAfterExpiry(writingOp._id, () =>
          runRootPolicyEdit(crowi, contextOf(undefined, writingKey), { expectedRevision: expected, bindings: withAdmin }),
        ),
      );
      expect(published.body).toMatchObject({ outcome: 'applied', policyRevision: writingOp.intent.policy.policyRevision });
      expect((await rootHead()).headRevision).toBe(writingOp.intent.policy.policyRevision);

      // Reason priority: nobody left to manage outranks lowering everyone, and a confirmation for the lower one does not cover it.
      await collectionOf('users').updateMany({ _id: { $ne: admin._id } }, { $set: { status: 3 } });
      const { roleId: empty } = await createRoleOp();
      const noManager = [binding('role', everyone, 'read'), binding('role', empty, 'manage')];
      const asked = failed(await edit(key(), noManager));
      expect(asked).toMatchObject({ code: 'destructive-confirmation-required', details: { reason: 'no-actionable-manager' } });
      expect(
        failed(
          await edit(key(), noManager, { confirmDestructive: true, confirmationDigest: asked.details?.digest, confirmationReason: 'root-everyone-lowered' }),
        ).details?.reason,
      ).toBe('no-actionable-manager');
      await collectionOf('users').updateMany({}, { $set: { status: 2 } });

      // An unreadable predecessor is a reason to confirm, not a state to settle early: confirmed, it publishes.
      await collectionOf('pageaccessgrants').deleteMany({ policyId: (await rootHead())._id, policyRevision: (await rootHead()).headRevision });
      const unreadable = failed(await edit(key()));
      expect(unreadable.details?.reason).toBe('predecessor-unreadable');
      expect(
        succeeded(
          await edit(key(), withAdmin, {
            confirmDestructive: true,
            confirmationDigest: unreadable.details?.digest,
            confirmationReason: 'predecessor-unreadable',
          }),
        ).body.outcome,
      ).toBe('applied');

      // Applied, then superseded before its obligations finish: its own revision, reported as applied-then-superseded.
      const first = pending(await runRootPolicyEdit(crowi, contextOf({}), { expectedRevision: (await rootHead()).headRevision, bindings: withAdmin }));
      const firstRevision = (await operationRow(first))?.intent.policy.policyRevision;
      succeeded(await edit(key(), [binding('role', everyone, 'manage')]));
      await expireLease(operations(), first);
      await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, workingPorts().ports));
      expect(await operationRow(first)).toMatchObject({
        state: 'succeeded',
        result: { kind: 'applied-then-superseded', policyRevision: firstRevision },
      });

      // A snapshot prepared over a head that moved before its publication is a stale failure.
      const realStep = opsModule.runPolicyHeadStep;
      jest.spyOn(opsModule, 'runPolicyHeadStep').mockImplementationOnce(async (handle, step) => {
        succeeded(await edit(key(), withAdmin));
        return realStep(handle, step);
      });
      expect(failed(await edit(key(), [binding('role', everyone, 'manage')])).code).toBe('policy-revision-stale');
    });

    it('F-0 / D-2c の root replace は同一 key 再送で保存結果を返し、成功後に参照 User の停止・参照 Role の無効化があっても binding を再検証しない。別 body は idempotency-conflict', async () => {
      const everyone = await everyoneId();
      const bound = await makeUser(crowi);
      const { roleId } = await createRoleOp();
      const request = {
        expectedRevision: (await rootHead()).headRevision,
        bindings: [binding('role', everyone, 'manage'), binding('user', bound._id, 'manage'), binding('role', roleId, 'read')],
      };
      const editKey = key();
      const first = succeeded(await runRootPolicyEdit(crowi, contextOf(undefined, editKey), request));
      const operationId = first.body.operationId as string;

      // What the bindings named is no longer valid: a new request with them would be a 400 now.
      await collectionOf('users').updateOne({ _id: bound._id }, { $set: { status: 3 } });
      await roles().updateOne({ _id: roleId }, { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(roleId)}` } });
      expect(await runRootPolicyEdit(crowi, contextOf(), { ...request, expectedRevision: (await rootHead()).headRevision })).toMatchObject({
        kind: 'invalid-bindings',
      });

      const validate = jest.spyOn(bindingsModule, 'validatePageAccessBindings');
      const operationsBefore = await operations().countDocuments({});
      // The same bindings in another order are the same request.
      const replayed = await runRootPolicyEdit(crowi, contextOf(undefined, editKey), { ...request, bindings: [...request.bindings].reverse() });
      expect(succeeded(replayed)).toEqual(first);
      expect(validate).not.toHaveBeenCalled();
      expect(await operations().countDocuments({})).toBe(operationsBefore);
      expect(await auditRowsFor(operationId)).toHaveLength(1);

      // A different request under the same key is refused, not replayed.
      expect(await runRootPolicyEdit(crowi, contextOf(undefined, editKey), { ...request, bindings: [binding('role', everyone, 'manage')] })).toEqual({
        kind: 'idempotency-conflict',
      });
      expect(await operations().countDocuments({})).toBe(operationsBefore);

      // A malformed confirmation digest is a malformed request: refused before anything begins.
      expect(
        await runRootPolicyEdit(crowi, contextOf(), {
          ...request,
          confirmDestructive: true,
          confirmationDigest: 'x',
          confirmationReason: 'root-everyone-lowered',
        }),
      ).toEqual({ kind: 'invalid-request' });
      expect(await operations().countDocuments({})).toBe(operationsBefore);
    });

    it('C-4 R-2 の順序で manager-less root が残っても admin PUT で修復できる', async () => {
      const { roleId } = await createRoleOp();
      const member = await makeUser(crowi);
      await addMember(roleId, member._id);
      await collectionOf('users').updateMany({ _id: { $nin: [member._id] } }, { $set: { status: 3 } });
      // The root edit validates while the member still manages through the Role; before its publication the member leaves the Role,
      // judged against the old root that does not mention the Role.
      const onlyRole = [binding('role', await everyoneId(), 'read'), binding('role', roleId, 'manage')];
      const asked = failed(await runRootPolicyEdit(crowi, contextOf(), { expectedRevision: (await rootHead()).headRevision, bindings: onlyRole }));
      expect(asked.details?.reason).toBe('root-everyone-lowered');
      const realStep = opsModule.runPolicyHeadStep;
      jest.spyOn(opsModule, 'runPolicyHeadStep').mockImplementationOnce(async (handle, step) => {
        succeeded(await runMembershipChange(crowi, contextOf(), { action: 'remove', roleId, userId: member._id }));
        return realStep(handle, step);
      });
      succeeded(
        await runRootPolicyEdit(crowi, contextOf(), {
          expectedRevision: (await rootHead()).headRevision,
          bindings: onlyRole,
          confirmDestructive: true,
          confirmationDigest: asked.details?.digest,
          confirmationReason: 'root-everyone-lowered',
        }),
      );
      jest.restoreAllMocks();
      await collectionOf('users').updateMany({}, { $set: { status: 2 } });
      expect(await computeActionableManagers(crowi, await readCurrentPolicyGrants(crowi, await rootHead()))).toEqual([]);

      // The admin route does not depend on page manage: a new root edit repairs it.
      succeeded(
        await runRootPolicyEdit(crowi, contextOf(), {
          expectedRevision: (await rootHead()).headRevision,
          bindings: [binding('role', await everyoneId(), 'manage')],
        }),
      );
      expect(await computeActionableManagers(crowi, await readCurrentPolicyGrants(crowi, await rootHead()))).not.toEqual([]);
    });

    it('C-4 R-5 の active 検証 → Role delete → policy publish の順を固定し、残存 grant から権限が増えず admin の policy 編集で除去できることを検証', async () => {
      const { roleId } = await createRoleOp();
      const everyone = await everyoneId();
      // The edit validates the Role as active; the Role is deleted (no reference in the old head); then the edit publishes.
      const realStep = opsModule.runPolicyHeadStep;
      jest.spyOn(opsModule, 'runPolicyHeadStep').mockImplementationOnce(async (handle, step) => {
        succeeded(await runRoleDelete(crowi, contextOf(), { roleId }));
        return realStep(handle, step);
      });
      succeeded(
        await runRootPolicyEdit(crowi, contextOf(), {
          expectedRevision: (await rootHead()).headRevision,
          bindings: [binding('role', everyone, 'manage'), binding('role', roleId, 'manage'), binding('user', admin._id, 'manage')],
        }),
      );
      jest.restoreAllMocks();
      const grants = await readCurrentPolicyGrants(crowi, await rootHead());
      expect(grants.some((g) => g.principalType === 'role' && g.principalId === hexOf(roleId))).toBe(true);
      // The inactive Role's manage grant adds no manager, even for an actor whose snapshot still names the id.
      await states().insertOne({ userId: (await makeUser(crowi))._id, generation: 1, roleIds: [roleId], claims: [], roleIdsReceipt: null });
      const managers = await computeActionableManagers(crowi, grants);
      expect(managers).toContain(`user:${hexOf(admin._id)}`);
      expect(managers).not.toContain(`role:${hexOf(roleId)}`);

      // The admin removes the stale binding with an ordinary root edit.
      succeeded(
        await runRootPolicyEdit(crowi, contextOf(), {
          expectedRevision: (await rootHead()).headRevision,
          bindings: [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')],
        }),
      );
      expect((await readCurrentPolicyGrants(crowi, await rootHead())).some((g) => g.principalId === hexOf(roleId))).toBe(false);
    });
  });

  describe('unspent permitでexpected+2/behindをpreflight拒否、spent/CAS ACK不明は判別不能を保持', () => {
    it('ends a fresh membership whose actor moved as never started, and keeps one whose compare-and-set may have landed pending and flagged', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      await states().insertOne({ userId: user._id, generation: 5, roleIds: [], claims: [], roleIdsReceipt: null });
      const real = actorModel.readUserAuthorizationState;
      for (const seen of [3, 9]) {
        // The request read the actor at `seen`; the preflight finds it at 5 (two ahead, or behind).
        jest.spyOn(actorModel, 'readUserAuthorizationState').mockImplementationOnce(async (c, id) => ({ ...(await real(c, id)), generation: seen }));
        const refused = failed(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id }));
        expect(refused).toMatchObject({ code: 'actor-generation-stale', replay: false });
        const row = await latestOperation('membership-change');
        expect(row).toMatchObject({ state: 'failed', result: { failure: { kind: 'before-start' } } });
        expect(readOperationProgressOf(row).recovery).toBeUndefined();
      }

      // The permit is spent and the compare-and-set answer says two generations moved without this operation's receipt:
      // whether it applied cannot be told, so it stays pending and flagged — never a failure.
      jest.spyOn(actorModel, 'compareAndSetRoleIds').mockResolvedValueOnce({ kind: 'stale', generation: 7 } as never);
      const outcome = await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id });
      expect(outcome.kind).not.toBe('failed');
      const flagged = await latestOperation('membership-change');
      expect(flagged).toMatchObject({ state: 'pending', progress: { recovery: 'required', recoveryCode: 'actor-generation-advanced' } });
    });
  });

  describe('claim後flag無し/expired Xへの元Idempotency-Key再送はbusy、executeHeldを実行しない', () => {
    it('answers the original key busy once a repair holds the operation, even with its flag cleared and its lease expired', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      const idempotencyKey = key();
      const pendingOutcome = await runMembershipChange(crowi, contextOf({}, idempotencyKey), { action: 'add', roleId, userId: user._id });
      const operationId = pending(pendingOutcome);
      // A maintenance repair claimed it (clearing any flag) and stopped; its lease has lapsed since.
      await operations().updateOne({ _id: operationId }, { $set: { 'progress.repairOperationId': newId(), 'progress.repairMode': 'maintenance' } });
      await expireLease(operations(), operationId);
      const before = await operationRow(operationId);
      const cas = jest.spyOn(actorModel, 'compareAndSetRoleIds');
      const resend = await runMembershipChange(crowi, contextOf(workingPorts().ports, idempotencyKey), { action: 'add', roleId, userId: user._id });
      expect(resend).toMatchObject({ kind: 'busy', operationId: hexOf(operationId) });
      expect(cas).not.toHaveBeenCalled();
      expect(await operationRow(operationId)).toEqual(before);
    });
  });
});

describe('Roles owned by a role-syncing provider', () => {
  const syncAdd = (roleId: Types.ObjectId, userId: Types.ObjectId, externalSyncProvider = 'fake') => ({
    action: 'add' as const,
    roleId,
    userId,
    externalSyncProvider,
  });

  it('lets only a change marked with the owning provider through, and stores the mark as the audit detail', async () => {
    const { roleId } = await createRoleOp();
    const user = await makeUser(crowi);
    await insertRoleMapping(roleId, 'fake');
    useAuthDrivers(crowi, { syncing: ['fake', 'other'] });

    const refused = failed(await runMembershipChange(crowi, contextOf(), { action: 'add', roleId, userId: user._id }));
    expect(refused).toMatchObject({ code: 'role-owned', details: { provider: 'fake' } });
    expect(failed(await runMembershipChange(crowi, contextOf(), syncAdd(roleId, user._id, 'other'))).code).toBe('role-ownership-changed');
    expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);

    const added = succeeded(await runMembershipChange(crowi, contextOf(), syncAdd(roleId, user._id)));
    const operationId = oid(added.body.operationId as string);
    expect((await operationRow(operationId))?.intent.audit.detail).toBe('external-sync-fake');
    expect(await auditRowsFor(operationId)).toMatchObject([{ kind: 'membership.add', detail: 'external-sync-fake' }]);

    const removal = { action: 'remove' as const, roleId, userId: user._id };
    expect(failed(await runMembershipChange(crowi, contextOf(), removal)).code).toBe('role-owned');
    succeeded(await runMembershipChange(crowi, contextOf(), { ...removal, externalSyncProvider: 'fake' }));
    expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);
  });

  it('refuses a marked change once nobody owns the Role, and any change while two providers claim it', async () => {
    const { roleId } = await createRoleOp();
    const user = await makeUser(crowi);
    useAuthDrivers(crowi, { syncing: ['fake', 'other'] });
    expect(failed(await runMembershipChange(crowi, contextOf(), syncAdd(roleId, user._id))).code).toBe('role-ownership-changed');

    await insertRoleMapping(roleId, 'fake');
    await insertRoleMapping(roleId, 'other');
    for (const request of [syncAdd(roleId, user._id), { action: 'add' as const, roleId, userId: user._id }]) {
      expect(failed(await runMembershipChange(crowi, contextOf(), request))).toMatchObject({
        code: 'role-ownership-conflict',
        details: { providers: ['fake', 'other'] },
      });
    }
    expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);
  });

  it('judges a resumed change by the mark stored in its intent', async () => {
    useAuthDrivers(crowi, { syncing: ['fake', 'other'] });
    for (const [takenOver, expected] of [
      [false, 'succeeded'],
      [true, 'failed'],
    ] as const) {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      await insertRoleMapping(roleId, 'fake', `resume-${takenOver}`);
      const requestKey = key();
      const crash = jest.spyOn(actorModel, 'compareAndSetRoleIds').mockRejectedValueOnce(new Error('crash before the write'));
      await expect(runMembershipChange(crowi, contextOf(undefined, requestKey), syncAdd(roleId, user._id))).rejects.toThrow('crash before the write');
      crash.mockRestore();
      const op = await latestOperation('membership-change');
      if (takenOver) {
        await collectionOf('roleexternalkeys').deleteMany({ roleId });
        await insertRoleMapping(roleId, 'other', 'taken-over');
      }

      const resumed = await resendAfterExpiry(op._id, () => runMembershipChange(crowi, contextOf(undefined, requestKey), syncAdd(roleId, user._id)));
      expect(resumed.kind).toBe(expected);
      if (takenOver) expect(failed(resumed).code).toBe('role-ownership-changed');
      expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toHaveLength(takenOver ? 0 : 1);
    }
  });

  it('refuses a mark that is not a role-syncing provider name before anything begins', async () => {
    const before = await operations().countDocuments({});
    expect(await runMembershipChange(crowi, contextOf(), syncAdd(newId(), newId(), 'Not A Name'))).toEqual({ kind: 'invalid-request' });
    expect(await operations().countDocuments({})).toBe(before);
  });

  it('reports the member count, and managesPolicy when a policy gives the Role manage or cannot be read', async () => {
    const { roleId } = await createRoleOp();
    const member = await makeUser(crowi);
    expect(await readRoleMappingConfirmationFacts(crowi, roleId)).toEqual({ memberCount: 0, managesPolicy: false });
    await addMember(roleId, member._id);
    await publishPolicy(crowi, [binding('role', roleId, 'read'), binding('user', member._id, 'manage')]);
    expect(await readRoleMappingConfirmationFacts(crowi, roleId)).toEqual({ memberCount: 1, managesPolicy: false });

    const managed = (await createRoleOp()).roleId;
    await publishPolicy(crowi, [binding('role', managed, 'manage')]);
    expect(await readRoleMappingConfirmationFacts(crowi, managed)).toEqual({ memberCount: 0, managesPolicy: true });

    // The read-only policy's rows are gone: it can no longer be verified, so it is not assumed harmless.
    await collectionOf('pageaccessgrants').deleteMany({});
    expect(await readRoleMappingConfirmationFacts(crowi, roleId)).toEqual({ memberCount: 1, managesPolicy: true });
  });
});

describe('external key labels', () => {
  const pairOf = (externalId: string) => ({ provider: 'okta', externalId });
  const labelOf = async (externalId: string) => (await externalKeyModel.findRoleExternalKey(crowi, pairOf(externalId)))?.label;
  const externalKeyOf = (response: { body: Record<string, unknown> }) => response.body.externalKey as Record<string, unknown>;

  it('changes only the label, clears it with null, refuses a write that changes nothing and audits one row', async () => {
    const { roleId } = await createRoleOp();
    const other = (await createRoleOp()).roleId;
    const pair = pairOf('labelled');
    succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId, pair, label: 'Alpha' }));
    expect(await labelOf('labelled')).toBe('Alpha');
    const row = await collectionOf('roleexternalkeys').findOne({ externalId: 'labelled' });

    const requestKey = key();
    const relabel = { action: 'external-key.label' as const, roleId, pair, label: 'Beta' };
    const written = succeeded(await runRoleWrite(crowi, contextOf(undefined, requestKey), relabel));
    expect(externalKeyOf(written)).toEqual({ ...pair, roleId: hexOf(roleId), present: true, label: 'Beta' });
    expect(await collectionOf('roleexternalkeys').findOne({ externalId: 'labelled' })).toEqual({ ...row, label: 'Beta' });
    expect(await auditRowsFor(written.body.operationId as string)).toMatchObject([{ kind: 'external-key.set', detail: 'label' }]);

    // The label is part of the request: the same key with another one, or with null, is a different request.
    for (const label of ['Gamma', null]) {
      expect(await runRoleWrite(crowi, contextOf(undefined, requestKey), { ...relabel, label })).toEqual({ kind: 'idempotency-conflict' });
    }
    expect(failed(await runRoleWrite(crowi, contextOf(), relabel)).code).toBe('external-key-stale');

    const cleared = succeeded(await runRoleWrite(crowi, contextOf(), { ...relabel, label: null }));
    expect(externalKeyOf(cleared)).toMatchObject({ present: true, label: null });
    expect(await collectionOf('roleexternalkeys').findOne({ externalId: 'labelled' })).not.toHaveProperty('label');
    expect(failed(await runRoleWrite(crowi, contextOf(), { ...relabel, label: null })).code).toBe('external-key-stale');

    expect(failed(await runRoleWrite(crowi, contextOf(), { ...relabel, pair: pairOf('unmapped') })).code).toBe('external-key-stale');
    expect(failed(await runRoleWrite(crowi, contextOf(), { ...relabel, roleId: other })).code).toBe('external-key-taken');
  });

  it('answers the same label on the first response, a resend, a resume and a re-entry of the applied record, writing once', async () => {
    const { roleId } = await createRoleOp();
    const realApplyRoleWrite = roleModel.applyRoleWrite;
    const cases = [
      { request: { action: 'external-key.set' as const, roleId, pair: pairOf('with-label'), label: 'Alpha' }, label: 'Alpha' },
      { request: { action: 'external-key.set' as const, roleId, pair: pairOf('without-label') }, label: null },
      { request: { action: 'external-key.label' as const, roleId, pair: pairOf('with-label'), label: 'Beta' }, label: 'Beta' },
      { request: { action: 'external-key.label' as const, roleId, pair: pairOf('with-label'), label: null }, label: null },
    ];
    for (const { request, label } of cases) {
      const requestKey = key();
      jest.spyOn(roleModel, 'applyRoleWrite').mockImplementation(async (c, input) => {
        if ('receipt' in input.intent) throw new Error('crash before transfer');
        return realApplyRoleWrite(c, input);
      });
      await expect(runRoleWrite(crowi, contextOf(undefined, requestKey), request)).rejects.toThrow('crash before transfer');
      jest.restoreAllMocks();
      const op = await latestOperation('role-write');
      const reentry = await externalKeyWriteModel.applyRoleExternalKeyWrite(crowi, {
        operationId: op._id,
        roleId,
        pair: request.pair,
        action: request.action,
      });
      expect(reentry).toMatchObject({ kind: 'applied', result: { label } });

      const Key = crowi.model('RoleExternalKey');
      const writes = [jest.spyOn(Key.collection, 'insertOne'), jest.spyOn(Key, 'updateOne')];
      const resumed = succeeded(await resendAfterExpiry(op._id, () => runRoleWrite(crowi, contextOf(undefined, requestKey), request)));
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      jest.restoreAllMocks();
      expect(externalKeyOf(resumed).label).toBe(label);
      expect(succeeded(await runRoleWrite(crowi, contextOf(undefined, requestKey), request))).toEqual(resumed);
      expect(await auditRowsFor(op._id)).toHaveLength(1);

      // A first response that was never interrupted carries the same label as the resumed one.
      const twin = { ...request, pair: pairOf(`${request.pair.externalId}-twin-${String(label)}`) };
      if (twin.action === 'external-key.label') {
        succeeded(await runRoleWrite(crowi, contextOf(), { action: 'external-key.set', roleId, pair: twin.pair, label: 'before' }));
      }
      const firstKey = key();
      const first = succeeded(await runRoleWrite(crowi, contextOf(undefined, firstKey), twin));
      expect(externalKeyOf(first).label).toBe(label);
      expect(succeeded(await runRoleWrite(crowi, contextOf(undefined, firstKey), twin))).toEqual(first);
    }
  });
});

describe('plan operations: fixed domain expectations', () => {
  const planContext = () => ({ planId: hexOf(newId()), digest: 'a'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null });
  const auditOf = (kind: string, target: Record<string, string>) => ({
    at: new Date().toISOString(),
    actorId: hexOf(admin._id),
    kind,
    target,
    outcome: 'succeeded',
  });
  const stateRevisionOf = async (roleId: Types.ObjectId) =>
    ((await roles().findOne({ _id: roleId })) as { stateRevision?: Types.ObjectId | null }).stateRevision ?? null;

  /** Accept a plan operation and run it the way a resumer does, with the given validation latch already recorded. */
  async function runPlanOperation(
    kind: 'role-write' | 'role-delete' | 'membership-change',
    command: string,
    intent: Record<string, unknown>,
    latch?: Record<string, unknown>,
  ) {
    const begun = await beginAuthorizationOperation(crowi, {
      kind,
      actorKey: hexOf(admin._id),
      command,
      idempotencyKey: `accessplan_${hexOf(newId())}`,
      requestFingerprint: 'f'.repeat(64),
      intent,
      owner: 'plan-test',
    });
    if (begun.kind !== 'created') throw new Error(`begin: ${begun.kind}`);
    // These cases exercise the command after the validation gate; the gate itself is covered with the approval service.
    const planValidation = latch ?? { code: 'passed', at: new Date() };
    await recordProgress(crowi, { id: begun.operation._id, token: begun.token, progress: { firstDurableStep: false, planValidation } });
    const operation = (await readAuthorizationOperationPrimary(crowi, begun.operation._id)) as NonNullable<
      Awaited<ReturnType<typeof readAuthorizationOperationPrimary>>
    >;
    const resumer = { 'role-write': createRoleWriteResumer, 'role-delete': createRoleDeleteResumer, 'membership-change': createMembershipChangeResumer }[
      kind
    ]();
    const ports = contextOf().dispatcher.ports;
    const outcome = await resumer.resume(crowi, operation, begun.token, { ports, portNotRegistered: () => undefined });
    return { outcome, row: await operationRow(operation._id) };
  }

  const roleUpdateIntent = (roleId: Types.ObjectId, expectedStateRevision: Types.ObjectId | null | undefined, order: number) => ({
    roleWrite: {
      action: 'update',
      roleId: hexOf(roleId),
      values: { order },
      ...(expectedStateRevision === undefined ? {} : { expectedStateRevision: expectedStateRevision === null ? null : hexOf(expectedStateRevision) }),
    },
    planContext: planContext(),
    audit: auditOf('role.update', { roleId: hexOf(roleId) }),
    invalidation: { kind: 'role', roleId: hexOf(roleId) },
  });

  it('a Role update plan applies on the captured stateRevision and fails role-revision-stale, with its reservation released, after any later revision', async () => {
    const { roleId } = await createRoleOp();
    const captured = (await stateRevisionOf(roleId)) as Types.ObjectId;

    // A presentation change away and back leaves the values the same and the revision different.
    await roleModel.updateRolePresentation(crowi, { roleId, order: 5 });
    await roleModel.updateRolePresentation(crowi, { roleId, order: 0 });

    const stale = await runPlanOperation('role-write', 'admin.roles.update', roleUpdateIntent(roleId, captured, 7));
    expect(stale.outcome).toBe('failed');
    expect(stale.row).toMatchObject({ state: 'failed', result: { failure: { code: 'role-revision-stale' } } });
    expect(await roles().findOne({ _id: roleId })).toMatchObject({ order: 0 });
    // The failed plan's reservation was handed back, so another write to the Role is not blocked by it.
    expect(await roleModel.checkRoleAdminWriteAvailability(crowi, { roleId, operationId: newId() })).toBe('ready');

    const current = await stateRevisionOf(roleId);
    const applied = await runPlanOperation('role-write', 'admin.roles.update', roleUpdateIntent(roleId, current, 7));
    expect(applied.outcome).toBe('completed');
    expect(await roles().findOne({ _id: roleId })).toMatchObject({ order: 7 });
  });

  it('a Role update without an expectedStateRevision compares nothing, and an unreadable one is refused as an invalid intent', async () => {
    const { roleId } = await createRoleOp();
    await roleModel.updateRolePresentation(crowi, { roleId, order: 3 });
    const raw = await runPlanOperation('role-write', 'admin.roles.update', roleUpdateIntent(roleId, undefined, 8));
    expect(raw.outcome).toBe('completed');

    const broken = roleUpdateIntent(roleId, undefined, 9);
    (broken.roleWrite as Record<string, unknown>).expectedStateRevision = 'not-an-id';
    expect(
      await startAdminOperation(crowi, contextOf(), { kind: 'role-write', action: 'update', command: 'admin.roles.update', request: {}, intent: broken }),
    ).toEqual({
      kind: 'internal-error',
    });
  });

  it('a Role delete plan tombstones on the captured stateRevision and fails role-revision-stale otherwise, never as in-progress', async () => {
    const { roleId } = await createRoleOp();
    const captured = (await stateRevisionOf(roleId)) as Types.ObjectId;
    await roleModel.updateRolePresentation(crowi, { roleId, order: 4 });
    const deleteIntent = (expected: Types.ObjectId | null) => ({
      roleId: hexOf(roleId),
      expectedStateRevision: expected === null ? null : hexOf(expected),
      planContext: planContext(),
      audit: auditOf('role.delete', { roleId: hexOf(roleId) }),
      invalidation: { kind: 'role', roleId: hexOf(roleId) },
    });

    const stale = await runPlanOperation('role-delete', 'admin.roles.delete', deleteIntent(captured));
    expect(stale.row).toMatchObject({ state: 'failed', result: { failure: { code: 'role-revision-stale' } } });
    expect(await roles().findOne({ _id: roleId })).toMatchObject({ status: 'active' });

    const applied = await runPlanOperation('role-delete', 'admin.roles.delete', deleteIntent(await stateRevisionOf(roleId)));
    expect(applied.outcome).toBe('completed');
    expect(await roles().findOne({ _id: roleId })).toMatchObject({ status: 'inactive' });
  });

  describe('membership plans compare the latched generation', () => {
    const addIntent = (userId: Types.ObjectId, roleId: Types.ObjectId, expectedGeneration: number, roleIds: Types.ObjectId[]) => ({
      membership: {
        userId: hexOf(userId),
        roleId: hexOf(roleId),
        action: 'add',
        expectedGeneration,
        nextRoleIds: [...roleIds.map(hexOf), hexOf(roleId)].sort(),
        expectedRoleIds: roleIds.map(hexOf).sort(),
      },
      planContext: planContext(),
      audit: auditOf('membership.add', { roleId: hexOf(roleId), userId: hexOf(userId) }),
      invalidation: { kind: 'actor', userId: hexOf(userId) },
    });

    it('applies when the user moved generations without changing roles, because the CAS reads the latch, not the proposal-time number', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      await states().insertOne({ userId: user._id, generation: 4, roleIds: [], claims: [], roleIdsReceipt: null });
      const intent = addIntent(user._id, roleId, 4, []);
      // Between the proposal and the latch, two link-claim steps moved the generation; the role set did not change.
      await states().updateOne({ userId: user._id }, { $set: { generation: 6 } });

      const result = await runPlanOperation('membership-change', 'admin.roles.members.add', intent, { code: 'passed', at: new Date(), actorGeneration: 6 });
      expect(result.outcome).toBe('completed');
      expect(result.row).toMatchObject({ state: 'succeeded', result: { kind: 'applied', generation: 7, roleIds: [hexOf(roleId)] } });
    });

    it('never reads a plan intent as a role sync, whatever its audit detail says', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      await insertRoleMapping(roleId, 'fake');
      useAuthDrivers(crowi, { syncing: ['fake'] });
      const intent = addIntent(user._id, roleId, 0, []);

      const result = await runPlanOperation('membership-change', 'admin.roles.members.add', {
        ...intent,
        audit: { ...intent.audit, detail: 'external-sync-fake' },
      });
      expect(result.row).toMatchObject({ state: 'failed', result: { failure: { code: 'role-owned' } } });
    });

    it('a generation that moves after the latch is actor-generation-stale', async () => {
      const { roleId } = await createRoleOp();
      const user = await makeUser(crowi);
      await states().insertOne({ userId: user._id, generation: 2, roleIds: [], claims: [], roleIdsReceipt: null });
      const intent = addIntent(user._id, roleId, 2, []);
      await states().updateOne({ userId: user._id }, { $set: { generation: 3 } });

      const result = await runPlanOperation('membership-change', 'admin.roles.members.add', intent, { code: 'passed', at: new Date(), actorGeneration: 2 });
      expect(result.outcome).toBe('failed');
      expect(result.row).toMatchObject({ state: 'failed', result: { failure: { code: 'actor-generation-stale' } } });
    });

    it('a plan removal reads the latched generation for the manager-loss assessment too and does not take a Role reservation', async () => {
      const { roleId, member } = await managerLossSetup();
      const generation = (await readUserAuthorizationState(crowi, member._id)).generation;
      await states().updateOne({ userId: member._id }, { $inc: { generation: 2 } });
      const intent = {
        membership: { userId: hexOf(member._id), roleId: hexOf(roleId), action: 'remove', expectedGeneration: generation },
        planContext: planContext(),
        audit: auditOf('membership.remove', { roleId: hexOf(roleId), userId: hexOf(member._id) }),
        invalidation: { kind: 'actor', userId: hexOf(member._id) },
      };
      const result = await runPlanOperation('membership-change', 'admin.roles.members.remove', intent, {
        code: 'passed',
        at: new Date(),
        actorGeneration: generation + 2,
      });
      // The plan carries no confirmation, so the manager-less result is refused rather than applied.
      expect(result.row).toMatchObject({ state: 'failed', result: { failure: { code: 'destructive-confirmation-required' } } });
      const role = (await roles().findOne({ _id: roleId })) as { adminWrite?: { operationId: Types.ObjectId } | null };
      expect(role.adminWrite?.operationId.equals((result.row as { _id: Types.ObjectId })._id) ?? false).toBe(false);
    });
  });

  it('refuses an intent whose planContext is malformed before any write, and leaves a raw request without one unchanged', async () => {
    const { roleId } = await createRoleOp();
    const intent = roleUpdateIntent(roleId, undefined, 2);
    (intent.planContext as Record<string, unknown>).digest = 'short';
    expect(await startAdminOperation(crowi, contextOf(), { kind: 'role-write', action: 'update', command: 'admin.roles.update', request: {}, intent })).toEqual(
      {
        kind: 'internal-error',
      },
    );
    const raw = { ...roleUpdateIntent(roleId, undefined, 2) } as Record<string, unknown>;
    delete raw.planContext;
    const ok = await startAdminOperation(crowi, contextOf(), {
      kind: 'role-write',
      action: 'update',
      command: 'admin.roles.update',
      request: { raw: true },
      intent: raw,
    });
    expect(ok.kind).toBe('succeeded');
  });
});

describe('plan admission requests (AC-05, AC-10)', () => {
  const planContext = () => ({ planId: hexOf(newId()), digest: 'b'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null });
  const proposal = (approverId: Types.ObjectId) => ({
    planId: hexOf(newId()),
    digest: 'b'.repeat(64),
    proposerId: hexOf(newId()),
    approverId: hexOf(approverId),
    credentialKind: 'oauth' as const,
    clientId: 'crowi-cli',
  });

  it('AC-05: a Web root replacement does not take the pointer gate, so another topology holding it does not hold the edit back', async () => {
    const everyone = await everyoneId();
    const bindings = [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')];
    const expectedRevision = (await rootHead()).headRevision;
    const response = await withPointerGateHeld(crowi, async () => succeeded(await runRootPolicyEdit(crowi, contextOf(), { expectedRevision, bindings })));
    expect(response.body).toMatchObject({ outcome: 'applied' });
  });

  it('AC-10: builds the Role request with the plan, its proposer and approver in the audit descriptor and the intent inside the envelope depth', async () => {
    const roleId = newId();
    const request = buildPlanAdminRequest({
      command: { kind: 'role.update', roleId: hexOf(roleId), values: { order: 3 } },
      generatedRoleId: null,
      expectedNormalizedName: 'editors',
      expectedStateRevision: null,
      expectedRoleIds: [],
      expectedGeneration: 0,
      approverId: admin._id,
      at: new Date(),
      planContext: planContext(),
      proposal: proposal(admin._id),
    });
    expect(request).toMatchObject({ kind: 'role-write', action: 'update', command: 'admin.roles.update' });
    expect(validateAdminAuditDescriptor('role-write', request.intent)).toMatchObject({ proposal: { credentialKind: 'oauth', clientId: 'crowi-cli' } });
    expect(validateEnvelopeField(request.intent)).toBeNull();
    expect(JSON.stringify(request.intent)).not.toMatch(/token|cookie|verifier/i);

    // A proposal block with anything but the closed keys is no descriptor at all, so the operation never starts.
    const forged = { ...request.intent, audit: { ...(request.intent.audit as object), proposal: { ...proposal(admin._id), token: 'secret' } } };
    expect(validateAdminAuditDescriptor('role-write', forged)).toBeNull();
  });

  it('AC-10: an operation whose plan row does not exist fails as never started and leaves no audit row or Role change', async () => {
    const created = await createRoleOp();
    const auditsBefore = await audits().countDocuments({});
    const request = buildPlanAdminRequest({
      command: { kind: 'role.update', roleId: hexOf(created.roleId), values: { order: 5 } },
      generatedRoleId: null,
      expectedNormalizedName: null,
      expectedStateRevision: null,
      expectedRoleIds: [],
      expectedGeneration: 0,
      approverId: admin._id,
      at: new Date(),
      planContext: planContext(),
      proposal: proposal(admin._id),
    });
    const outcome = await startAdminOperation(crowi, { ...contextOf(), idempotencyKey: `accessplan_${hexOf(newId())}` }, request);
    expect(outcome).toMatchObject({ kind: 'failed', code: 'plan-stale' });
    expect(await audits().countDocuments({})).toBe(auditsBefore);
    expect(await roles().findOne({ _id: created.roleId })).not.toMatchObject({ order: 5 });
  });
});
