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
 * once at boot and keep that value for its whole lifetime. A deployment installed on an empty database instead
 * starts with the row already complete (every arm on, the cutover at model): `ensureBornModelActivationRow`.
 *
 * The same row carries the `cutover` sub-document: which authority the deployment runs under and the evidence the
 * final reconciliation recorded. Its writers below are compare-and-sets on the mode and version only; every arm
 * write is a field-level `$set` that leaves it be, and no cutover write touches the arms.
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

/** Whether the row exists, whatever it holds. Read from the primary; it neither validates nor creates anything. */
export async function hasActivationRow(crowi: Crowi): Promise<boolean> {
  return guarded(MODULE, async () => (await compileAuthorizationActivationState(crowi).countDocuments({}).limit(1).read('primary').exec()) > 0);
}

const ALL_ENABLED: Readonly<Record<ActivationArm, boolean>> = Object.freeze({
  'revision-staging': true,
  'page-marker-producers': true,
  'model-authority': true,
});

/**
 * Create the row of a deployment born under the model authority: every arm on and the cutover at model, version 0,
 * with no evidence, since there was no legacy data to reconcile. One `$setOnInsert` upsert, so replicas booting at
 * once against the same empty database all end with the one row the first of them inserted, and an existing row —
 * whatever it holds — is left exactly as it is. The caller decides that the database is empty and the build ready.
 */
export async function ensureBornModelActivationRow(crowi: Crowi): Promise<void> {
  await ensureAuthorizationActivationStateIndexes(crowi);
  await guarded(MODULE, async () => {
    try {
      await compileAuthorizationActivationState(crowi)
        .updateOne(
          { _id: ROW_ID },
          { $setOnInsert: { arms: { ...ALL_ENABLED }, cutover: { mode: 'model', version: 0, changedAt: new Date(), evidence: null } } },
          { upsert: true, ...MAJORITY },
        )
        .exec();
    } catch (err) {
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

// ---------------------------------------------------------------------------------------------
// Cutover state
// ---------------------------------------------------------------------------------------------

export type CutoverMode = 'legacy' | 'compare' | 'frozen' | 'model';

export const CUTOVER_MODE_ORDER: readonly CutoverMode[] = ['legacy', 'compare', 'frozen', 'model'];

export type CutoverIndexReceipt = Readonly<{
  kind: 'none' | 'mongo-live' | 'rebuilt';
  driverName: string | null;
  pluginName: string | null;
  generation: string;
}>;

export type CutoverEvidence = Readonly<{
  runId: string;
  complete: boolean;
  frozenVersion: number;
  source: Readonly<{ startedAt: Date; maxUpdatedAt: Date | null; pageCount: number; aclDigest: string }>;
  target: Readonly<{ policyDigest: string; claimDigest: string }>;
  index: CutoverIndexReceipt | null;
  afterIndexZero: boolean;
}>;

export type CutoverState = Readonly<{
  mode: CutoverMode;
  version: number;
  changedAt: Date | null;
  evidence: CutoverEvidence | null;
}>;

export type CutoverErrorCode =
  | 'cutover-state-corrupt'
  | 'cutover-not-loaded'
  | 'cutover-order-invalid'
  | 'cutover-conflict'
  | 'cutover-not-ready'
  | 'cutover-maintenance-required'
  | 'backfill-arm-enabled'
  | 'authorization-frozen'
  | 'rbac-user-merge-unsupported'
  | 'search-barrier-failed'
  | 'cutover-unmigrated-data';

/**
 * The closed error family of the cutover. `detail` is a closed reason plus identifiers and counts only; a driver
 * message, a raw filter or a stored value never reaches it.
 */
type CutoverErrorDetail = {
  reason?: string;
  ids?: readonly string[];
  counts?: Readonly<Record<string, number>>;
  /** A fixed sentence telling the operator what to do; never built from stored data. */
  remedy?: string;
};

export class CutoverError extends AuthorizationModelError {
  readonly detail: Readonly<CutoverErrorDetail>;

  constructor(code: CutoverErrorCode, detail: CutoverErrorDetail = {}) {
    const parts: string[] = [];
    if (detail.reason) parts.push(`reason=${detail.reason}`);
    if (detail.counts) {
      const counted = Object.entries(detail.counts).filter(([, n]) => n > 0);
      if (counted.length > 0) parts.push(`counts=${counted.map(([k, n]) => `${k}:${n}`).join(',')}`);
    }
    if (detail.ids && detail.ids.length > 0) parts.push(`ids=${detail.ids.slice(0, 20).join(',')}`);
    super(code, `authorization cutover: ${code}${parts.length > 0 ? ` (${parts.join('; ')})` : ''}${detail.remedy ? `. ${detail.remedy}` : ''}`);
    this.detail = Object.freeze({ ...detail, ...(detail.ids ? { ids: Object.freeze(detail.ids.slice(0, 20)) } : {}) });
  }
}

const LEGACY_CUTOVER: CutoverState = Object.freeze({ mode: 'legacy', version: 0, changedAt: null, evidence: null });

const isCutoverMode = (value: unknown): value is CutoverMode => typeof value === 'string' && (CUTOVER_MODE_ORDER as readonly string[]).includes(value);
const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isDate = (value: unknown): value is Date => value instanceof Date && !Number.isNaN(value.getTime());
const OPAQUE_ID = /^[0-9a-f]{32,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const isOpaqueId = (value: unknown): value is string => typeof value === 'string' && OPAQUE_ID.test(value);

function corrupt(): never {
  throw new CutoverError('cutover-state-corrupt');
}

function validateIndexReceipt(raw: unknown): CutoverIndexReceipt | null {
  if (raw === null) return null;
  if (!isRecord(raw)) corrupt();
  const { kind, driverName, pluginName, generation } = raw;
  if (kind !== 'none' && kind !== 'mongo-live' && kind !== 'rebuilt') corrupt();
  if (driverName !== null && typeof driverName !== 'string') corrupt();
  if (pluginName !== null && typeof pluginName !== 'string') corrupt();
  if (!isOpaqueId(generation)) corrupt();
  if (kind === 'none' && (driverName !== null || pluginName !== null)) corrupt();
  if (kind !== 'none' && driverName === null) corrupt();
  return Object.freeze({ kind, driverName, pluginName, generation });
}

/** An evidence value this module could have written: an incomplete run carries empty digests, a complete one every part. */
export function validateCutoverEvidence(raw: unknown): CutoverEvidence | null {
  if (raw === null) return null;
  if (!isRecord(raw)) corrupt();
  const { runId, complete, frozenVersion, source, target, index, afterIndexZero } = raw;
  if (!isOpaqueId(runId) || typeof complete !== 'boolean' || !isVersion(frozenVersion) || typeof afterIndexZero !== 'boolean') corrupt();
  if (!isRecord(source) || !isRecord(target)) corrupt();
  const { startedAt, maxUpdatedAt, pageCount, aclDigest } = source;
  if (!isDate(startedAt) || (maxUpdatedAt !== null && !isDate(maxUpdatedAt)) || !isVersion(pageCount) || typeof aclDigest !== 'string') corrupt();
  const { policyDigest, claimDigest } = target;
  if (typeof policyDigest !== 'string' || typeof claimDigest !== 'string') corrupt();
  const receipt = validateIndexReceipt(index === undefined ? corrupt() : index);
  if (complete) {
    if (!DIGEST.test(aclDigest) || !DIGEST.test(policyDigest) || !DIGEST.test(claimDigest) || receipt === null || !afterIndexZero) corrupt();
  } else if (afterIndexZero) {
    corrupt();
  }
  return Object.freeze({
    runId,
    complete,
    frozenVersion,
    source: Object.freeze({ startedAt, maxUpdatedAt: maxUpdatedAt as Date | null, pageCount, aclDigest }),
    target: Object.freeze({ policyDigest, claimDigest }),
    index: receipt,
    afterIndexZero,
  });
}

function validateCutover(raw: unknown): CutoverState {
  if (raw === undefined) return LEGACY_CUTOVER;
  if (!isRecord(raw)) corrupt();
  const keys = Object.keys(raw).sort();
  if (keys.join(',') !== 'changedAt,evidence,mode,version') corrupt();
  const { mode, version, changedAt, evidence } = raw;
  if (!isCutoverMode(mode) || !isVersion(version)) corrupt();
  if (changedAt !== null && !isDate(changedAt)) corrupt();
  // Version 0 under model is only ever written by `ensureBornModelActivationRow`, which records no evidence; the
  // operator path reaches model at version 3 or later, always with evidence.
  if (mode === 'model' && version === 0 && evidence !== null) corrupt();
  return Object.freeze({ mode, version, changedAt: changedAt as Date | null, evidence: validateCutoverEvidence(evidence) });
}

/** Whether the deployment was installed under the model authority rather than cut over to it. */
export const isBornModelCutover = (cutover: CutoverState): boolean => cutover.mode === 'model' && cutover.version === 0 && cutover.evidence === null;

/** The arms and the cutover of the one row, both validated, read from the primary in one query. */
async function readActivationRow(crowi: Crowi): Promise<{ state: AuthorizationActivationState; cutover: CutoverState; cutoverPresent: boolean }> {
  const rows = await guarded(MODULE, () =>
    compileAuthorizationActivationState(crowi)
      .find({}, { arms: 1, cutover: 1 })
      .limit(2)
      .read('primary')
      .lean<{ _id: unknown; arms?: unknown; cutover?: unknown }[]>()
      .exec(),
  );
  if (rows.length === 0) return { state: toState(ALL_DISABLED), cutover: LEGACY_CUTOVER, cutoverPresent: false };
  if (rows.length > 1 || rows[0]._id !== ROW_ID) throw new ActivationStateError('activation-state-corrupt');
  const state = toState(validateArms(rows[0].arms));
  const present = Object.hasOwn(rows[0], 'cutover');
  return { state, cutover: validateCutover(present ? rows[0].cutover : undefined), cutoverPresent: present };
}

/**
 * The cutover state, read from the primary together with the arms it shares the row with. A missing row or a row
 * without the field reads as legacy at version 0; anything else this module could not have written is corruption.
 * A driver failure throws; it never reads as legacy.
 */
export async function readCutoverState(crowi: Crowi): Promise<CutoverState> {
  return (await readActivationRow(crowi)).cutover;
}

/** Arms and cutover together, for the boot step's consistency check. */
export async function readActivationAndCutover(crowi: Crowi): Promise<{ arms: AuthorizationActivationState['arms']; cutover: CutoverState }> {
  const row = await readActivationRow(crowi);
  return { arms: row.state.arms, cutover: row.cutover };
}

const nextMode = (mode: CutoverMode): CutoverMode | null => CUTOVER_MODE_ORDER[CUTOVER_MODE_ORDER.indexOf(mode) + 1] ?? null;

/** Write the legacy/0 sub-document into a row that has none yet. Matches only a row without the field, so it never resets one. */
async function initializeCutoverField(crowi: Crowi): Promise<void> {
  await ensureActivationRow(crowi);
  await guarded(MODULE, () =>
    compileAuthorizationActivationState(crowi)
      .updateOne({ _id: ROW_ID, cutover: { $exists: false } }, { $set: { cutover: { mode: 'legacy', version: 0, changedAt: null, evidence: null } } }, MAJORITY)
      .exec(),
  );
}

/**
 * Move the cutover one step forward: legacy → compare → frozen → model, nothing else. The write matches the expected
 * mode and version (and, into model, the enabled model-authority arm and the complete evidence of the named run),
 * sets the next mode, the next version and the time, and leaves the arms and the evidence as they are. A write that
 * matched nothing is re-read once: the same transition already at its target version is success, anything else a
 * conflict.
 */
export async function advanceCutover(
  crowi: Crowi,
  input: { expectedMode: CutoverMode; expectedVersion: number; to: CutoverMode; evidenceRunId?: string },
): Promise<CutoverState> {
  if (!isCutoverMode(input.expectedMode) || !isCutoverMode(input.to) || !isVersion(input.expectedVersion)) {
    throw new CutoverError('cutover-order-invalid');
  }
  if (nextMode(input.expectedMode) !== input.to) throw new CutoverError('cutover-order-invalid');
  if (input.to === 'model' && !isOpaqueId(input.evidenceRunId)) throw new CutoverError('cutover-order-invalid', { reason: 'evidence-run-required' });

  const before = await readActivationRow(crowi);
  if (!before.cutoverPresent && input.expectedMode === 'legacy' && input.expectedVersion === 0) await initializeCutoverField(crowi);

  const filter: Record<string, unknown> = { _id: ROW_ID, 'cutover.mode': input.expectedMode, 'cutover.version': input.expectedVersion };
  if (input.to === 'model') {
    filter['arms.model-authority'] = true;
    filter['cutover.evidence.runId'] = input.evidenceRunId;
    filter['cutover.evidence.complete'] = true;
  }
  const target = input.expectedVersion + 1;
  const matched = await guarded(MODULE, async () => {
    const result = await compileAuthorizationActivationState(crowi)
      .updateOne(filter, { $set: { 'cutover.mode': input.to, 'cutover.version': target, 'cutover.changedAt': new Date() } }, MAJORITY)
      .exec();
    return result.matchedCount;
  });
  const after = await readCutoverState(crowi);
  if (matched === 1) return after;
  if (after.mode === input.to && after.version === target) return after;
  throw new CutoverError('cutover-conflict');
}

/**
 * The one way back: from compare or frozen to legacy, while the model-authority arm is still off. Clears the
 * evidence; leaves the arms, the policies, the Pages and the claims as they are. Refuses the model mode and an
 * enabled arm before anything is written.
 */
export async function rollbackCutover(crowi: Crowi, input: { expectedMode: CutoverMode; expectedVersion: number }): Promise<CutoverState> {
  if ((input.expectedMode !== 'compare' && input.expectedMode !== 'frozen') || !isVersion(input.expectedVersion)) {
    throw new CutoverError('cutover-order-invalid');
  }
  const before = await readActivationRow(crowi);
  if (before.state.arms['model-authority']) throw new CutoverError('cutover-order-invalid', { reason: 'model-authority-arm-enabled' });
  const target = input.expectedVersion + 1;
  if (before.cutover.mode !== input.expectedMode || before.cutover.version !== input.expectedVersion) {
    if (before.cutover.mode === 'legacy' && before.cutover.version === target) return before.cutover;
    throw new CutoverError('cutover-conflict');
  }
  const matched = await guarded(MODULE, async () => {
    const result = await compileAuthorizationActivationState(crowi)
      .updateOne(
        { _id: ROW_ID, 'cutover.mode': input.expectedMode, 'cutover.version': input.expectedVersion, 'arms.model-authority': false },
        { $set: { 'cutover.mode': 'legacy', 'cutover.version': target, 'cutover.changedAt': new Date(), 'cutover.evidence': null } },
        MAJORITY,
      )
      .exec();
    return result.matchedCount;
  });
  const after = await readCutoverState(crowi);
  if (matched === 1) return after;
  if (after.mode === 'legacy' && after.version === target) return after;
  throw new CutoverError('cutover-conflict');
}

/**
 * Start a new evidence run: replace whatever evidence the frozen row holds with an incomplete one for `runId`.
 * Matches the frozen mode at the expected version only.
 */
export async function beginCutoverEvidence(crowi: Crowi, input: { expectedVersion: number; runId: string; startedAt: Date }): Promise<CutoverEvidence> {
  if (!isOpaqueId(input.runId) || !isVersion(input.expectedVersion) || !isDate(input.startedAt)) throw new CutoverError('cutover-order-invalid');
  const evidence = {
    runId: input.runId,
    complete: false,
    frozenVersion: input.expectedVersion,
    source: { startedAt: input.startedAt, maxUpdatedAt: null, pageCount: 0, aclDigest: '' },
    target: { policyDigest: '', claimDigest: '' },
    index: null,
    afterIndexZero: false,
  };
  await readActivationRow(crowi);
  const matched = await guarded(MODULE, async () => {
    const result = await compileAuthorizationActivationState(crowi)
      .updateOne({ _id: ROW_ID, 'cutover.mode': 'frozen', 'cutover.version': input.expectedVersion }, { $set: { 'cutover.evidence': evidence } }, MAJORITY)
      .exec();
    return result.matchedCount;
  });
  if (matched !== 1) throw new CutoverError('cutover-conflict');
  return validateCutoverEvidence(evidence) as CutoverEvidence;
}

/**
 * Record the complete evidence of `runId`. The identity is the frozen mode, the version and the run id; a newer run
 * that replaced it, or a mode or version that moved, leaves this write unmatched and it is a conflict.
 */
export async function recordCutoverReconciliation(
  crowi: Crowi,
  input: { expectedVersion: number; runId: string; evidence: CutoverEvidence },
): Promise<CutoverState> {
  const evidence = validateCutoverEvidence(input.evidence);
  if (!evidence || !evidence.complete || evidence.runId !== input.runId || evidence.frozenVersion !== input.expectedVersion) {
    throw new CutoverError('cutover-not-ready', { reason: 'evidence-incomplete' });
  }
  const matched = await guarded(MODULE, async () => {
    const result = await compileAuthorizationActivationState(crowi)
      .updateOne(
        { _id: ROW_ID, 'cutover.mode': 'frozen', 'cutover.version': input.expectedVersion, 'cutover.evidence.runId': input.runId },
        {
          $set: {
            'cutover.evidence': { ...evidence, source: { ...evidence.source }, target: { ...evidence.target }, index: evidence.index && { ...evidence.index } },
          },
        },
        MAJORITY,
      )
      .exec();
    return result.matchedCount;
  });
  if (matched !== 1) throw new CutoverError('cutover-conflict');
  return readCutoverState(crowi);
}
