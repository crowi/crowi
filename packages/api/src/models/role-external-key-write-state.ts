import type { Model } from 'mongoose';
import { model, Schema, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, isObjectId } from './authorization-model-support';
import { readAuthorizationOperationPrimary } from './authorization-operation';

const MODULE = 'role-external-key-write-state';

/**
 * The private record of administrative writes to one external-key pair. The public `RoleExternalKey`
 * row is only the current mapping, and anything may have written or removed it; this record is what
 * proves that a given operation issued a given insert, delete or label update and saw it take effect.
 *
 * One record per pair. An operation reserves it, fixes the row it expects (`issuing`) before it issues
 * the one raw command it is allowed, and stores the outcome (`applied` / `not-applied`) with the same
 * owner compare-and-set. A crash between the raw command and that store leaves `issuing`: the outcome is
 * then unknown, and it is never issued again or guessed at.
 */

export const EXTERNAL_KEY_ACTIONS = ['external-key.set', 'external-key.unset', 'external-key.label'] as const;
export type ExternalKeyAction = (typeof EXTERNAL_KEY_ACTIONS)[number];

type WritePhase = 'reserved' | 'issuing' | 'applied' | 'not-applied';

interface WriteStateFields {
  provider: string;
  externalId: string;
  roleId: Types.ObjectId;
  action: ExternalKeyAction;
  operationId: Types.ObjectId;
  phase: WritePhase;
  expectedRowId: Types.ObjectId | null;
  newRowId?: Types.ObjectId | null;
  result?: Record<string, unknown> | null;
  code?: 'external-key-taken' | 'external-key-stale' | null;
  createdAt: Date;
}

type WriteStateRow = WriteStateFields & { _id: Types.ObjectId };

const writeStateSchema = new Schema<WriteStateFields>(
  {
    provider: { type: String, required: true },
    externalId: { type: String, required: true },
    roleId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, enum: EXTERNAL_KEY_ACTIONS, required: true },
    operationId: { type: Schema.Types.ObjectId, required: true },
    phase: { type: String, enum: ['reserved', 'issuing', 'applied', 'not-applied'], required: true },
    expectedRowId: { type: Schema.Types.ObjectId, default: null },
    newRowId: { type: Schema.Types.ObjectId, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    code: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { autoIndex: false, autoCreate: false, minimize: false },
);
writeStateSchema.index({ provider: 1, externalId: 1 }, { unique: true });

let compiled: Model<WriteStateFields> | undefined;

function compileRoleExternalKeyWriteState(_crowi: Crowi) {
  compiled ??= model('RoleExternalKeyWriteState', writeStateSchema) as unknown as Model<WriteStateFields>;
  return compiled;
}

export async function ensureRoleExternalKeyWriteStateIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileRoleExternalKeyWriteState(crowi), [{ key: { provider: 1, externalId: 1 }, unique: true }]);
}

export type ExternalKeyPair = { provider: string; externalId: string };

/**
 * What a successful write reports: the pair, its Role, and whether the mapping now exists. `label` is the
 * label the mapping now has (`null` for none); a result without the key (an unset) says nothing about it.
 */
export type ExternalKeyWriteResult = { provider: string; externalId: string; roleId: string; present: boolean; label?: string | null };

const assertPair = (pair: ExternalKeyPair): void => {
  if (typeof pair?.provider !== 'string' || typeof pair.externalId !== 'string')
    throw new AuthorizationModelValidationError(MODULE, 'pair must be two strings');
};

const assertIds = (...ids: unknown[]): void => {
  if (!ids.every(isObjectId)) throw new AuthorizationModelValidationError(MODULE, 'ids must be ObjectIds');
};

async function readRecord(crowi: Crowi, pair: ExternalKeyPair): Promise<WriteStateRow | null> {
  return compileRoleExternalKeyWriteState(crowi)
    .findOne({ provider: pair.provider, externalId: pair.externalId })
    .read('primary')
    .lean<WriteStateRow | null>()
    .exec();
}

async function holderIsTerminal(crowi: Crowi, operationId: unknown): Promise<boolean> {
  if (!isObjectId(operationId)) return false;
  const holder = await readAuthorizationOperationPrimary(crowi, operationId);
  return holder !== null && holder.state !== 'pending';
}

/**
 * Reserve the pair for `operationId`. A previous record can be replaced only once its operation is known
 * to be finished; the replacement is a compare-and-set on that operation id. Resuming an operation that
 * already holds the pair (in any phase) is `reserved` again.
 */
export async function reserveRoleExternalKeyWrite(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; roleId: Types.ObjectId; pair: ExternalKeyPair; action: ExternalKeyAction },
): Promise<'reserved' | 'busy'> {
  assertPair(input.pair);
  assertIds(input.operationId, input.roleId);
  return guarded(MODULE, async () => {
    const State = compileRoleExternalKeyWriteState(crowi);
    const fresh = {
      provider: input.pair.provider,
      externalId: input.pair.externalId,
      roleId: input.roleId,
      action: input.action,
      operationId: input.operationId,
      phase: 'reserved' as const,
      expectedRowId: null,
      newRowId: input.action === 'external-key.set' ? new Types.ObjectId() : null,
      result: null,
      code: null,
      createdAt: new Date(),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const record = await readRecord(crowi, input.pair);
      if (!record) {
        try {
          await State.collection.insertOne({ ...fresh });
          return 'reserved';
        } catch (err) {
          if (!isDuplicateKeyError(err)) throw err;
          continue;
        }
      }
      if (isObjectId(record.operationId) && record.operationId.equals(input.operationId)) return 'reserved';
      if (!(await holderIsTerminal(crowi, record.operationId))) return 'busy';
      const replaced = await State.collection.replaceOne(
        { provider: input.pair.provider, externalId: input.pair.externalId, operationId: record.operationId },
        { ...fresh },
      );
      if (replaced.matchedCount === 1) return 'reserved';
    }
    return 'busy';
  });
}

/** Give back a reservation this operation took and never issued a command under. */
export async function releaseRoleExternalKeyReservation(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; pair: ExternalKeyPair },
): Promise<'released' | 'not-held'> {
  assertPair(input.pair);
  return guarded(MODULE, async () => {
    const result = await compileRoleExternalKeyWriteState(crowi).deleteOne({
      provider: input.pair.provider,
      externalId: input.pair.externalId,
      operationId: input.operationId,
      phase: 'reserved',
    });
    return result.deletedCount === 1 ? 'released' : 'not-held';
  });
}

export type ApplyRoleExternalKeyWriteResult =
  | { kind: 'applied'; result: ExternalKeyWriteResult }
  | { kind: 'taken' }
  | { kind: 'stale' }
  | { kind: 'uncertain' }
  | { kind: 'not-reserved' };

const toResult = (record: Pick<WriteStateRow, 'result'>): ExternalKeyWriteResult | null => {
  const result = record.result;
  if (!result || typeof result.provider !== 'string' || typeof result.externalId !== 'string' || typeof result.roleId !== 'string') return null;
  if (typeof result.present !== 'boolean') return null;
  const base = { provider: result.provider, externalId: result.externalId, roleId: result.roleId, present: result.present };
  if (!('label' in result)) return base;
  return result.label === null || typeof result.label === 'string' ? { ...base, label: result.label } : null;
};

/**
 * Issue this operation's one raw command for the pair and store its outcome. A `set` inserts the pre-chosen
 * row id into an absent pair; an `unset` deletes exactly the row captured when the command was fixed; a
 * `label` changes the label of this Role's existing row. A mapping owned by another Role is `taken`; a `set`
 * of an existing mapping of this Role, an `unset` or `label` of a mapping already gone, and a `label` that is
 * already the stored one are `stale` — none is evidence that this operation did anything. A record left
 * `issuing` by a crash is `uncertain` and nothing is issued again.
 */
export async function applyRoleExternalKeyWrite(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; roleId: Types.ObjectId; pair: ExternalKeyPair; action: ExternalKeyAction; label?: string | null },
): Promise<ApplyRoleExternalKeyWriteResult> {
  assertPair(input.pair);
  assertIds(input.operationId, input.roleId);
  const { operationId, roleId, pair, action } = input;
  const label = input.label ?? null;
  return guarded(MODULE, async () => {
    const State = compileRoleExternalKeyWriteState(crowi);
    const Key = crowi.model('RoleExternalKey');
    const record = await readRecord(crowi, pair);
    if (!record || !isObjectId(record.operationId) || !record.operationId.equals(operationId)) return { kind: 'not-reserved' as const };
    if (!record.roleId.equals(roleId) || record.action !== action) return { kind: 'not-reserved' as const };
    if (record.phase === 'applied') {
      const stored = toResult(record);
      return stored ? { kind: 'applied' as const, result: stored } : { kind: 'uncertain' as const };
    }
    if (record.phase === 'not-applied') return record.code === 'external-key-taken' ? { kind: 'taken' as const } : { kind: 'stale' as const };
    if (record.phase === 'issuing') return { kind: 'uncertain' as const };

    const owner = { provider: pair.provider, externalId: pair.externalId, operationId };
    const settle = async (phase: 'applied' | 'not-applied', fields: Record<string, unknown>): Promise<boolean> => {
      const written = await State.updateOne({ ...owner, phase: 'issuing' }, { $set: { phase, ...fields } });
      return written.matchedCount === 1;
    };
    const refuse = async (code: 'external-key-taken' | 'external-key-stale'): Promise<ApplyRoleExternalKeyWriteResult> => {
      const written = await State.updateOne({ ...owner, phase: 'reserved' }, { $set: { phase: 'not-applied', code } });
      if (written.matchedCount !== 1) return { kind: 'not-reserved' };
      return code === 'external-key-taken' ? { kind: 'taken' } : { kind: 'stale' };
    };

    const current = await Key.findOne({ provider: pair.provider, externalId: pair.externalId })
      .read('primary')
      .lean<{ _id: Types.ObjectId; roleId: Types.ObjectId; label?: string | null } | null>()
      .exec();

    if (action === 'external-key.set') {
      if (current) return refuse(current.roleId.equals(roleId) ? 'external-key-stale' : 'external-key-taken');
      if (!isObjectId(record.newRowId)) return { kind: 'uncertain' as const };
      const fixed = await State.updateOne({ ...owner, phase: 'reserved' }, { $set: { phase: 'issuing', expectedRowId: null } });
      if (fixed.matchedCount !== 1) return { kind: 'not-reserved' as const };
      try {
        await Key.collection.insertOne({
          _id: record.newRowId,
          provider: pair.provider,
          externalId: pair.externalId,
          roleId,
          ...(label === null ? {} : { label }),
          createdAt: new Date(),
        });
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        const winner = await Key.findOne({ provider: pair.provider, externalId: pair.externalId })
          .read('primary')
          .lean<{ roleId: Types.ObjectId } | null>()
          .exec();
        const code = winner && !winner.roleId.equals(roleId) ? 'external-key-taken' : 'external-key-stale';
        if (!(await settle('not-applied', { code }))) return { kind: 'uncertain' as const };
        return code === 'external-key-taken' ? { kind: 'taken' as const } : { kind: 'stale' as const };
      }
      const result: ExternalKeyWriteResult = { provider: pair.provider, externalId: pair.externalId, roleId: roleId.toHexString(), present: true, label };
      if (!(await settle('applied', { result }))) return { kind: 'uncertain' as const };
      return { kind: 'applied' as const, result };
    }

    if (!current) return refuse('external-key-stale');
    if (!current.roleId.equals(roleId)) return refuse('external-key-taken');
    if (action === 'external-key.label' && (current.label ?? null) === label) return refuse('external-key-stale');
    const fixed = await State.updateOne({ ...owner, phase: 'reserved' }, { $set: { phase: 'issuing', expectedRowId: current._id } });
    if (fixed.matchedCount !== 1) return { kind: 'not-reserved' as const };
    const target = { _id: current._id, provider: pair.provider, externalId: pair.externalId, roleId };
    const relabel = action === 'external-key.label';
    const written = relabel
      ? (await Key.updateOne(target, label === null ? { $unset: { label: 1 } } : { $set: { label } })).matchedCount
      : (await Key.deleteOne(target)).deletedCount;
    if (written !== 1) {
      if (!(await settle('not-applied', { code: 'external-key-stale' }))) return { kind: 'uncertain' as const };
      return { kind: 'stale' as const };
    }
    const result: ExternalKeyWriteResult = {
      provider: pair.provider,
      externalId: pair.externalId,
      roleId: roleId.toHexString(),
      present: relabel,
      ...(relabel ? { label } : {}),
    };
    if (!(await settle('applied', { result }))) return { kind: 'uncertain' as const };
    return { kind: 'applied' as const, result };
  });
}

export type RoleExternalKeyWriteEvidence =
  | { kind: 'absent' }
  | { kind: 'reserved' }
  | { kind: 'issuing' }
  | { kind: 'applied'; result: ExternalKeyWriteResult }
  | { kind: 'not-applied'; code: 'external-key-taken' | 'external-key-stale' }
  | { kind: 'foreign' }
  | { kind: 'corrupt' };

/** This operation's own record for the pair, from the primary; another operation's record is `foreign`. */
export async function readRoleExternalKeyWriteEvidence(
  crowi: Crowi,
  input: { pair: ExternalKeyPair; operationId: Types.ObjectId },
): Promise<RoleExternalKeyWriteEvidence> {
  assertPair(input.pair);
  return guarded(MODULE, async () => {
    const record = await readRecord(crowi, input.pair);
    if (!record) return { kind: 'absent' as const };
    if (!isObjectId(record.operationId)) return { kind: 'corrupt' as const };
    if (!record.operationId.equals(input.operationId)) return { kind: 'foreign' as const };
    switch (record.phase) {
      case 'reserved':
        return { kind: 'reserved' as const };
      case 'issuing':
        return { kind: 'issuing' as const };
      case 'applied': {
        const result = toResult(record);
        return result ? { kind: 'applied' as const, result } : { kind: 'corrupt' as const };
      }
      case 'not-applied':
        return { kind: 'not-applied' as const, code: record.code === 'external-key-taken' ? 'external-key-taken' : 'external-key-stale' };
      default:
        return { kind: 'corrupt' as const };
    }
  });
}
