import { type Model, model, Schema, type Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { computeActionableManagers } from 'src/service/page-access/policy-bindings';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelValidationError,
  type AuthorizationReadBudget,
  applyReadBudget,
  ensureCollectionAndIndexes,
  guarded,
  isObjectId,
  isRecord,
  RUNTIME_BRANDS,
  readBudgetMaxTimeMs,
  sameStringList,
  sha256Hex,
} from './authorization-model-support';
import { objectIdHex as hex, principalKeyOf } from './page-access-canonical';
import { readCurrentPolicyGrants } from './page-access-grant';
import { readPolicyHeadsByPrincipals } from './page-access-policy';
import { reconcilePageLinkClaimsForUser } from './page-link-claim';
import { reconcileRoleMembershipsForUser } from './role-membership';
import { findActiveUserIdsPrimary } from './user';

const MODULE = 'user-authorization-state';

/** Write caps: one actor may hold this many Roles and exact-Page claims, enforced before the CAS ever runs. */
export const MAX_ROLES_PER_USER = 64;
export const MAX_CLAIMS_PER_USER = 512;

const WITNESS_BATCH_SIZE = 50;
const WITNESS_MAX_BATCHES = 20;

/**
 * The operation whose Role-set compare-and-set produced the current Role set, written by that same write.
 * It is how a resumed operation proves the change is its own: the same next set at the same generation
 * produced by another operation is not.
 */
interface RoleIdsReceipt {
  operationId: Types.ObjectId;
  expectedGeneration: number;
  generation: number;
  roleIds: Types.ObjectId[];
}

/**
 * A slot an in-flight link claim holds for one Page before its Page write: it grants nothing (no reader sees it),
 * it counts toward the claim cap, and its identity — the Page, an opaque id and the Page's source generation — is
 * what the claim's promotion must match. A visibility change's removal barrier deletes it together with the claim.
 */
export interface ClaimReservation {
  pageId: Types.ObjectId;
  reservationId: Types.ObjectId;
  sourceGeneration: number;
}

interface StateFields {
  userId: Types.ObjectId;
  generation: number;
  roleIds: Types.ObjectId[];
  claims: { pageId: Types.ObjectId }[];
  claimReservations?: ClaimReservation[];
  roleIdsReceipt?: RoleIdsReceipt | null;
  createdAt: Date;
}

const stateSchema = new Schema<StateFields>(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    generation: { type: Number, required: true },
    roleIds: { type: [Schema.Types.ObjectId], default: [] },
    claims: { type: [new Schema({ pageId: { type: Schema.Types.ObjectId, required: true } }, { _id: false })], default: [] },
    claimReservations: {
      type: [
        new Schema(
          {
            pageId: { type: Schema.Types.ObjectId, required: true },
            reservationId: { type: Schema.Types.ObjectId, required: true },
            sourceGeneration: { type: Number, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    roleIdsReceipt: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
stateSchema.index({ userId: 1 }, { unique: true });
stateSchema.index({ roleIds: 1 });
stateSchema.index({ 'claims.pageId': 1 });
stateSchema.index({ 'claimReservations.pageId': 1 });

let compiled: Model<StateFields> | undefined;

function compileUserAuthorizationState(_crowi: Crowi) {
  compiled ??= model('UserAuthorizationState', stateSchema) as unknown as Model<StateFields>;
  return compiled;
}

export async function ensureUserAuthorizationStateIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileUserAuthorizationState(crowi), [
    { key: { userId: 1 }, unique: true },
    { key: { roleIds: 1 } },
    { key: { 'claims.pageId': 1 } },
    { key: { 'claimReservations.pageId': 1 } },
  ]);
}

/** The actor's authorization snapshot: generation 0 with empty sets stands for both "no row yet" and a fresh row. */
export type UserAuthorizationSnapshot = Readonly<{
  userId: Types.ObjectId;
  generation: number;
  roleIds: readonly Types.ObjectId[];
  claims: readonly Readonly<{ pageId: Types.ObjectId }>[];
}>;

declare const acceptedActorCasBrand: unique symbol;
/**
 * The capability a relation write needs: proof that this exact set change was accepted by the
 * actor CAS (or is an idempotent replay of it) at `generation`. Only the CAS mints it, so a
 * relation row can never be written for a change the authority never accepted.
 */
export type AcceptedActorCas = Readonly<
  { userId: Types.ObjectId; generation: number; readonly [acceptedActorCasBrand]: true } & (
    | { kind: 'roleIds'; target: readonly Types.ObjectId[] }
    | { kind: 'claims'; target: readonly Readonly<{ pageId: Types.ObjectId }>[] }
  )
>;

declare const authoritativeActorSnapshotBrand: unique symbol;
/** A snapshot read from the primary by this module alone; relation reconcilers refuse anything a caller built. */
export type AuthoritativeActorSnapshot = Readonly<{
  userId: Types.ObjectId;
  generation: number;
  roleIds: readonly Types.ObjectId[];
  claims: readonly Readonly<{ pageId: Types.ObjectId }>[];
  readonly [authoritativeActorSnapshotBrand]: true;
}>;

declare const managerLossAssessmentBrand: unique symbol;
export type ManagerLossDigest = string & { readonly __brand: 'ManagerLossDigest' };
export type ManagerLossAssessment = Readonly<{
  readonly [managerLossAssessmentBrand]: true;
  readonly userId: Types.ObjectId;
  readonly roleId: Types.ObjectId;
  readonly expectedGeneration: number;
}>;

export type ManagerLossResult =
  | { kind: 'none'; assessment: ManagerLossAssessment }
  | {
      kind: 'loss';
      policies: readonly Readonly<{ policyId: Types.ObjectId; anchorPageId: Types.ObjectId | null }>[];
      digest: ManagerLossDigest;
      assessment: ManagerLossAssessment;
    };

export type RoleIdsCasInput =
  | {
      kind: 'add-only';
      operationId: Types.ObjectId;
      userId: Types.ObjectId;
      expectedGeneration: number;
      next: readonly Types.ObjectId[];
      /** The data import's planned time, stamped only when this write creates the actor row. */
      executionAt?: Date;
    }
  | {
      kind: 'remove';
      operationId: Types.ObjectId;
      userId: Types.ObjectId;
      expectedGeneration: number;
      roleId: Types.ObjectId;
      assessment: ManagerLossAssessment;
      confirmation?: { destructive: boolean; digest: ManagerLossDigest };
    };

export type ActorCasRejection = 'not-a-member' | 'assessment-mismatch' | 'not-a-superset' | 'role-limit-exceeded' | 'claim-limit-exceeded';

export type AcceptedActorCasResult = { kind: 'accepted'; accepted: AcceptedActorCas };
export type ActorCasResult =
  | AcceptedActorCasResult
  | { kind: 'stale'; generation: number }
  | { kind: 'rejected'; reason: ActorCasRejection }
  | { kind: 'destructive-confirmation-required'; digest: ManagerLossDigest; reason: 'no-actionable-manager' };

/** What only this module can attach to an assessment: the loss digest it derived, or `null` for a safe removal. */
const assessments = new WeakMap<object, { digest: ManagerLossDigest | null }>();

function sortedUnique<T extends Types.ObjectId>(ids: readonly T[]): T[] {
  const byHex = new Map<string, T>();
  for (const id of ids) byHex.set(hex(id), id);
  return [...byHex.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, id]) => id);
}

function snapshotFromRow(userId: Types.ObjectId, row: (StateFields & { _id: Types.ObjectId }) | null): UserAuthorizationSnapshot {
  if (!row) return Object.freeze({ userId, generation: 0, roleIds: Object.freeze([]), claims: Object.freeze([]) });
  return Object.freeze({
    userId,
    generation: row.generation,
    roleIds: Object.freeze([...row.roleIds]),
    claims: Object.freeze(row.claims.map((c) => Object.freeze({ pageId: c.pageId }))),
  });
}

async function readRow(crowi: Crowi, userId: Types.ObjectId, budget?: AuthorizationReadBudget): Promise<(StateFields & { _id: Types.ObjectId }) | null> {
  return applyReadBudget(compileUserAuthorizationState(crowi).findOne({ userId }).read('primary'), budget)
    .lean<(StateFields & { _id: Types.ObjectId }) | null>()
    .exec();
}

/** The actor's authoritative snapshot from the primary; a missing row reads as generation 0 with empty sets. */
export async function readUserAuthorizationState(crowi: Crowi, userId: Types.ObjectId, budget?: AuthorizationReadBudget): Promise<UserAuthorizationSnapshot> {
  return guarded(MODULE, async () => snapshotFromRow(userId, await readRow(crowi, userId, budget)), budget);
}

/** The actor row from the primary with whether it exists, which the ordinary snapshot does not say. */
export async function readImportActorState(
  crowi: Crowi,
  userId: Types.ObjectId,
): Promise<Readonly<{ generation: number; roleIds: readonly Types.ObjectId[]; createdAt: Date | null }>> {
  return guarded(MODULE, async () => {
    const row = await readRow(crowi, userId);
    return Object.freeze({ generation: row?.generation ?? 0, roleIds: Object.freeze([...(row?.roleIds ?? [])]), createdAt: row?.createdAt ?? null });
  });
}

/** Whether any actor snapshot still lists `roleId`: the primary-pinned blocker behind Role deactivation. */
export async function hasRoleMembersPrimary(crowi: Crowi, roleId: Types.ObjectId): Promise<boolean> {
  return guarded(MODULE, async () => (await compileUserAuthorizationState(crowi).exists({ roleIds: roleId }).read('primary')) != null);
}

const ROLE_MEMBERS_MAX_TIME_MS = 2000;

/**
 * Every (role, user) pair of `roleIds` from the settled Role sets on the primary, whatever the account's status. The
 * RoleMembership rows are only materialized afterwards, so they are not read.
 */
export async function readRoleMembersByRoleIdsPrimary(
  crowi: Crowi,
  roleIds: readonly Types.ObjectId[],
): Promise<readonly Readonly<{ roleId: Types.ObjectId; userId: Types.ObjectId }>[]> {
  if (roleIds.length === 0) return [];
  return guarded(MODULE, async () => {
    const wanted = new Map(roleIds.map((id) => [hex(id), id]));
    const rows = await compileUserAuthorizationState(crowi)
      .find({ roleIds: { $in: [...roleIds] } })
      .select('-_id userId roleIds')
      .read('primary')
      .maxTimeMS(ROLE_MEMBERS_MAX_TIME_MS)
      .lean<{ userId: Types.ObjectId; roleIds: Types.ObjectId[] }[]>()
      .exec();
    return rows.flatMap(({ userId, roleIds: held }) =>
      held.flatMap((id) => {
        const roleId = wanted.get(hex(id));
        return roleId ? [{ roleId, userId }] : [];
      }),
    );
  });
}

/**
 * The first ACTIVE member of `roleId`, in user-id order, that is not in `excludeUserIds`. The
 * search is bounded — 20 batches of 50 candidates — and gives up with `null` rather than scanning
 * further, so an exhausted budget can only make a Role look manager-less, never invent a manager.
 */
export async function findActiveRoleManageWitness(
  crowi: Crowi,
  roleId: Types.ObjectId,
  input: { excludeUserIds: readonly Types.ObjectId[] },
): Promise<{ userId: Types.ObjectId } | null> {
  return guarded(MODULE, async () => {
    const State = compileUserAuthorizationState(crowi);
    let after: Types.ObjectId | undefined;
    for (let batch = 0; batch < WITNESS_MAX_BATCHES; batch++) {
      const userFilter: Record<string, unknown> = {};
      if (input.excludeUserIds.length > 0) userFilter.$nin = [...input.excludeUserIds];
      if (after) userFilter.$gt = after;
      const rows = await State.find({ roleIds: roleId, ...(Object.keys(userFilter).length > 0 ? { userId: userFilter } : {}) })
        .select('userId')
        .sort({ userId: 1 })
        .limit(WITNESS_BATCH_SIZE)
        .read('primary')
        .lean<{ userId: Types.ObjectId }[]>()
        .exec();
      if (rows.length === 0) return null;
      const active = await findActiveUserIdsPrimary(crowi, { ids: rows.map((r) => r.userId), limit: WITNESS_BATCH_SIZE });
      if (active.length > 0) return { userId: active[0] };
      after = rows[rows.length - 1].userId;
      if (rows.length < WITNESS_BATCH_SIZE) return null;
    }
    return null;
  });
}

/**
 * `everyone` membership is implicit and stored nowhere, so its witness is any active user outside
 * `excludeUserIds`: one primary read of the User collection, independent of state rows.
 */
export async function findActiveEveryoneManageWitness(
  crowi: Crowi,
  input: { excludeUserIds: readonly Types.ObjectId[] },
): Promise<{ userId: Types.ObjectId } | null> {
  return guarded(MODULE, async () => {
    const [first] = await findActiveUserIdsPrimary(crowi, { excludeIds: input.excludeUserIds, limit: 1 });
    return first ? { userId: first } : null;
  });
}

/**
 * Would removing `userId` from `roleId` leave a policy where that Role holds MANAGE without any active
 * user able to exercise it? Read on the primary from the current heads, and re-derived on every attempt:
 * the answer is a snapshot of a moving system, not a durable fact. A `loss` carries a digest of exactly what
 * would be lost, which the caller must echo back as its destructive confirmation.
 */
export async function assessManagerLoss(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; userId: Types.ObjectId; expectedGeneration: number },
): Promise<ManagerLossResult> {
  const { roleId, userId, expectedGeneration } = input;
  const key = principalKeyOf({ principalType: 'role', principalId: hex(roleId) });

  const losing: { policyId: Types.ObjectId; anchorPageId: Types.ObjectId | null }[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await readPolicyHeadsByPrincipals(crowi, { principalKeys: [key], after });
    for (const head of page.items) {
      const grants = await readCurrentPolicyGrants(crowi, head);
      const binding = grants.find((b) => b.principalType === 'role' && b.principalId === hex(roleId));
      if (binding?.level !== 'manage') continue;
      const actionable = await computeActionableManagers(crowi, grants, { virtualRemoval: { roleId, userId } });
      if (actionable.length === 0) losing.push({ policyId: head._id, anchorPageId: head.anchorPageId });
    }
    after = page.next ?? undefined;
  } while (after);

  const assessment = Object.freeze({ userId, roleId, expectedGeneration }) as unknown as ManagerLossAssessment;
  if (losing.length === 0) {
    assessments.set(assessment, { digest: null });
    return { kind: 'none', assessment };
  }
  const digest = sha256Hex(
    JSON.stringify(['manager-loss-v1', hex(roleId), hex(userId), expectedGeneration, losing.map((p) => hex(p.policyId)).sort()]),
  ) as ManagerLossDigest;
  assessments.set(assessment, { digest });
  return { kind: 'loss', policies: Object.freeze(losing.map((p) => Object.freeze(p))), digest, assessment };
}

function mintAccepted(userId: Types.ObjectId, generation: number, kind: 'roleIds', target: readonly Types.ObjectId[]): AcceptedActorCas;
function mintAccepted(userId: Types.ObjectId, generation: number, kind: 'claims', target: readonly { pageId: Types.ObjectId }[]): AcceptedActorCas;
function mintAccepted(userId: Types.ObjectId, generation: number, kind: 'roleIds' | 'claims', target: readonly unknown[]): AcceptedActorCas {
  return Object.freeze({
    userId,
    generation,
    kind,
    target: Object.freeze([...target]),
    [RUNTIME_BRANDS.acceptedActorCas]: true,
  }) as unknown as AcceptedActorCas;
}

type SetKind = 'roleIds' | 'claims';

type StateRow = StateFields & { _id: Types.ObjectId };

/** The row's Role-set receipt when it is well formed; a malformed one reads as no receipt. */
function receiptOf(row: StateRow | null): RoleIdsReceipt | null {
  const receipt = row?.roleIdsReceipt;
  if (!isRecord(receipt) || !isObjectId(receipt.operationId)) return null;
  if (!Number.isSafeInteger(receipt.expectedGeneration) || !Number.isSafeInteger(receipt.generation)) return null;
  if (!Array.isArray(receipt.roleIds) || !receipt.roleIds.every(isObjectId)) return null;
  return receipt as RoleIdsReceipt;
}

/** Whether `receipt` records exactly `operationId` moving the set from `expectedGeneration` to the next generation. */
const isOwnReceipt = (receipt: RoleIdsReceipt | null, operationId: Types.ObjectId, expectedGeneration: number): receipt is RoleIdsReceipt =>
  receipt !== null &&
  receipt.operationId.equals(operationId) &&
  receipt.expectedGeneration === expectedGeneration &&
  receipt.generation === expectedGeneration + 1;

/** The actor-state CAS both set kinds share; `next` is the canonical (unique, sorted) target set. */
async function casSet(
  crowi: Crowi,
  kind: SetKind,
  userId: Types.ObjectId,
  expectedGeneration: number,
  next: readonly Types.ObjectId[],
  operationId: Types.ObjectId | null,
  executionAt?: Date,
): Promise<ActorCasResult> {
  const State = compileUserAuthorizationState(crowi);
  const stored = kind === 'roleIds' ? next : next.map((pageId) => ({ pageId }));
  const nextHex = next.map(hex);
  const receipt: RoleIdsReceipt | null =
    kind === 'roleIds' && operationId ? { operationId, expectedGeneration, generation: expectedGeneration + 1, roleIds: [...next] } : null;

  const accepted = (generation: number): ActorCasResult => ({
    kind: 'accepted',
    accepted:
      kind === 'roleIds'
        ? mintAccepted(userId, generation, 'roleIds', next)
        : mintAccepted(
            userId,
            generation,
            'claims',
            next.map((pageId) => ({ pageId })),
          ),
  });

  const currentSet = (row: StateFields | null): string[] =>
    (row ? (kind === 'roleIds' ? row.roleIds.map(hex) : row.claims.map((c) => hex(c.pageId))) : []).sort();

  // Primary re-read after a lost race. A Role set is this very change only when the row is exactly one
  // generation on and its receipt names this operation for this step with this set; the same set produced by
  // another operation is a stale caller, and a row that moved further on is for the caller to classify.
  // Claims carry no receipt, so their replay is the same set at exactly the next generation.
  const classifyAfterMiss = async (expectedNext: number): Promise<ActorCasResult> => {
    const row = await readRow(crowi, userId);
    if (kind === 'roleIds') {
      const own = operationId ? receiptOf(row) : null;
      if (
        operationId &&
        row?.generation === expectedNext &&
        isOwnReceipt(own, operationId, expectedGeneration) &&
        sameStringList(sortedUnique(own.roleIds).map(hex), nextHex)
      ) {
        return accepted(expectedNext);
      }
      return { kind: 'stale', generation: row?.generation ?? 0 };
    }
    if (row && row.generation === expectedNext && sameStringList(currentSet(row), nextHex)) return accepted(expectedNext);
    return { kind: 'stale', generation: row?.generation ?? 0 };
  };

  if (expectedGeneration === 0) {
    try {
      await State.collection.insertOne({
        userId,
        generation: 1,
        roleIds: kind === 'roleIds' ? stored : [],
        claims: kind === 'claims' ? stored : [],
        roleIdsReceipt: receipt,
        createdAt: executionAt ?? new Date(),
      });
      return accepted(1);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      return classifyAfterMiss(1);
    }
  }

  // A claims write leaves the Role-set receipt untouched: it still records who produced the current Role set.
  const set: Record<string, unknown> = { [kind]: stored, generation: expectedGeneration + 1 };
  if (kind === 'roleIds') set.roleIdsReceipt = receipt;
  const result = await State.updateOne({ userId, generation: expectedGeneration }, { $set: set });
  if (result.matchedCount === 1) return accepted(expectedGeneration + 1);
  return classifyAfterMiss(expectedGeneration + 1);
}

export type RoleIdsCasEvidence =
  | { kind: 'own'; generation: number; roleIds: readonly Types.ObjectId[]; currentGeneration: number }
  | { kind: 'absent' }
  | { kind: 'foreign'; generation: number }
  | { kind: 'indeterminate' };

/**
 * What the actor row, read from the primary, says about one operation's Role-set compare-and-set. `own`
 * is its receipt for exactly the step from `expectedGeneration`; `absent` is the row still at that
 * generation; `foreign` is a row that moved on without this operation's receipt; a receipt of this
 * operation for another step, or a row behind the expected generation, cannot be judged.
 */
export async function readRoleIdsCasEvidence(
  crowi: Crowi,
  input: { userId: Types.ObjectId; operationId: Types.ObjectId; expectedGeneration: number },
): Promise<RoleIdsCasEvidence> {
  return guarded(MODULE, async () => {
    const row = await readRow(crowi, input.userId);
    const current = row?.generation ?? 0;
    const receipt = receiptOf(row);
    if (receipt?.operationId.equals(input.operationId)) {
      if (!isOwnReceipt(receipt, input.operationId, input.expectedGeneration)) return { kind: 'indeterminate' as const };
      return {
        kind: 'own' as const,
        generation: receipt.generation,
        roleIds: Object.freeze(sortedUnique(receipt.roleIds)),
        currentGeneration: current,
      };
    }
    if (current === input.expectedGeneration) return { kind: 'absent' as const };
    if (current > input.expectedGeneration) return { kind: 'foreign' as const, generation: current };
    return { kind: 'indeterminate' as const };
  });
}

/**
 * The capability for a removal this operation already applied, from its own receipt alone: the row exactly
 * one generation on from `expectedGeneration`, the receipt naming this operation for that step, with
 * `roleId` gone from the recorded set. It writes nothing, and it never needs the assessment or the
 * confirmation, because a proven replay is not a new removal. A row that moved further on is not a replay
 * here: the change was superseded, and the caller reconciles instead.
 */
export async function replayRoleRemoval(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; userId: Types.ObjectId; roleId: Types.ObjectId; expectedGeneration: number },
): Promise<{ kind: 'accepted'; accepted: AcceptedActorCas } | { kind: 'not-replay' }> {
  return guarded(MODULE, async () => {
    const row = await readRow(crowi, input.userId);
    const receipt = receiptOf(row);
    if (row?.generation !== input.expectedGeneration + 1 || !isOwnReceipt(receipt, input.operationId, input.expectedGeneration)) {
      return { kind: 'not-replay' as const };
    }
    if (receipt.roleIds.some((id) => id.equals(input.roleId))) return { kind: 'not-replay' as const };
    return { kind: 'accepted' as const, accepted: mintAccepted(input.userId, receipt.generation, 'roleIds', sortedUnique(receipt.roleIds)) };
  });
}

/**
 * Compare-and-set the actor's Role set together with its generation in one write. `add-only` may
 * only grow the set; `remove` drops exactly one Role and is gated on the manager-loss assessment,
 * with a matching destructive confirmation required whenever it would leave a policy without an
 * actionable manager. The sole way an accepted change reaches the relation rows is the returned
 * capability.
 */
export async function compareAndSetRoleIds(crowi: Crowi, input: RoleIdsCasInput): Promise<ActorCasResult> {
  if (!isObjectId(input?.operationId)) throw new AuthorizationModelValidationError(MODULE, 'operationId must be an ObjectId');
  return guarded(MODULE, async () => {
    if (input.kind === 'add-only') {
      const next = sortedUnique(input.next);
      if (next.length > MAX_ROLES_PER_USER) return { kind: 'rejected', reason: 'role-limit-exceeded' };
      const current = await readRow(crowi, input.userId);
      if (current && current.generation === input.expectedGeneration) {
        const nextHex = new Set(next.map(hex));
        if (!current.roleIds.every((id) => nextHex.has(hex(id)))) return { kind: 'rejected', reason: 'not-a-superset' };
      }
      return casSet(crowi, 'roleIds', input.userId, input.expectedGeneration, next, input.operationId, input.executionAt);
    }

    const assessment = assessments.get(input.assessment);
    if (
      !assessment ||
      !input.assessment.userId.equals(input.userId) ||
      !input.assessment.roleId.equals(input.roleId) ||
      input.assessment.expectedGeneration !== input.expectedGeneration
    ) {
      return { kind: 'rejected', reason: 'assessment-mismatch' };
    }
    if (assessment.digest !== null && !(input.confirmation?.destructive === true && input.confirmation.digest === assessment.digest)) {
      return { kind: 'destructive-confirmation-required', digest: assessment.digest, reason: 'no-actionable-manager' };
    }

    const current = await readRow(crowi, input.userId);
    if ((current?.generation ?? 0) !== input.expectedGeneration) {
      // Only this operation's own receipt for this step makes a moved row its replay; the same result
      // produced by another removal is a stale caller.
      const receipt = receiptOf(current);
      if (
        current?.generation === input.expectedGeneration + 1 &&
        isOwnReceipt(receipt, input.operationId, input.expectedGeneration) &&
        !receipt.roleIds.some((id) => id.equals(input.roleId))
      ) {
        return { kind: 'accepted', accepted: mintAccepted(input.userId, receipt.generation, 'roleIds', sortedUnique(receipt.roleIds)) };
      }
      return { kind: 'stale', generation: current?.generation ?? 0 };
    }
    if (!current || !current.roleIds.some((id) => id.equals(input.roleId))) return { kind: 'rejected', reason: 'not-a-member' };
    const next = sortedUnique(current.roleIds.filter((id) => !id.equals(input.roleId)));
    return casSet(crowi, 'roleIds', input.userId, input.expectedGeneration, next, input.operationId);
  });
}

/**
 * Compare-and-set the actor's exact-Page claim set with its generation. Claims grant no MANAGE, so no assessment
 * applies. The cap counts the Pages of the claims and of the actor's reservations together, so an ordinary claims
 * write can never take a slot a reservation holds. With `removePageId` the write is a removal barrier for that Page:
 * it drops the Page from the claims AND drops the Page's reservation, in the same write, and it advances the
 * generation even when neither was there — which is what turns away a link claim that reserved before it.
 */
export async function compareAndSetClaims(
  crowi: Crowi,
  input: { userId: Types.ObjectId; expectedGeneration: number; next: readonly { pageId: Types.ObjectId }[]; removePageId?: Types.ObjectId },
): Promise<ActorCasResult> {
  return guarded(MODULE, async () => {
    const remove = input.removePageId;
    const next = sortedUnique(input.next.map((claim) => claim.pageId)).filter((pageId) => !remove || !pageId.equals(remove));
    const current = await readRow(crowi, input.userId);
    const reservations = reservationsOf(current).filter((reservation) => !remove || !reservation.pageId.equals(remove));
    if (claimSlotCount(next, reservations) > MAX_CLAIMS_PER_USER) return { kind: 'rejected', reason: 'claim-limit-exceeded' };
    if (!remove) return casSet(crowi, 'claims', input.userId, input.expectedGeneration, next, null);
    return removalBarrier(crowi, input.userId, input.expectedGeneration, next, remove);
  });
}

const reservationsOf = (row: StateFields | null): ClaimReservation[] =>
  Array.isArray(row?.claimReservations)
    ? row.claimReservations.filter(
        (reservation): reservation is ClaimReservation =>
          isRecord(reservation) &&
          isObjectId(reservation.pageId) &&
          isObjectId(reservation.reservationId) &&
          Number.isSafeInteger(reservation.sourceGeneration),
      )
    : [];

/** How many distinct Pages the claims and the reservations hold between them. */
const claimSlotCount = (claims: readonly Types.ObjectId[], reservations: readonly ClaimReservation[]): number =>
  new Set([...claims.map(hex), ...reservations.map((reservation) => hex(reservation.pageId))]).size;

/** The barrier write itself: claims, reservations without the Page, and the next generation, matched on the generation alone. */
async function removalBarrier(
  crowi: Crowi,
  userId: Types.ObjectId,
  expectedGeneration: number,
  next: readonly Types.ObjectId[],
  removePageId: Types.ObjectId,
): Promise<ActorCasResult> {
  const State = compileUserAuthorizationState(crowi);
  const accepted = (generation: number): ActorCasResult => ({
    kind: 'accepted',
    accepted: mintAccepted(
      userId,
      generation,
      'claims',
      next.map((pageId) => ({ pageId })),
    ),
  });
  // A lost answer is the barrier only when the row is exactly one generation on with this claim set and NO
  // reservation for the Page: a write that left the reservation is someone else's, and is never taken for this one.
  const classifyAfterMiss = async (expectedNext: number): Promise<ActorCasResult> => {
    const row = await readRow(crowi, userId);
    const set = (row?.claims ?? []).map((claim) => hex(claim.pageId)).sort();
    const reserved = reservationsOf(row).some((reservation) => reservation.pageId.equals(removePageId));
    if (row && row.generation === expectedNext && !reserved && sameStringList(set, next.map(hex))) return accepted(expectedNext);
    return { kind: 'stale', generation: row?.generation ?? 0 };
  };

  if (expectedGeneration === 0) {
    try {
      await State.collection.insertOne({
        userId,
        generation: 1,
        roleIds: [],
        claims: next.map((pageId) => ({ pageId })),
        claimReservations: [],
        roleIdsReceipt: null,
        createdAt: new Date(),
      });
      return accepted(1);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      return classifyAfterMiss(1);
    }
  }
  const current = await readRow(crowi, userId);
  if (!current || current.generation !== expectedGeneration) return { kind: 'stale', generation: current?.generation ?? 0 };
  const reservations = reservationsOf(current).filter((reservation) => !reservation.pageId.equals(removePageId));
  const result = await State.updateOne(
    { userId, generation: expectedGeneration },
    { $set: { claims: next.map((pageId) => ({ pageId })), claimReservations: reservations, generation: expectedGeneration + 1 } },
  );
  if (result.matchedCount === 1) return accepted(expectedGeneration + 1);
  return classifyAfterMiss(expectedGeneration + 1);
}

// ---------------------------------------------------------------------------------------------
// Link-claim reservations
// ---------------------------------------------------------------------------------------------

export type ClaimSlotInput = {
  userId: Types.ObjectId;
  pageId: Types.ObjectId;
  reservationId: Types.ObjectId;
  sourceGeneration: number;
  expectedGeneration: number;
};

export type ReserveClaimSlotResult =
  /** The slot is held under `reservationId` (a new one, or the actor's existing one for the same Page and generation). */
  | { kind: 'reserved'; reservationId: Types.ObjectId; generation: number }
  | { kind: 'stale'; generation: number }
  /** The actor has no slot left: claims and reservations already cover the cap. Nothing was written. */
  | { kind: 'cap' }
  /** A reservation for this Page from an earlier generation of it stands; it is left for its own operation to retire. */
  | { kind: 'superseded' };

export type PromoteClaimSlotResult =
  | { kind: 'accepted'; accepted: AcceptedActorCas }
  | { kind: 'stale'; generation: number }
  /** The reservation this operation holds is gone (a removal barrier took it): the claim is never made. */
  | { kind: 'superseded' };

export type DiscardClaimSlotResult = { kind: 'discarded'; generation: number } | { kind: 'stale'; generation: number } | { kind: 'absent' };

const sameReservation = (reservation: ClaimReservation, input: Pick<ClaimSlotInput, 'pageId' | 'reservationId' | 'sourceGeneration'>): boolean =>
  reservation.pageId.equals(input.pageId) && reservation.reservationId.equals(input.reservationId) && reservation.sourceGeneration === input.sourceGeneration;

/**
 * Reserve a claim slot for one Page, keeping the claims and Roles exactly as they are and advancing the generation.
 * The cap is checked over the claims and reservations together. A reservation for the same Page and source
 * generation is reused; one for another generation of the Page is never overwritten.
 */
export async function reservePageLinkClaimSlot(crowi: Crowi, input: ClaimSlotInput): Promise<ReserveClaimSlotResult> {
  return guarded(MODULE, async () => {
    const State = compileUserAuthorizationState(crowi);
    const current = await readRow(crowi, input.userId);
    if ((current?.generation ?? 0) !== input.expectedGeneration) return readbackReservation(crowi, input);
    const reservations = reservationsOf(current);
    const standing = reservations.find((reservation) => reservation.pageId.equals(input.pageId));
    if (standing) {
      if (standing.sourceGeneration !== input.sourceGeneration) return { kind: 'superseded' };
      return { kind: 'reserved', reservationId: standing.reservationId, generation: current?.generation ?? 0 };
    }
    const claims = (current?.claims ?? []).map((claim) => claim.pageId);
    if (
      claimSlotCount(claims, [...reservations, { pageId: input.pageId, reservationId: input.reservationId, sourceGeneration: input.sourceGeneration }]) >
      MAX_CLAIMS_PER_USER
    ) {
      return { kind: 'cap' };
    }
    const reservation: ClaimReservation = { pageId: input.pageId, reservationId: input.reservationId, sourceGeneration: input.sourceGeneration };
    if (!current) {
      try {
        await State.collection.insertOne({
          userId: input.userId,
          generation: 1,
          roleIds: [],
          claims: [],
          claimReservations: [reservation],
          roleIdsReceipt: null,
          createdAt: new Date(),
        });
        return { kind: 'reserved', reservationId: input.reservationId, generation: 1 };
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        return readbackReservation(crowi, input);
      }
    }
    const result = await State.updateOne(
      { userId: input.userId, generation: input.expectedGeneration },
      { $set: { claimReservations: [...reservations, reservation], generation: input.expectedGeneration + 1 } },
    );
    if (result.matchedCount === 1) return { kind: 'reserved', reservationId: input.reservationId, generation: input.expectedGeneration + 1 };
    return readbackReservation(crowi, input);
  });
}

/** After a lost race: this very reservation standing is a success; anything else is stale at the current generation. */
async function readbackReservation(crowi: Crowi, input: ClaimSlotInput): Promise<ReserveClaimSlotResult> {
  const row = await readRow(crowi, input.userId);
  const own = reservationsOf(row).find((reservation) => sameReservation(reservation, input));
  if (own) return { kind: 'reserved', reservationId: own.reservationId, generation: row?.generation ?? 0 };
  return { kind: 'stale', generation: row?.generation ?? 0 };
}

/**
 * Turn the held reservation into the claim: one write that adds the Page to the claims, drops exactly this
 * reservation and advances the generation, matched on the generation AND on this reservation's identity. A
 * reservation a removal barrier took can never be promoted, whatever generation is read.
 */
export async function promotePageLinkClaimSlot(crowi: Crowi, input: ClaimSlotInput): Promise<PromoteClaimSlotResult> {
  return guarded(MODULE, async () => {
    const State = compileUserAuthorizationState(crowi);
    const current = await readRow(crowi, input.userId);
    if ((current?.generation ?? 0) !== input.expectedGeneration) return { kind: 'stale', generation: current?.generation ?? 0 };
    const reservations = reservationsOf(current);
    if (!reservations.some((reservation) => sameReservation(reservation, input))) return { kind: 'superseded' };
    const claims = sortedUnique([...(current?.claims ?? []).map((claim) => claim.pageId), input.pageId]);
    const remaining = reservations.filter((reservation) => !sameReservation(reservation, input));
    const result = await State.updateOne(
      {
        userId: input.userId,
        generation: input.expectedGeneration,
        claimReservations: { $elemMatch: { pageId: input.pageId, reservationId: input.reservationId, sourceGeneration: input.sourceGeneration } },
      },
      { $set: { claims: claims.map((pageId) => ({ pageId })), claimReservations: remaining, generation: input.expectedGeneration + 1 } },
    );
    if (result.matchedCount === 1) {
      return {
        kind: 'accepted',
        accepted: mintAccepted(
          input.userId,
          input.expectedGeneration + 1,
          'claims',
          claims.map((pageId) => ({ pageId })),
        ),
      };
    }
    const row = await readRow(crowi, input.userId);
    return { kind: 'stale', generation: row?.generation ?? 0 };
  });
}

/** Retire a reservation whose claim will never be made, keeping every other claim and reservation. */
export async function discardPageLinkClaimSlot(crowi: Crowi, input: ClaimSlotInput): Promise<DiscardClaimSlotResult> {
  return guarded(MODULE, async () => {
    const State = compileUserAuthorizationState(crowi);
    const current = await readRow(crowi, input.userId);
    if ((current?.generation ?? 0) !== input.expectedGeneration) return { kind: 'stale', generation: current?.generation ?? 0 };
    const reservations = reservationsOf(current);
    if (!reservations.some((reservation) => sameReservation(reservation, input))) return { kind: 'absent' };
    const result = await State.updateOne(
      {
        userId: input.userId,
        generation: input.expectedGeneration,
        claimReservations: { $elemMatch: { pageId: input.pageId, reservationId: input.reservationId, sourceGeneration: input.sourceGeneration } },
      },
      { $set: { claimReservations: reservations.filter((reservation) => !sameReservation(reservation, input)), generation: input.expectedGeneration + 1 } },
    );
    if (result.matchedCount === 1) return { kind: 'discarded', generation: input.expectedGeneration + 1 };
    const row = await readRow(crowi, input.userId);
    return { kind: 'stale', generation: row?.generation ?? 0 };
  });
}

/** Where one actor stands on one Page: its generation, its reservation for the Page if any, and whether it holds the claim. */
export async function readPageLinkClaimSlotPrimary(
  crowi: Crowi,
  input: { userId: Types.ObjectId; pageId: Types.ObjectId },
): Promise<Readonly<{ generation: number; reservation: Readonly<ClaimReservation> | null; claimed: boolean }>> {
  return guarded(MODULE, async () => {
    const row = await readRow(crowi, input.userId);
    const reservation = reservationsOf(row).find((candidate) => candidate.pageId.equals(input.pageId)) ?? null;
    return Object.freeze({
      generation: row?.generation ?? 0,
      reservation: reservation ? Object.freeze({ ...reservation }) : null,
      claimed: (row?.claims ?? []).some((claim) => claim.pageId.equals(input.pageId)),
    });
  });
}

const CLAIMANT_PAGE_MAX = 100;

/**
 * The actors whose claims or reservations name a Page, in `userId` order from the primary, one bounded page at a
 * time (at most 100). `nextAfter` is the cursor of the next page, or null at the end.
 */
export async function findUserIdsWithPageClaimPrimary(
  crowi: Crowi,
  pageId: Types.ObjectId,
  options: { after?: Types.ObjectId | null; limit?: number } = {},
): Promise<Readonly<{ items: readonly Types.ObjectId[]; nextAfter: Types.ObjectId | null }>> {
  const limit = Math.min(Math.max(options.limit ?? CLAIMANT_PAGE_MAX, 1), CLAIMANT_PAGE_MAX);
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { $or: [{ 'claims.pageId': pageId }, { 'claimReservations.pageId': pageId }] };
    if (options.after) filter.userId = { $gt: options.after };
    const rows = (await compileUserAuthorizationState(crowi)
      .collection.find(filter, { projection: { userId: 1 }, sort: { userId: 1 }, limit: limit + 1, readPreference: 'primary' })
      .toArray()) as unknown as { userId: Types.ObjectId }[];
    const items = rows.slice(0, limit).map((row) => row.userId);
    return Object.freeze({ items: Object.freeze(items), nextAfter: rows.length > limit ? items[items.length - 1] : null });
  });
}

/**
 * {@link findUserIdsWithPageClaimPrimary} over many Pages in one bounded read: each actor comes with which of the
 * given Pages it holds a claim or a reservation on.
 */
export async function findPageClaimHoldersPrimary(
  crowi: Crowi,
  pageIds: readonly Types.ObjectId[],
  options: { after?: Types.ObjectId | null } = {},
): Promise<Readonly<{ items: readonly { userId: Types.ObjectId; pageIds: readonly Types.ObjectId[] }[]; nextAfter: Types.ObjectId | null }>> {
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { $or: [{ 'claims.pageId': { $in: [...pageIds] } }, { 'claimReservations.pageId': { $in: [...pageIds] } }] };
    if (options.after) filter.userId = { $gt: options.after };
    const rows = (await compileUserAuthorizationState(crowi)
      .collection.find(filter, {
        projection: { userId: 1, 'claims.pageId': 1, 'claimReservations.pageId': 1 },
        sort: { userId: 1 },
        limit: CLAIMANT_PAGE_MAX + 1,
        readPreference: 'primary',
      })
      .toArray()) as unknown as { userId: Types.ObjectId; claims?: { pageId: Types.ObjectId }[]; claimReservations?: { pageId: Types.ObjectId }[] }[];
    const wanted = new Set(pageIds.map(String));
    const items = rows.slice(0, CLAIMANT_PAGE_MAX).map((row) => {
      const held = new Map<string, Types.ObjectId>();
      for (const { pageId } of [...(row.claims ?? []), ...(row.claimReservations ?? [])]) {
        if (wanted.has(String(pageId))) held.set(String(pageId), pageId);
      }
      return { userId: row.userId, pageIds: [...held.values()] };
    });
    return Object.freeze({ items: Object.freeze(items), nextAfter: rows.length > CLAIMANT_PAGE_MAX ? items[items.length - 1].userId : null });
  });
}

const CLAIMED_PAGE_PAGE_MAX = 512;

/**
 * Every Page some actor holds a claim on, `pageId`-ascending with an exclusive cursor, from the primary and from the
 * authoritative claim sets (never the relation rows, which can lag).
 */
export async function listClaimedPageIdsPrimary(
  crowi: Crowi,
  options: { after?: Types.ObjectId | null } = {},
): Promise<Readonly<{ items: readonly Types.ObjectId[]; next: Types.ObjectId | null }>> {
  return guarded(MODULE, async () => {
    const after = options.after;
    const rows = (await compileUserAuthorizationState(crowi)
      .collection.aggregate(
        [
          { $match: { 'claims.pageId': after ? { $gt: after } : { $exists: true } } },
          { $unwind: '$claims' },
          ...(after ? [{ $match: { 'claims.pageId': { $gt: after } } }] : []),
          { $group: { _id: '$claims.pageId' } },
          { $sort: { _id: 1 } },
          { $limit: CLAIMED_PAGE_PAGE_MAX + 1 },
        ],
        { readPreference: 'primary' },
      )
      .toArray()) as { _id: Types.ObjectId }[];
    const items = rows.slice(0, CLAIMED_PAGE_PAGE_MAX).map((row) => row._id);
    return Object.freeze({ items: Object.freeze(items), next: rows.length > CLAIMED_PAGE_PAGE_MAX ? items[items.length - 1] : null });
  });
}

/**
 * The actors holding a confirmed claim (never only a reservation) on any of the Pages, in `userId` order from the
 * primary, at most `limit` (1..100) per call and bounded by `budget`. `next` is the cursor of the following call.
 */
export async function captureConfirmedLinkClaimantIds(
  crowi: Crowi,
  input: { pageIds: readonly Types.ObjectId[]; after: Types.ObjectId | null; limit: number; budget: AuthorizationReadBudget },
): Promise<{ items: Types.ObjectId[]; next: Types.ObjectId | null }> {
  if (input.pageIds.length === 0) return { items: [], next: null };
  const limit = Math.min(Math.max(input.limit, 1), CLAIMANT_PAGE_MAX);
  const maxTimeMS = readBudgetMaxTimeMs(input.budget);
  return guarded(
    MODULE,
    async () => {
      const filter: Record<string, unknown> = { 'claims.pageId': { $in: [...input.pageIds] } };
      if (input.after) filter.userId = { $gt: input.after };
      const rows = (await compileUserAuthorizationState(crowi)
        .collection.find(filter, { projection: { _id: 0, userId: 1 }, sort: { userId: 1 }, limit: limit + 1, maxTimeMS, readPreference: 'primary' })
        .toArray()) as unknown as { userId: Types.ObjectId }[];
      const items = rows.slice(0, limit).map((row) => row.userId);
      return { items, next: rows.length > limit ? items[items.length - 1] : null };
    },
    input.budget,
  );
}

/** How many actors hold a claim on the Page (a reservation alone is not a claim), from the primary. */
export async function countUsersWithPageClaimPrimary(crowi: Crowi, pageId: Types.ObjectId): Promise<number> {
  return guarded(MODULE, () => compileUserAuthorizationState(crowi).collection.countDocuments({ 'claims.pageId': pageId }, { readPreference: 'primary' }));
}

/**
 * Re-derive both relation views of one actor from its CURRENT authoritative snapshot. A crash between
 * an actor CAS and its relation write can leave the replay `stale` once the other set has advanced the
 * generation; this is how such an operation still completes — every row below the snapshot's generation
 * is moved to it, and rows at or above it are left alone.
 */
export async function reconcileActorRelations(crowi: Crowi, userId: Types.ObjectId): Promise<{ generation: number; roleRows: number; claimRows: number }> {
  const snapshot = await readUserAuthorizationState(crowi, userId);
  const authoritative = Object.freeze({ ...snapshot, [RUNTIME_BRANDS.authoritativeActorSnapshot]: true }) as unknown as AuthoritativeActorSnapshot;
  const roles = await reconcileRoleMembershipsForUser(crowi, authoritative);
  const claims = await reconcilePageLinkClaimsForUser(crowi, authoritative);
  return { generation: snapshot.generation, roleRows: roles.upserted + roles.tombstoned, claimRows: claims.upserted + claims.tombstoned };
}

const STATE_SCAN_MAX = 100;

/**
 * Every actor state, from the primary in `userId` order with an exclusive cursor: the actor id, the validated snapshot
 * and how many claim reservations it holds. Read-only; the private Model never leaves this module.
 */
export async function scanUserAuthorizationStates(
  crowi: Crowi,
  input: { after?: Types.ObjectId | null; limit?: number } = {},
): Promise<{ items: readonly Readonly<{ snapshot: UserAuthorizationSnapshot; claimReservations: number }>[]; next: Types.ObjectId | null }> {
  const limit = Math.min(Math.max(input.limit ?? STATE_SCAN_MAX, 1), STATE_SCAN_MAX);
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = input.after ? { userId: { $gt: input.after } } : {};
    const rows = await compileUserAuthorizationState(crowi)
      .find(filter)
      .sort({ userId: 1 })
      .limit(limit + 1)
      .read('primary')
      .lean<(StateFields & { _id: Types.ObjectId })[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1].userId : null;
    return Object.freeze({
      items: Object.freeze(page.map((row) => Object.freeze({ snapshot: snapshotFromRow(row.userId, row), claimReservations: reservationsOf(row).length }))),
      next,
    });
  });
}

/**
 * The actor snapshots of 1 to `STATE_SCAN_MAX` distinct users in one primary read, in the order of `userIds`.
 * A user with no row reads as generation 0 with empty sets, as `readUserAuthorizationState` does.
 */
export async function readUserAuthorizationStatesByIds(
  crowi: Crowi,
  userIds: readonly Types.ObjectId[],
  budget?: AuthorizationReadBudget,
): Promise<readonly UserAuthorizationSnapshot[]> {
  if (userIds.length < 1 || userIds.length > STATE_SCAN_MAX) throw new AuthorizationModelValidationError(MODULE, 'user id count out of range');
  if (new Set(userIds.map(hex)).size !== userIds.length) throw new AuthorizationModelValidationError(MODULE, 'duplicate user id');
  return guarded(
    MODULE,
    async () => {
      const rows = await applyReadBudget(
        compileUserAuthorizationState(crowi)
          .find({ userId: { $in: [...userIds] } })
          .limit(userIds.length)
          .read('primary'),
        budget,
      )
        .lean<(StateFields & { _id: Types.ObjectId })[]>()
        .exec();
      const byUser = new Map(rows.map((row) => [hex(row.userId), row]));
      return Object.freeze(userIds.map((userId) => snapshotFromRow(userId, byUser.get(hex(userId)) ?? null)));
    },
    budget,
  );
}

/** How many claim reservations one actor holds, from the primary. */
export async function countClaimReservationsPrimary(crowi: Crowi, userId: Types.ObjectId): Promise<number> {
  return guarded(MODULE, async () => reservationsOf(await readRow(crowi, userId)).length);
}
