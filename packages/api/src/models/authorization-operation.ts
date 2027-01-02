import { randomBytes } from 'node:crypto';
import type { Model, Types } from 'mongoose';
import { model, mongo, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertLiveImportStep, type ImportStepContext } from 'src/service/import/authority';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import {
  AuthorizationModelOperationalError,
  AuthorizationModelValidationError,
  ensureCollectionAndIndexes,
  guarded,
  isObjectId,
  resolveLimit,
} from './authorization-model-support';

/**
 * The durable envelope of a multi-document authorization change: its shape, its indexes and the
 * sanctioned persistence operations the operation service is built from — begin, lease renew and
 * reclaim, progress, terminal state, and the read of expired work. The Model, the schema and the
 * collection never leave this file: every function takes `crowi` first, builds its own `_id` / state /
 * lease-token / database-clock predicate, and returns a closed result, so the service has no filter or
 * update shape to get wrong.
 *
 * Every time comparison uses the database clock (`$$NOW` inside an aggregation-pipeline update, or
 * the primary's `hello.localTime`). The application clock only stamps informational `createdAt` /
 * `updatedAt`, so a process whose clock is seconds off can neither steal a live lease nor refuse to
 * renew its own.
 */

/** The kinds this code knows how to resume. The database may hold others: they are kept, never coerced. */
export type AuthorizationOperationKind =
  | 'role-write'
  | 'role-delete'
  | 'membership-change'
  | 'claim-change'
  | 'policy-edit'
  | 'page-transition'
  | 'recovery-repair';

export interface AuthorizationOperationLease {
  owner: string;
  until: Date;
  token: string;
}

export interface AuthorizationOperationDocument {
  _id: Types.ObjectId;
  /** Widened to `string` on purpose: an unknown persisted kind must round-trip and be reported as pending, not dropped. */
  kind: AuthorizationOperationKind | (string & {});
  state: 'pending' | 'succeeded' | 'failed';
  actorKey: string;
  command: string;
  idempotencyKey: string;
  requestFingerprint: string;
  intent: unknown;
  progress: unknown;
  result: unknown;
  lease: AuthorizationOperationLease | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

const MODULE = 'authorization-operation';

const leaseSchema = new Schema<AuthorizationOperationLease>(
  {
    owner: { type: String, required: true },
    until: { type: Date, required: true },
    token: { type: String, required: true },
  },
  { _id: false },
);

const operationSchema = new Schema<AuthorizationOperationDocument>(
  {
    kind: { type: String, required: true },
    state: { type: String, enum: ['pending', 'succeeded', 'failed'], required: true, default: 'pending' },
    actorKey: { type: String, required: true },
    command: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    requestFingerprint: { type: String, required: true },
    intent: { type: Schema.Types.Mixed, required: true },
    progress: { type: Schema.Types.Mixed, default: null },
    result: { type: Schema.Types.Mixed, default: null },
    lease: { type: leaseSchema, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
  },
  { autoIndex: false, autoCreate: false, minimize: false },
);
// One durable operation per (actor, command, idempotency key): a replay resolves to it.
operationSchema.index({ actorKey: 1, command: 1, idempotencyKey: 1 }, { unique: true });
// The sweep walks pending operations in a deterministic (state, lease expiry, _id) order and resumes from a cursor.
operationSchema.index({ state: 1, 'lease.until': 1, _id: 1 });

let compiled: Model<AuthorizationOperationDocument> | undefined;

function compileAuthorizationOperation(_crowi: Crowi) {
  compiled ??= model('AuthorizationOperation', operationSchema) as unknown as Model<AuthorizationOperationDocument>;
  return compiled;
}

export async function ensureAuthorizationOperationIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileAuthorizationOperation(crowi), [
    { key: { actorKey: 1, command: 1, idempotencyKey: 1 }, unique: true },
    { key: { state: 1, 'lease.until': 1, _id: 1 } },
  ]);
}

// ---------------------------------------------------------------------------------------------
// Envelope limits
// ---------------------------------------------------------------------------------------------

/** Longest an operation may hold its lease without renewing it. */
export const AUTHORIZATION_OPERATION_LEASE_MS = 30_000;

const ENVELOPE_MAX_DEPTH = 4;
const ENVELOPE_MAX_ARRAY = 4096;
const ENVELOPE_MAX_BYTES = 1024 * 1024;
const SWEEP_PAGE_MAX = 100;

export type EnvelopeViolation = 'envelope-type' | 'envelope-depth' | 'envelope-array-size' | 'envelope-size' | 'envelope-key' | 'envelope-shape';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function measureEnvelope(value: unknown, depth: number): EnvelopeViolation | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'envelope-type';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'envelope-type' : null;
  if (isObjectId(value)) return null;
  if (Array.isArray(value)) {
    if (depth + 1 > ENVELOPE_MAX_DEPTH) return 'envelope-depth';
    if (value.length > ENVELOPE_MAX_ARRAY) return 'envelope-array-size';
    for (const item of value) {
      const inner = measureEnvelope(item, depth + 1);
      if (inner) return inner;
    }
    return null;
  }
  if (isPlainObject(value)) {
    if (depth + 1 > ENVELOPE_MAX_DEPTH) return 'envelope-depth';
    for (const [key, item] of Object.entries(value)) {
      // Field names that start with `$` or contain a dot cannot be written or queried safely by path.
      if (key.length === 0 || key.startsWith('$') || key.includes('.') || key.includes('\u0000')) return 'envelope-key';
      const inner = measureEnvelope(item, depth + 1);
      if (inner) return inner;
    }
    return null;
  }
  return 'envelope-type';
}

/**
 * Check one envelope field (`intent`, `progress` or `result`): a plain object of ObjectIds, Dates,
 * strings, finite numbers, booleans, nulls, arrays and plain objects, at most four levels deep, at most
 * 4096 items per array and at most 1 MiB of BSON. Returns the violated rule, never the offending value.
 */
export function validateEnvelopeField(value: unknown): EnvelopeViolation | null {
  if (!isPlainObject(value)) return 'envelope-shape';
  const violation = measureEnvelope(value, 0);
  if (violation) return violation;
  return mongo.BSON.calculateObjectSize({ v: value }) > ENVELOPE_MAX_BYTES ? 'envelope-size' : null;
}

// ---------------------------------------------------------------------------------------------
// Sanctioned persistence
// ---------------------------------------------------------------------------------------------

export type LeaseOwnerIdentity = string;

/** What a caller may put in a terminal `result`: a discriminant, and for a failure the sanitized descriptor. */
export type AuthorizationOperationResult = { kind: string; failure?: { kind: 'invalid-intent' | 'conflict' | 'before-start'; code: string } } & Record<
  string,
  unknown
>;

/**
 * The recovery repair a child operation is begun under. It is stored in the inserted row's progress together with
 * `firstDurableStep`, so the row is isolated from every ordinary resumer before its first lease is ever stamped.
 */
export type RepairCorrelation = { repairOperationId: Types.ObjectId; repairMode: 'maintenance' };

export type BeginAuthorizationOperationInput = Pick<
  AuthorizationOperationDocument,
  'kind' | 'actorKey' | 'command' | 'idempotencyKey' | 'requestFingerprint' | 'intent'
> & {
  owner: LeaseOwnerIdentity;
  repairCorrelation?: RepairCorrelation;
  /** Data import only: the operation id and creation time fixed by the accepted plan, honoured under a live step context. */
  importStep?: { context: ImportStepContext; operationId: Types.ObjectId; createdAt: Date };
};

export type BeginAuthorizationOperationRowResult =
  | { kind: 'created'; id: Types.ObjectId; token: string }
  | { kind: 'replay'; id: Types.ObjectId; state: 'succeeded' | 'failed'; result: AuthorizationOperationResult }
  | { kind: 'busy'; id: Types.ObjectId }
  | { kind: 'idempotency-conflict' }
  /** The row exists under this identity but names no repair, or another one: a correlation is never added afterwards. */
  | { kind: 'correlation-conflict' };

const progressRecord = (progress: unknown): Record<string, unknown> =>
  typeof progress === 'object' && progress !== null && !Array.isArray(progress) ? (progress as Record<string, unknown>) : {};

/** The repair a stored operation is correlated with, when its progress names a well-formed one. */
export function readRepairCorrelation(operation: Pick<AuthorizationOperationDocument, 'progress'>): RepairCorrelation | null {
  const progress = progressRecord(operation.progress);
  return isObjectId(progress.repairOperationId) && progress.repairMode === 'maintenance'
    ? { repairOperationId: progress.repairOperationId as Types.ObjectId, repairMode: 'maintenance' }
    : null;
}

const sameCorrelation = (stored: RepairCorrelation | null, wanted: RepairCorrelation): boolean =>
  stored !== null && stored.repairOperationId.equals(wanted.repairOperationId);

const newLeaseToken = (): string => randomBytes(16).toString('hex');

const tokenFence = (id: Types.ObjectId, token: string) => ({
  _id: id,
  state: 'pending',
  'lease.token': token,
  $expr: { $gt: ['$lease.until', '$$NOW'] },
});

const leaseUntilFromNow = { $add: ['$$NOW', AUTHORIZATION_OPERATION_LEASE_MS] };

/**
 * Accept an operation. The unique `(actorKey, command, idempotencyKey)` upsert decides who inserts: the
 * winner stamps its lease from the database clock and is `created`; anyone else reads the winner from the
 * primary and is a `replay` (terminal), `busy` (pending, same request) or an `idempotency-conflict`
 * (different request fingerprint). A unique-index race and a matched upsert are the same case. If the
 * winner cannot be found the upsert is retried once; a second miss is an operational error.
 */
export async function beginAuthorizationOperationRow(crowi: Crowi, input: BeginAuthorizationOperationInput): Promise<BeginAuthorizationOperationRowResult> {
  const violation = validateEnvelopeField(input.intent);
  if (violation) throw new AuthorizationModelValidationError(MODULE, violation);

  const planned = input.importStep;
  if (planned) {
    assertLiveImportStep(planned.context);
    if (!isObjectId(planned.operationId) || Number.isNaN(planned.createdAt.getTime())) throw new AuthorizationModelValidationError(MODULE, 'import-step');
  }

  return guarded(MODULE, async () => {
    const collection = compileAuthorizationOperation(crowi).collection;
    const identity = { actorKey: input.actorKey, command: input.command, idempotencyKey: input.idempotencyKey };

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = newLeaseToken();
      const now = new Date();
      let insertedId: Types.ObjectId | null = null;
      try {
        const upsert = await collection.updateOne(
          identity,
          {
            $setOnInsert: {
              ...(planned ? { _id: planned.operationId } : {}),
              kind: input.kind,
              state: 'pending',
              ...identity,
              requestFingerprint: input.requestFingerprint,
              intent: input.intent,
              progress: input.repairCorrelation
                ? { firstDurableStep: false, repairOperationId: input.repairCorrelation.repairOperationId, repairMode: 'maintenance' }
                : { firstDurableStep: false },
              result: null,
              // Expired sentinel: the real expiry is stamped from the database clock right below, so the
              // application clock never decides when this lease lapses.
              lease: { owner: input.owner, until: new Date(0), token },
              createdAt: planned?.createdAt ?? now,
              updatedAt: now,
              finishedAt: null,
            },
          },
          { upsert: true },
        );
        if (upsert.upsertedCount === 1) insertedId = upsert.upsertedId as Types.ObjectId;
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }

      if (insertedId) {
        const stamped = await collection.updateOne({ _id: insertedId, state: 'pending', 'lease.token': token }, [
          { $set: { 'lease.until': leaseUntilFromNow, updatedAt: '$$NOW' } },
        ]);
        return stamped.matchedCount === 1 ? { kind: 'created' as const, id: insertedId, token } : { kind: 'busy' as const, id: insertedId };
      }

      const winner = await collection.findOne(identity, { readPreference: 'primary' });
      // A planned id held under another identity, or this identity under another id, is never adopted.
      if (planned && (winner ? !winner._id.equals(planned.operationId) : await collection.findOne({ _id: planned.operationId }, { readPreference: 'primary' })))
        return { kind: 'idempotency-conflict' as const };
      if (winner) {
        if (winner.requestFingerprint !== input.requestFingerprint) return { kind: 'idempotency-conflict' as const };
        // A repair's child must find its own correlation on the row it names; an ordinary resend of a row a repair
        // claimed since is answered by the state below (busy), never refused here.
        if (input.repairCorrelation && !sameCorrelation(readRepairCorrelation(winner as AuthorizationOperationDocument), input.repairCorrelation))
          return { kind: 'correlation-conflict' as const };
        if (winner.state === 'pending') return { kind: 'busy' as const, id: winner._id as Types.ObjectId };
        return {
          kind: 'replay' as const,
          id: winner._id as Types.ObjectId,
          state: winner.state as 'succeeded' | 'failed',
          result: winner.result as AuthorizationOperationResult,
        };
      }
      // The winner is not readable yet (or vanished): try to insert once more, then give up.
    }
    throw new AuthorizationModelOperationalError(MODULE);
  });
}

/** Extend a live lease from the database clock. Only the current token holder, before expiry, can. */
export async function renewLease(crowi: Crowi, input: { id: Types.ObjectId; token: string }): Promise<'renewed' | 'lease-lost'> {
  return guarded(MODULE, async () => {
    const result = await compileAuthorizationOperation(crowi).collection.updateOne(tokenFence(input.id, input.token), [
      { $set: { 'lease.until': leaseUntilFromNow, updatedAt: '$$NOW' } },
    ]);
    return result.matchedCount === 1 ? 'renewed' : 'lease-lost';
  });
}

/**
 * Give back the caller's own lease of a still-pending operation, so the next request takes it over at once instead
 * of waiting for the lease to run out. A holder that no longer owns the lease changes nothing.
 */
export async function releaseAuthorizationOperationLease(crowi: Crowi, input: { id: Types.ObjectId; token: string }): Promise<void> {
  await guarded(MODULE, async () => {
    await compileAuthorizationOperation(crowi).collection.updateOne({ _id: input.id, state: 'pending', 'lease.token': input.token }, [
      { $set: { 'lease.until': '$$NOW', updatedAt: '$$NOW' } },
    ]);
  });
}

/**
 * Take over an expired lease: new owner, a fresh token and a new database-clock expiry in one update.
 * At the expiry boundary exactly one of `renewLease` and this succeeds.
 */
export async function reclaimExpiredLease(
  crowi: Crowi,
  input: { id: Types.ObjectId; owner: LeaseOwnerIdentity },
): Promise<{ kind: 'reclaimed'; token: string; owner: LeaseOwnerIdentity } | { kind: 'busy' }> {
  return guarded(MODULE, async () => {
    const token = newLeaseToken();
    // An operation a recovery repair holds is never reclaimed here: only that repair's maintenance claim takes it.
    const result = await compileAuthorizationOperation(crowi).collection.updateOne(
      { _id: input.id, state: 'pending', 'progress.repairOperationId': null, $expr: { $lte: ['$lease.until', '$$NOW'] } },
      [{ $set: { lease: { owner: { $literal: input.owner }, token: { $literal: token }, until: leaseUntilFromNow }, updatedAt: '$$NOW' } }],
    );
    return result.matchedCount === 1 ? { kind: 'reclaimed' as const, token, owner: input.owner } : { kind: 'busy' as const };
  });
}

export async function recordProgress(crowi: Crowi, input: { id: Types.ObjectId; token: string; progress: unknown }): Promise<'recorded' | 'lease-lost'> {
  const violation = validateEnvelopeField(input.progress);
  if (violation) throw new AuthorizationModelValidationError(MODULE, violation);
  return guarded(MODULE, async () => {
    const result = await compileAuthorizationOperation(crowi).collection.updateOne(tokenFence(input.id, input.token), [
      { $set: { progress: { $mergeObjects: [{ $literal: input.progress }, PRESERVED_PROGRESS] }, updatedAt: '$$NOW' } },
    ]);
    return result.matchedCount === 1 ? 'recorded' : 'lease-lost';
  });
}

/**
 * What a progress write can never drop, whatever the writer read before: the repair correlation (moved only by a
 * repair claim), the region-adopted latch, an obligation candidate once it was stored, and a plan operation's
 * passed validation latch, restore receipt and restore gate check.
 */
const PRESERVED_PROGRESS = {
  $mergeObjects: [
    {
      $cond: [
        { $eq: [{ $type: '$progress.repairOperationId' }, 'objectId'] },
        { repairOperationId: '$progress.repairOperationId', repairMode: '$progress.repairMode' },
        {},
      ],
    },
    { $cond: [{ $eq: ['$progress.repairRegionAdoptedAway', true] }, { repairRegionAdoptedAway: true }, {}] },
    {
      $cond: [{ $eq: [{ $type: '$progress.repairObligationCandidate' }, 'object'] }, { repairObligationCandidate: '$progress.repairObligationCandidate' }, {}],
    },
    // A plan operation's passed latch, restore receipt and gate-check record are written by the executor's own handle;
    // a progress write from any other handle must not erase them. An evaluation-unavailable latch is deliberately
    // not kept: a later passed latch replaces it.
    { $cond: [{ $eq: ['$progress.planValidation.code', 'passed'] }, { planValidation: '$progress.planValidation' }, {}] },
    { $cond: [{ $eq: [{ $type: '$progress.restoreReceipt' }, 'object'] }, { restoreReceipt: '$progress.restoreReceipt' }, {}] },
    { $cond: [{ $eq: ['$progress.restoreGateCheck', 'passed'] }, { restoreGateCheck: 'passed' }, {}] },
  ],
};

/**
 * Finish an operation. The result's discriminant picks the state: `kind: 'failed'` is `failed` and must
 * carry `failure`; anything else is `succeeded` and must not. State, result, `finishedAt` and the cleared
 * lease are written together, and only by the current, unexpired token holder.
 */
export async function terminalize(
  crowi: Crowi,
  input: { id: Types.ObjectId; token: string; result: unknown },
): Promise<'terminalized' | 'lease-lost' | 'adopted-away'> {
  const violation = validateEnvelopeField(input.result);
  if (violation) throw new AuthorizationModelValidationError(MODULE, violation);
  const result = input.result as Record<string, unknown>;
  if (typeof result.kind !== 'string' || result.kind.length === 0) throw new AuthorizationModelValidationError(MODULE, 'result-kind');
  const failed = result.kind === 'failed';
  if (failed) {
    const failure = result.failure as Record<string, unknown> | undefined;
    const kinds = ['invalid-intent', 'conflict', 'before-start'];
    if (!failure || !kinds.includes(String(failure.kind)) || typeof failure.code !== 'string')
      throw new AuthorizationModelValidationError(MODULE, 'result-failure');
  } else if ('failure' in result) {
    throw new AuthorizationModelValidationError(MODULE, 'result-failure');
  }

  return guarded(MODULE, async () => {
    const now = new Date();
    // A region a repair adopted away was never this operation's own application: it can only end failed.
    const filter = failed ? tokenFence(input.id, input.token) : { ...tokenFence(input.id, input.token), 'progress.repairRegionAdoptedAway': { $ne: true } };
    const write = await compileAuthorizationOperation(crowi).collection.updateOne(filter, {
      $set: { state: failed ? 'failed' : 'succeeded', result, finishedAt: now, lease: null, updatedAt: now },
    });
    if (write.matchedCount === 1) return 'terminalized';
    if (failed) return 'lease-lost';
    const row = await compileAuthorizationOperation(crowi).collection.findOne({ _id: input.id }, { readPreference: 'primary', projection: { progress: 1 } });
    return progressRecord(row?.progress).repairRegionAdoptedAway === true ? 'adopted-away' : 'lease-lost';
  });
}

/** Flag an operation whose evidence cannot be judged, keeping it pending; `code` is a closed, sanitized code. */
export async function markRecoveryRequired(crowi: Crowi, input: { id: Types.ObjectId; token: string; code: string }): Promise<'marked' | 'lease-lost'> {
  return guarded(MODULE, async () => {
    const write = await compileAuthorizationOperation(crowi).collection.updateOne(tokenFence(input.id, input.token), [
      {
        $set: {
          progress: { $mergeObjects: [{ $ifNull: ['$progress', {}] }, { recovery: 'required', recoveryCode: { $literal: input.code } }] },
          updatedAt: '$$NOW',
        },
      },
    ]);
    return write.matchedCount === 1 ? 'marked' : 'lease-lost';
  });
}

/** Terminal failure for an intent that cannot be executed; no domain write was ever issued. */
export async function failAuthorizationOperationInvalidIntent(
  crowi: Crowi,
  input: { id: Types.ObjectId; token: string; code: string },
): Promise<'failed' | 'lease-lost'> {
  const outcome = await terminalize(crowi, {
    id: input.id,
    token: input.token,
    result: { kind: 'failed', failure: { kind: 'invalid-intent', code: input.code } },
  });
  return outcome === 'terminalized' ? 'failed' : 'lease-lost';
}

export async function readAuthorizationOperationPrimary(crowi: Crowi, id: Types.ObjectId): Promise<AuthorizationOperationDocument | null> {
  return guarded(MODULE, async () => {
    const row = await compileAuthorizationOperation(crowi).collection.findOne({ _id: id }, { readPreference: 'primary' });
    return (row as AuthorizationOperationDocument | null) ?? null;
  });
}

/**
 * The operation an idempotency identity already names, from the primary, or `null`. A caller whose request
 * must be checked against mutable state first asks this, so a resend reaches its stored operation before any
 * of that state is judged again.
 */
export async function readAuthorizationOperationByIdentity(
  crowi: Crowi,
  identity: Pick<AuthorizationOperationDocument, 'actorKey' | 'command' | 'idempotencyKey'>,
): Promise<AuthorizationOperationDocument | null> {
  return guarded(MODULE, async () => {
    const row = await compileAuthorizationOperation(crowi).collection.findOne(
      { actorKey: identity.actorKey, command: identity.command, idempotencyKey: identity.idempotencyKey },
      { readPreference: 'primary' },
    );
    return (row as AuthorizationOperationDocument | null) ?? null;
  });
}

/**
 * The pending operations of one actor for one Page under one command family, oldest first, from the primary. A
 * request that may be a resend asks this before it decides between resuming one of them and starting a new
 * operation; the caller re-reads whatever it then acquires, so this answer is never acted on alone.
 */
export async function findPendingMutationOperationPrimary(
  crowi: Crowi,
  input: { actorKey: string; command: readonly ('legacy-visibility' | 'link-claim-add' | 'link-claim-remove')[]; pageId: Types.ObjectId },
): Promise<AuthorizationOperationDocument[]> {
  return guarded(MODULE, async () => {
    const rows = await compileAuthorizationOperation(crowi)
      .collection.find(
        { actorKey: input.actorKey, command: { $in: [...input.command] }, state: 'pending', 'intent.pageId': input.pageId.toHexString() },
        { sort: { createdAt: 1, _id: 1 }, limit: 50, readPreference: 'primary' },
      )
      .toArray();
    return rows as unknown as AuthorizationOperationDocument[];
  });
}

/** The primary's own clock. A failure or an unusable value is an error: the application clock is never a fallback. */
export async function readPrimaryServerTime(crowi: Crowi): Promise<Date> {
  return guarded(MODULE, async () => {
    const db = compileAuthorizationOperation(crowi).db.db;
    if (!db) throw new AuthorizationModelOperationalError(MODULE);
    const hello = (await db.command({ hello: 1 }, { readPreference: 'primary' })) as { localTime?: unknown };
    if (!(hello.localTime instanceof Date) || Number.isNaN(hello.localTime.getTime())) throw new AuthorizationModelOperationalError(MODULE);
    return hello.localTime;
  });
}

export type ExpiredOperationCursor = { until: Date; id: Types.ObjectId };

/**
 * Pending operations whose lease has expired as of `now`, in `(lease.until, _id)` order, at most `limit`
 * of them, resuming after `after`. The filter and sort follow the `{ state, lease.until, _id }` index, so
 * the query is a bounded index scan with no blocking sort.
 */
export async function findExpiredPendingOperations(
  crowi: Crowi,
  input: { after: ExpiredOperationCursor | null; limit: number; now: Date },
): Promise<{ items: readonly AuthorizationOperationDocument[]; next: ExpiredOperationCursor | null }> {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > SWEEP_PAGE_MAX)
    throw new AuthorizationModelValidationError(MODULE, 'limit out of range');
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { state: 'pending', 'lease.until': { $lte: input.now } };
    if (input.after) {
      filter.$or = [{ 'lease.until': { $gt: input.after.until } }, { 'lease.until': input.after.until, _id: { $gt: input.after.id } }];
    }
    const rows = (await compileAuthorizationOperation(crowi)
      .collection.find(filter, { readPreference: 'primary', sort: { 'lease.until': 1, _id: 1 }, limit: input.limit + 1 })
      .toArray()) as unknown as AuthorizationOperationDocument[];
    const items = rows.slice(0, input.limit);
    const last = items[items.length - 1];
    const next = rows.length > input.limit && last?.lease ? { until: last.lease.until, id: last._id } : null;
    return { items: Object.freeze(items), next };
  });
}

/**
 * The region prefixes of pending operations that move pointers over path prefixes, from the primary in `_id`
 * order and bounded: the overlap check a new topology makes before it begins (O-4). An operation that records
 * `region.prefixes` covers all of them; any other covers its one `prefix`.
 */
export async function listPendingPathPrefixOperations(
  crowi: Crowi,
  input: { limit: number },
): Promise<readonly { id: Types.ObjectId; prefixes: readonly string[] }[]> {
  return guarded(MODULE, async () => {
    const rows = (await compileAuthorizationOperation(crowi)
      .collection.find(
        {
          state: 'pending',
          'intent.transition.region.kind': 'path-prefix',
          // A plan operation that has not passed its validation latch holds no gate and no marker yet, so it
          // gives a raw topology no reason to wait.
          $or: [{ 'intent.planContext': { $exists: false } }, { 'progress.planValidation.code': 'passed' }],
        },
        {
          readPreference: 'primary',
          sort: { _id: 1 },
          limit: input.limit,
          projection: { _id: 1, 'intent.transition.region.prefix': 1, 'intent.transition.region.prefixes': 1 },
        },
      )
      .toArray()) as unknown as { _id: Types.ObjectId; intent?: { transition?: { region?: { prefix?: unknown; prefixes?: unknown } } } }[];
    const out: { id: Types.ObjectId; prefixes: string[] }[] = [];
    for (const row of rows) {
      const region = row.intent?.transition?.region;
      const listed = Array.isArray(region?.prefixes) ? region.prefixes.filter((item): item is string => typeof item === 'string') : [];
      const prefixes = listed.length > 0 ? listed : typeof region?.prefix === 'string' ? [region.prefix] : [];
      if (prefixes.length > 0) out.push({ id: row._id, prefixes });
    }
    return Object.freeze(out);
  });
}

/** The pending operations of one command, whatever their kind, from the primary in `_id` order and bounded. */
export async function listPendingOperationsOfCommand(
  crowi: Crowi,
  input: { command: string; limit: number },
): Promise<readonly AuthorizationOperationDocument[]> {
  return guarded(MODULE, async () => {
    const rows = (await compileAuthorizationOperation(crowi)
      .collection.find({ state: 'pending', command: input.command }, { readPreference: 'primary', sort: { _id: 1 }, limit: input.limit })
      .toArray()) as unknown as AuthorizationOperationDocument[];
    return Object.freeze(rows);
  });
}

const RECOVERY_SCAN_LIMIT = 100;
const RECOVERY_SCAN_MAX = 200;

/**
 * Pending operations flagged for recovery, whatever their lease or markers look like, from the primary in
 * `_id` order with an exclusive cursor. Read-only: nothing here reclaims, clears a flag or resumes.
 */
export async function scanRecoveryRequiredOperations(
  crowi: Crowi,
  input: { after?: Types.ObjectId; limit?: number } = {},
): Promise<{ items: readonly AuthorizationOperationDocument[]; next: Types.ObjectId | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: RECOVERY_SCAN_LIMIT, max: RECOVERY_SCAN_MAX });
  return guarded(MODULE, async () => {
    const filter: Record<string, unknown> = { state: 'pending', 'progress.recovery': 'required' };
    if (input.after) filter._id = { $gt: input.after };
    const rows = (await compileAuthorizationOperation(crowi)
      .collection.find(filter, { readPreference: 'primary', sort: { _id: 1 }, limit: limit + 1 })
      .toArray()) as unknown as AuthorizationOperationDocument[];
    const items = rows.slice(0, limit);
    const next = rows.length > limit ? items[items.length - 1]._id : null;
    return { items: Object.freeze(items), next };
  });
}

// ---------------------------------------------------------------------------------------------
// Recovery repair claims (RFC-0026 §9)
// ---------------------------------------------------------------------------------------------

declare const recoveryMaintenanceBrand: unique symbol;
/**
 * Proof that the caller is the stopped-maintenance CLI entry: every API replica, worker and other writer was stopped
 * and the operator confirmed it on this invocation. Only `recovery-repair-maintenance.ts` mints one (the boundary
 * test pins that), and nothing built from an HTTP request or a stored operation can.
 */
export type RecoveryMaintenanceCapability = { readonly [recoveryMaintenanceBrand]: true };

const capabilities = new WeakSet<object>();

export function mintRecoveryMaintenanceCapability(): RecoveryMaintenanceCapability {
  const capability = Object.freeze({}) as RecoveryMaintenanceCapability;
  capabilities.add(capability);
  return capability;
}

export const isRecoveryMaintenanceCapability = (value: unknown): value is RecoveryMaintenanceCapability =>
  typeof value === 'object' && value !== null && capabilities.has(value);

export type RepairClaimResult =
  | { kind: 'claimed'; token: string; operation: AuthorizationOperationDocument }
  | { kind: 'terminal'; operation: AuthorizationOperationDocument }
  | { kind: 'missing' }
  /** A live lease: wait for it to expire. */
  | { kind: 'busy'; until: Date | null }
  /** Another repair holds it. */
  | { kind: 'conflict' };

const isUsableLease = (lease: unknown): boolean => {
  const record = progressRecord(lease);
  return record.until instanceof Date && !Number.isNaN(record.until.getTime()) && typeof record.token === 'string';
};

/**
 * D-4: take a pending operation for a recovery repair. One update stamps a fresh token and a database-clock lease,
 * stores the repair correlation and clears the recovery flag, and only over an expired lease whose correlation is
 * absent or already this repair (or, for a handover, exactly the parked repair named in `replaceRepairOperationId`).
 * A row whose stored lease is missing or unreadable is claimed by its own branch, pinned to the correlation observed.
 */
export async function claimOperationForRepair(
  crowi: Crowi,
  input: {
    id: Types.ObjectId;
    repairOperationId: Types.ObjectId;
    owner: LeaseOwnerIdentity;
    capability: RecoveryMaintenanceCapability;
    replaceRepairOperationId?: Types.ObjectId;
  },
): Promise<RepairClaimResult> {
  if (!isRecoveryMaintenanceCapability(input.capability)) throw new AuthorizationModelValidationError(MODULE, 'capability');
  return guarded(MODULE, async () => {
    const collection = compileAuthorizationOperation(crowi).collection;
    const token = newLeaseToken();
    // A handover names the parked repair it takes over; a resend of a handover whose answer was lost finds itself.
    const correlated = input.replaceRepairOperationId
      ? { $or: [{ 'progress.repairOperationId': input.replaceRepairOperationId }, { 'progress.repairOperationId': input.repairOperationId }] }
      : { $or: [{ 'progress.repairOperationId': null }, { 'progress.repairOperationId': input.repairOperationId }] };
    const update = [
      {
        $set: {
          lease: { owner: { $literal: input.owner }, token: { $literal: token }, until: leaseUntilFromNow },
          progress: {
            $mergeObjects: [{ $ifNull: ['$progress', {}] }, { repairOperationId: { $literal: input.repairOperationId }, repairMode: 'maintenance' }],
          },
          updatedAt: '$$NOW',
        },
      },
      { $unset: ['progress.recovery', 'progress.recoveryCode'] },
    ];
    const claimed = await collection.updateOne(
      { _id: input.id, state: 'pending', ...correlated, 'lease.until': { $type: 'date' }, $expr: { $lte: ['$lease.until', '$$NOW'] } },
      update,
    );
    let row = (await collection.findOne({ _id: input.id }, { readPreference: 'primary' })) as AuthorizationOperationDocument | null;
    if (claimed.matchedCount === 1 && row && row.lease?.token === token) return { kind: 'claimed', token, operation: row };
    if (!row) return { kind: 'missing' };
    if (row.state !== 'pending') return { kind: 'terminal', operation: row };
    const stored = readRepairCorrelation(row);
    const expectedHolder = input.replaceRepairOperationId ?? input.repairOperationId;
    if (stored && !stored.repairOperationId.equals(expectedHolder) && !stored.repairOperationId.equals(input.repairOperationId)) return { kind: 'conflict' };
    if (!stored && input.replaceRepairOperationId) return { kind: 'conflict' };
    if (isUsableLease(row.lease)) return { kind: 'busy', until: row.lease?.until ?? null };

    // Native corruption: no usable lease at all. Pinned to the correlation just observed, so nothing that moved in
    // between is taken over.
    const observed = progressRecord(row.progress).repairOperationId;
    const corrupt = await collection.updateOne(
      {
        _id: input.id,
        state: 'pending',
        'progress.repairOperationId': isObjectId(observed) ? observed : null,
        $or: [{ lease: null }, { 'lease.until': { $not: { $type: 'date' } } }, { 'lease.token': { $not: { $type: 'string' } } }],
      },
      update,
    );
    row = (await collection.findOne({ _id: input.id }, { readPreference: 'primary' })) as AuthorizationOperationDocument | null;
    if (corrupt.matchedCount === 1 && row && row.lease?.token === token) return { kind: 'claimed', token, operation: row };
    return { kind: 'busy', until: row?.lease?.until ?? null };
  });
}

/**
 * D-3 / D-4: take an operation that a recovery repair drove through its whole domain and left with a fixed obligation
 * candidate, only to finish its audit and invalidation. Pinned to the repair, to the candidate naming the same repair
 * and to an expired lease; the correlation and the recovery flag are left as they are.
 */
export async function claimRepairObligations(
  crowi: Crowi,
  input: { id: Types.ObjectId; repairOperationId: Types.ObjectId; owner: LeaseOwnerIdentity },
): Promise<{ kind: 'claimed'; token: string; operation: AuthorizationOperationDocument } | { kind: 'busy' } | { kind: 'not-claimable' }> {
  return guarded(MODULE, async () => {
    const collection = compileAuthorizationOperation(crowi).collection;
    const token = newLeaseToken();
    const claimed = await collection.updateOne(
      {
        _id: input.id,
        state: 'pending',
        'progress.repairOperationId': input.repairOperationId,
        'progress.repairObligationCandidate.repairOperationId': input.repairOperationId.toHexString(),
        $expr: { $lte: ['$lease.until', '$$NOW'] },
      },
      [{ $set: { lease: { owner: { $literal: input.owner }, token: { $literal: token }, until: leaseUntilFromNow }, updatedAt: '$$NOW' } }],
    );
    const row = (await collection.findOne({ _id: input.id }, { readPreference: 'primary' })) as AuthorizationOperationDocument | null;
    if (claimed.matchedCount === 1 && row?.lease?.token === token) return { kind: 'claimed', token, operation: row };
    if (row && row.state === 'pending' && isUsableLease(row.lease)) return { kind: 'busy' };
    return { kind: 'not-claimable' };
  });
}

/**
 * D-8: the latch an adopting repair stores on the operation whose region it takes over, before any Page changes. Only
 * the current token holder correlated with that repair can set it; it is never cleared afterwards.
 */
export async function latchRepairRegionAdoptedAway(
  crowi: Crowi,
  input: { id: Types.ObjectId; token: string; repairOperationId: Types.ObjectId },
): Promise<'latched' | 'lease-lost'> {
  return guarded(MODULE, async () => {
    const write = await compileAuthorizationOperation(crowi).collection.updateOne(
      { ...tokenFence(input.id, input.token), 'progress.repairOperationId': input.repairOperationId },
      [{ $set: { 'progress.repairRegionAdoptedAway': true, 'progress.firstDurableStep': true, updatedAt: '$$NOW' } }],
    );
    return write.matchedCount === 1 ? 'latched' : 'lease-lost';
  });
}

/** The pending operations a recovery repair is correlated with, from the primary in `_id` order (bounded). */
export async function findRepairCorrelatedOperations(
  crowi: Crowi,
  input: { repairOperationId: Types.ObjectId; limit?: number },
): Promise<readonly AuthorizationOperationDocument[]> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: RECOVERY_SCAN_LIMIT, max: RECOVERY_SCAN_MAX });
  return guarded(MODULE, async () => {
    const rows = await compileAuthorizationOperation(crowi)
      .collection.find({ 'progress.repairOperationId': input.repairOperationId }, { readPreference: 'primary', sort: { _id: 1 }, limit })
      .toArray();
    return Object.freeze(rows as unknown as AuthorizationOperationDocument[]);
  });
}
