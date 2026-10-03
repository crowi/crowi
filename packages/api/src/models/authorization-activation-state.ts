import type { Model } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { type ActivationArm, ARM_ORDER } from 'src/service/page-access/model-authority-readiness';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { AuthorizationModelError, AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, isRecord } from './authorization-model-support';

const MODULE = 'authorization-activation-state';

/**
 * Which write-protection arms are switched on, as one durable row. Arms only ever go from false to true, through
 * the activation migrations an operator applies while every API replica is stopped, so a replica may read the row
 * once at boot and keep that value for its whole lifetime.
 *
 * The same row carries a `cutover` sub-document whose meaning belongs to the migration-and-cutover leaf: this
 * module never initializes, reads out or rewrites it, and every arm write is a field-level `$set` that leaves it be.
 */

const ROW_ID = 'global';

interface ActivationFields {
  _id: string;
  arms: Record<string, unknown>;
  cutover?: unknown;
}

const activationSchema = new Schema<ActivationFields>(
  {
    _id: { type: String, required: true },
    arms: { type: Schema.Types.Mixed, required: true },
    cutover: { type: Schema.Types.Mixed },
  },
  { autoIndex: false, autoCreate: false, versionKey: false },
);

let compiled: Model<ActivationFields> | undefined;

function compileAuthorizationActivationState(_crowi: Crowi) {
  compiled ??= model('AuthorizationActivationState', activationSchema) as unknown as Model<ActivationFields>;
  return compiled;
}

export type AuthorizationActivationState = Readonly<{ arms: Readonly<Record<ActivationArm, boolean>> }>;

export type ActivationStateErrorCode = 'activation-state-corrupt' | 'activation-conflict';

/** The row is not a state this module could have written, or an arm write lost to a state it cannot accept. Carries no row content. */
export class ActivationStateError extends AuthorizationModelError {
  constructor(code: ActivationStateErrorCode) {
    super(code, `authorization activation state rejected: ${code}`);
  }
}

const ALL_DISABLED: Readonly<Record<ActivationArm, boolean>> = Object.freeze({
  'revision-staging': false,
  'page-marker-producers': false,
  'model-authority': false,
});

const MAJORITY = { writeConcern: { w: 'majority' as const } };

function toState(arms: Readonly<Record<ActivationArm, boolean>>): AuthorizationActivationState {
  return Object.freeze({ arms: Object.freeze({ ...arms }) });
}

const isArm = (value: unknown): value is ActivationArm => typeof value === 'string' && (ARM_ORDER as readonly string[]).includes(value);

/** A stored `arms` value that is not exactly the three booleans in prefix order is corruption; it is never repaired here. */
function validateArms(raw: unknown): Record<ActivationArm, boolean> {
  if (!isRecord(raw)) throw new ActivationStateError('activation-state-corrupt');
  const keys = Object.keys(raw);
  if (keys.length !== ARM_ORDER.length || keys.some((key) => !isArm(key))) {
    throw new ActivationStateError('activation-state-corrupt');
  }
  const arms = {} as Record<ActivationArm, boolean>;
  let previousEnabled = true;
  for (const arm of ARM_ORDER) {
    const value = raw[arm];
    if (typeof value !== 'boolean') throw new ActivationStateError('activation-state-corrupt');
    if (value && !previousEnabled) throw new ActivationStateError('activation-state-corrupt');
    arms[arm] = value;
    previousEnabled = value;
  }
  return arms;
}

/** Build the collection; it declares no index beyond `_id`. Only the arm and cutover writers reach this. */
export async function ensureAuthorizationActivationStateIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileAuthorizationActivationState(crowi), []);
}

/**
 * Create the single row with every arm off when it does not exist, and leave an existing row exactly as it is.
 * The collection is built first, so a failed build writes no row. Every writer of the row calls this first.
 */
export async function ensureActivationRow(crowi: Crowi): Promise<void> {
  await ensureAuthorizationActivationStateIndexes(crowi);
  await guarded(MODULE, async () => {
    try {
      await compileAuthorizationActivationState(crowi)
        .updateOne({ _id: ROW_ID }, { $setOnInsert: { arms: { ...ALL_DISABLED } } }, { upsert: true, ...MAJORITY })
        .exec();
    } catch (err) {
      // A concurrent upsert inserted the same `_id` first: the row exists, which is all this asks for.
      if (!isDuplicateKeyError(err)) throw err;
    }
  });
}

/**
 * The current arms, read from the primary. No row reads as every arm off; a row under another `_id`, or an `arms`
 * value this module could not have written, is corruption and throws. A driver failure throws too — it never
 * reads as "off".
 */
export async function readActivationState(crowi: Crowi): Promise<AuthorizationActivationState> {
  return guarded(MODULE, async () => {
    const rows = await compileAuthorizationActivationState(crowi)
      .find({}, { arms: 1 })
      .limit(2)
      .read('primary')
      .lean<{ _id: unknown; arms?: unknown }[]>()
      .exec();
    if (rows.length === 0) return toState(ALL_DISABLED);
    if (rows.length > 1 || rows[0]._id !== ROW_ID) throw new ActivationStateError('activation-state-corrupt');
    return toState(validateArms(rows[0].arms));
  });
}

/**
 * Switch one arm on. Called only from the activation migration's stage, after its prerequisites passed. A stored
 * row that fails validation is rejected before any write, so corruption is never repaired here. The write
 * matches only while the arm is still off and every earlier arm is on, so it can neither skip an arm nor touch
 * anything but its own field. A write that matched nothing is re-read once: the arm already on in a valid prefix
 * is the same outcome, anything else is a conflict.
 */
export async function enableActivationArm(crowi: Crowi, arm: ActivationArm): Promise<void> {
  if (!isArm(arm)) throw new AuthorizationModelValidationError(MODULE, 'unknown arm');
  // Validate before anything is written: the conditional update alone would turn a corrupt row such as
  // false/true/false into a valid-looking prefix, and the upsert would add `global` next to a stray row.
  await readActivationState(crowi);
  await ensureActivationRow(crowi);
  const index = ARM_ORDER.indexOf(arm);
  const filter: Record<string, unknown> = { _id: ROW_ID, [`arms.${arm}`]: false };
  for (const earlier of ARM_ORDER.slice(0, index)) filter[`arms.${earlier}`] = true;

  const matched = await guarded(MODULE, async () => {
    const result = await compileAuthorizationActivationState(crowi)
      .updateOne(filter, { $set: { [`arms.${arm}`]: true } }, MAJORITY)
      .exec();
    return result.matchedCount;
  });
  if (matched === 1) return;

  const current = await readActivationState(crowi);
  if (current.arms[arm]) return;
  throw new ActivationStateError('activation-conflict');
}
