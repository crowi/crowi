import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, isObjectId } from './authorization-model-support';

const MODULE = 'pointer-operation-gate';

/**
 * The one gate every pointer-moving topology operation passes through (O-1): a single row
 * `{ _id: 'global', epoch, operationId }`. A topology takes it from `{ epoch: E, operationId: null }` to
 * `{ epoch: E + 1, operationId: O }` with one compare-and-set and hands it back from exactly that owner and epoch
 * to `{ epoch: E + 2, operationId: null }`. The epoch only ever moves forward, so a holder that lost the gate can
 * never release a later holder's gate, and a creation that captured an empty epoch can tell that a topology ran in
 * between. There is no lease here and no timeout: who drives an operation is decided by its own operation lease, and
 * the gate is never handed to another operation by the passage of time.
 */

const ROW_ID = 'global';

interface GateFields {
  _id: string;
  epoch: number;
  operationId: Types.ObjectId | null;
}

const gateSchema = new Schema<GateFields>(
  {
    _id: { type: String, required: true },
    epoch: { type: Number, required: true },
    operationId: { type: Schema.Types.ObjectId, default: null },
  },
  { autoIndex: false, autoCreate: false, versionKey: false },
);

let compiled: Model<GateFields> | undefined;

function compilePointerOperationGate(_crowi: Crowi) {
  compiled ??= model('PointerOperationGate', gateSchema) as unknown as Model<GateFields>;
  return compiled;
}

export type PointerOperationGateState = Readonly<{ epoch: number; operationId: Types.ObjectId | null }>;

export async function ensurePointerOperationGateIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compilePointerOperationGate(crowi), []);
}

async function ensureGateRow(crowi: Crowi): Promise<void> {
  await guarded(MODULE, async () => {
    try {
      await compilePointerOperationGate(crowi)
        .updateOne({ _id: ROW_ID }, { $setOnInsert: { epoch: 0, operationId: null } }, { upsert: true })
        .exec();
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
  });
}

/** The gate as the primary holds it now. A missing row is the empty gate at epoch 0. */
export async function readPointerOperationGate(crowi: Crowi): Promise<PointerOperationGateState> {
  return guarded(MODULE, async () => {
    const row = await compilePointerOperationGate(crowi).findOne({ _id: ROW_ID }).read('primary').lean<GateFields | null>().exec();
    if (!row) return Object.freeze({ epoch: 0, operationId: null });
    return Object.freeze({ epoch: typeof row.epoch === 'number' ? row.epoch : 0, operationId: isObjectId(row.operationId) ? row.operationId : null });
  });
}

/** `readPointerOperationGate` for a data import: a damaged row is refused instead of read as the empty gate. */
export async function readImportPointerGate(crowi: Crowi): Promise<PointerOperationGateState> {
  return guarded(MODULE, async () => {
    const row = await compilePointerOperationGate(crowi)
      .findOne({ _id: ROW_ID })
      .read('primary')
      .lean<{ epoch?: unknown; operationId?: unknown } | null>()
      .exec();
    if (!row) return Object.freeze({ epoch: 0, operationId: null });
    const { epoch, operationId } = row;
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0 || !(operationId === null || isObjectId(operationId))) {
      throw new AuthorizationModelValidationError(MODULE, 'stored gate row is malformed');
    }
    return Object.freeze({ epoch, operationId });
  });
}

export type AcquirePointerOperationGateResult =
  | { kind: 'acquired'; epoch: number; replay: boolean }
  | { kind: 'busy'; heldBy: Types.ObjectId | null; epoch: number };

/**
 * Take the gate for `operationId`, but only from the empty state at the epoch the caller read. A gate this operation
 * already holds is a replay of its own acquisition. Anything else — another holder, or an epoch that moved — is
 * `busy`, and nothing is written.
 */
export async function acquirePointerOperationGate(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; expectedEpoch?: number },
): Promise<AcquirePointerOperationGateResult> {
  await ensureGateRow(crowi);
  const current = await readPointerOperationGate(crowi);
  if (current.operationId?.equals(input.operationId)) return { kind: 'acquired', epoch: current.epoch, replay: true };
  if (current.operationId !== null) return { kind: 'busy', heldBy: current.operationId, epoch: current.epoch };
  const epoch = input.expectedEpoch ?? current.epoch;
  const result = await guarded(MODULE, async () =>
    compilePointerOperationGate(crowi)
      .updateOne({ _id: ROW_ID, epoch, operationId: null }, { $set: { epoch: epoch + 1, operationId: input.operationId } })
      .exec(),
  );
  if (result.matchedCount === 1) return { kind: 'acquired', epoch: epoch + 1, replay: false };
  const after = await readPointerOperationGate(crowi);
  if (after.operationId?.equals(input.operationId)) return { kind: 'acquired', epoch: after.epoch, replay: true };
  return { kind: 'busy', heldBy: after.operationId, epoch: after.epoch };
}

export type ReleasePointerOperationGateResult = { kind: 'released'; epoch: number } | { kind: 'not-held' };

/**
 * Hand the gate back. Only the holder at the epoch it acquired can: the compare-and-set names both, so a release
 * from an operation that no longer holds the gate (or holds a later epoch of it) matches nothing and never clears
 * another operation's gate. A gate this operation already released reads as `not-held`.
 */
export async function releasePointerOperationGate(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; epoch: number },
): Promise<ReleasePointerOperationGateResult> {
  const result = await guarded(MODULE, async () =>
    compilePointerOperationGate(crowi)
      .updateOne({ _id: ROW_ID, epoch: input.epoch, operationId: input.operationId }, { $set: { epoch: input.epoch + 1, operationId: null } })
      .exec(),
  );
  return result.matchedCount === 1 ? { kind: 'released', epoch: input.epoch + 1 } : { kind: 'not-held' };
}
