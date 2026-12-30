import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  assertRuntimeBrand,
  ensureCollectionAndIndexes,
  guarded,
  type RelationWriteResult,
  RUNTIME_BRANDS,
  reconcileRelationRows,
  resolveLimit,
  writeRelationRow,
} from './authorization-model-support';
import type { AcceptedActorCas, AuthoritativeActorSnapshot } from './user-authorization-state';

const MODULE = 'role-membership';

const MEMBERSHIP_PAGE_LIMIT = 100;
const MEMBERSHIP_PAGE_MAX = 500;

interface MembershipFields {
  roleId: Types.ObjectId;
  userId: Types.ObjectId;
  present: boolean;
  actorGeneration: number;
  createdAt: Date;
}

const membershipSchema = new Schema<MembershipFields>(
  {
    roleId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    present: { type: Boolean, required: true },
    actorGeneration: { type: Number, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false },
);
membershipSchema.index({ roleId: 1, userId: 1 }, { unique: true });
membershipSchema.index({ userId: 1, roleId: 1 });

let compiled: Model<MembershipFields> | undefined;

function compileRoleMembership(_crowi: Crowi) {
  compiled ??= model('RoleMembership', membershipSchema) as unknown as Model<MembershipFields>;
  return compiled;
}

export async function ensureRoleMembershipIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileRoleMembership(crowi), [
    { key: { roleId: 1, userId: 1 }, unique: true },
    { key: { userId: 1, roleId: 1 }, unique: false },
  ]);
}

async function writeMembership(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; accepted: AcceptedActorCas; createdAt?: Date },
  present: boolean,
): Promise<RelationWriteResult> {
  assertRuntimeBrand(MODULE, input?.accepted, RUNTIME_BRANDS.acceptedActorCas, 'accepted actor capability');
  const { roleId, accepted } = input;
  // The capability binds the exact set that was accepted: a Role CAS for one Role, or the claims set, cannot vouch for this pair.
  const inTarget = accepted.kind === 'roleIds' && accepted.target.some((id) => id.equals(roleId));
  if (accepted.kind !== 'roleIds' || inTarget !== present) return { kind: 'rejected', reason: 'capability-mismatch' };

  return guarded(MODULE, async () => {
    const collection = compileRoleMembership(crowi).collection;
    const kind = await writeRelationRow(
      collection,
      { first: ['roleId', roleId], userId: accepted.userId },
      { present, generation: accepted.generation, createdAt: input.createdAt },
    );
    return { kind };
  });
}

/** Materialize `present: true` for a pair the actor CAS accepted into the Role set. `createdAt` stamps only a new row. */
export async function addRoleMembership(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; accepted: AcceptedActorCas; createdAt?: Date },
): Promise<RelationWriteResult> {
  return writeMembership(crowi, input, true);
}

/** Materialize the `present: false` tombstone for a pair the actor CAS accepted out of the Role set. The row is never deleted. */
export async function removeRoleMembership(crowi: Crowi, input: { roleId: Types.ObjectId; accepted: AcceptedActorCas }): Promise<RelationWriteResult> {
  return writeMembership(crowi, input, false);
}

/**
 * Bring every membership row of one actor to the authoritative snapshot: pairs in the snapshot become
 * present, present rows not in it become tombstones — both only over rows older than the snapshot's
 * generation, so a row already at or above it is never rewritten.
 */
export async function reconcileRoleMembershipsForUser(crowi: Crowi, snapshot: AuthoritativeActorSnapshot): Promise<{ upserted: number; tombstoned: number }> {
  assertRuntimeBrand(MODULE, snapshot, RUNTIME_BRANDS.authoritativeActorSnapshot, 'authoritative actor snapshot');
  return guarded(MODULE, async () => {
    const Membership = compileRoleMembership(crowi);
    return reconcileRelationRows(Membership.collection, {
      firstField: 'roleId',
      userId: snapshot.userId,
      generation: snapshot.generation,
      wanted: snapshot.roleIds,
      listPresent: async () =>
        (await Membership.find({ userId: snapshot.userId, present: true }).read('primary').lean<MembershipFields[]>().exec()).map((row) => row.roleId),
    });
  });
}

/** Present members of a Role, `userId`-ascending with an exclusive cursor. A non-authoritative admin view: default read preference. */
export async function readRoleMemberships(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; after?: Types.ObjectId; limit?: number },
): Promise<{ items: readonly Readonly<{ userId: Types.ObjectId; actorGeneration: number }>[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: MEMBERSHIP_PAGE_LIMIT, max: MEMBERSHIP_PAGE_MAX });
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { roleId: input.roleId, present: true };
    if (input.after) filter.userId = { $gt: input.after };
    const rows = await compileRoleMembership(crowi)
      .find(filter)
      .select('userId actorGeneration')
      .sort({ userId: 1 })
      .limit(limit + 1)
      .lean<{ userId: Types.ObjectId; actorGeneration: number }[]>()
      .exec();
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? page[page.length - 1].userId : null;
    return Object.freeze({
      items: Object.freeze(page.map((row) => Object.freeze({ userId: row.userId, actorGeneration: row.actorGeneration }))),
      next,
    });
  });
}

/** One pair's row from the primary, or `null`; the data import judges a planned membership against it. */
export async function readImportRoleMembership(
  crowi: Crowi,
  input: { roleId: Types.ObjectId; userId: Types.ObjectId },
): Promise<Readonly<{ present: boolean; actorGeneration: number; createdAt: Date }> | null> {
  return guarded(MODULE, async () => {
    const row = await compileRoleMembership(crowi)
      .findOne({ roleId: input.roleId, userId: input.userId })
      .read('primary')
      .lean<MembershipFields | null>()
      .exec();
    return row ? Object.freeze({ present: row.present, actorGeneration: row.actorGeneration, createdAt: row.createdAt }) : null;
  });
}

/** Every relation row between these accounts and these Roles, from the primary, in one read. */
export async function readImportRoleMemberships(
  crowi: Crowi,
  input: { userIds: readonly Types.ObjectId[]; roleIds: readonly Types.ObjectId[] },
): Promise<readonly Readonly<{ roleId: Types.ObjectId; userId: Types.ObjectId; present: boolean; actorGeneration: number }>[]> {
  if (input.userIds.length === 0 || input.roleIds.length === 0) return [];
  return guarded(MODULE, async () =>
    compileRoleMembership(crowi)
      .find({ userId: { $in: [...input.userIds] }, roleId: { $in: [...input.roleIds] } })
      .select('roleId userId present actorGeneration')
      .read('primary')
      .lean<MembershipFields[]>()
      .exec(),
  );
}

/** Display-only member count over present rows; never an input to an authorization decision. */
export async function countRoleMemberships(crowi: Crowi, roleId: Types.ObjectId): Promise<number> {
  return guarded(MODULE, async () => compileRoleMembership(crowi).countDocuments({ roleId, present: true }).exec());
}
