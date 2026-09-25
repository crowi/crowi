import { type Model, model, Schema, type Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { computeActionableManagers } from 'src/service/page-access/policy-bindings';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { ensureCollectionAndIndexes, guarded, RUNTIME_BRANDS, sameStringList, sha256Hex } from './authorization-model-support';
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

interface StateFields {
  userId: Types.ObjectId;
  generation: number;
  roleIds: Types.ObjectId[];
  claims: { pageId: Types.ObjectId }[];
  createdAt: Date;
}

const stateSchema = new Schema<StateFields>(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    generation: { type: Number, required: true },
    roleIds: { type: [Schema.Types.ObjectId], default: [] },
    claims: { type: [new Schema({ pageId: { type: Schema.Types.ObjectId, required: true } }, { _id: false })], default: [] },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
stateSchema.index({ userId: 1 }, { unique: true });
stateSchema.index({ roleIds: 1 });
stateSchema.index({ 'claims.pageId': 1 });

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
  | { kind: 'add-only'; userId: Types.ObjectId; expectedGeneration: number; next: readonly Types.ObjectId[] }
  | {
      kind: 'remove';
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

async function readRow(crowi: Crowi, userId: Types.ObjectId) {
  return compileUserAuthorizationState(crowi).findOne({ userId }).read('primary').lean<(StateFields & { _id: Types.ObjectId }) | null>().exec();
}

/** The actor's authoritative snapshot from the primary; a missing row reads as generation 0 with empty sets. */
export async function readUserAuthorizationState(crowi: Crowi, userId: Types.ObjectId): Promise<UserAuthorizationSnapshot> {
  return guarded(MODULE, async () => snapshotFromRow(userId, await readRow(crowi, userId)));
}

/** Whether any actor snapshot still lists `roleId`: the primary-pinned blocker behind Role deactivation. */
export async function hasRoleMembersPrimary(crowi: Crowi, roleId: Types.ObjectId): Promise<boolean> {
  return guarded(MODULE, async () => (await compileUserAuthorizationState(crowi).exists({ roleIds: roleId }).read('primary')) != null);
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

/** The actor-state CAS both set kinds share; `next` is the canonical (unique, sorted) target set. */
async function casSet(
  crowi: Crowi,
  kind: SetKind,
  userId: Types.ObjectId,
  expectedGeneration: number,
  next: readonly Types.ObjectId[],
): Promise<ActorCasResult> {
  const State = compileUserAuthorizationState(crowi);
  const stored = kind === 'roleIds' ? next : next.map((pageId) => ({ pageId }));
  const nextHex = next.map(hex);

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

  // Primary re-read after a lost race: the same next set at exactly the next generation is a replay
  // of this very change; anything else is a stale caller.
  const classifyAfterMiss = async (expectedNext: number): Promise<ActorCasResult> => {
    const row = await readRow(crowi, userId);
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
        createdAt: new Date(),
      });
      return accepted(1);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      return classifyAfterMiss(1);
    }
  }

  const result = await State.updateOne({ userId, generation: expectedGeneration }, { $set: { [kind]: stored, generation: expectedGeneration + 1 } });
  if (result.matchedCount === 1) return accepted(expectedGeneration + 1);
  return classifyAfterMiss(expectedGeneration + 1);
}

/**
 * Compare-and-set the actor's Role set together with its generation in one write. `add-only` may
 * only grow the set; `remove` drops exactly one Role and is gated on the manager-loss assessment,
 * with a matching destructive confirmation required whenever it would leave a policy without an
 * actionable manager. The sole way an accepted change reaches the relation rows is the returned
 * capability.
 */
export async function compareAndSetRoleIds(crowi: Crowi, input: RoleIdsCasInput): Promise<ActorCasResult> {
  return guarded(MODULE, async () => {
    if (input.kind === 'add-only') {
      const next = sortedUnique(input.next);
      if (next.length > MAX_ROLES_PER_USER) return { kind: 'rejected', reason: 'role-limit-exceeded' };
      const current = await readRow(crowi, input.userId);
      if (current && current.generation === input.expectedGeneration) {
        const nextHex = new Set(next.map(hex));
        if (!current.roleIds.every((id) => nextHex.has(hex(id)))) return { kind: 'rejected', reason: 'not-a-superset' };
      }
      return casSet(crowi, 'roleIds', input.userId, input.expectedGeneration, next);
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
      // The removal's own replay: exactly one generation on, with the Role gone. A removal has no fixed
      // target set to compare (it is derived from the row it read), so this is the strongest check there is.
      if (current && current.generation === input.expectedGeneration + 1 && !current.roleIds.some((id) => id.equals(input.roleId))) {
        return { kind: 'accepted', accepted: mintAccepted(input.userId, current.generation, 'roleIds', sortedUnique(current.roleIds)) };
      }
      return { kind: 'stale', generation: current?.generation ?? 0 };
    }
    if (!current || !current.roleIds.some((id) => id.equals(input.roleId))) return { kind: 'rejected', reason: 'not-a-member' };
    const next = sortedUnique(current.roleIds.filter((id) => !id.equals(input.roleId)));
    return casSet(crowi, 'roleIds', input.userId, input.expectedGeneration, next);
  });
}

/** Compare-and-set the actor's exact-Page claim set with its generation. Claims grant no MANAGE, so no assessment applies. */
export async function compareAndSetClaims(
  crowi: Crowi,
  input: { userId: Types.ObjectId; expectedGeneration: number; next: readonly { pageId: Types.ObjectId }[] },
): Promise<ActorCasResult> {
  return guarded(MODULE, async () => {
    const next = sortedUnique(input.next.map((claim) => claim.pageId));
    if (next.length > MAX_CLAIMS_PER_USER) return { kind: 'rejected', reason: 'claim-limit-exceeded' };
    return casSet(crowi, 'claims', input.userId, input.expectedGeneration, next);
  });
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
