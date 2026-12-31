import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, isObjectId } from './authorization-model-support';

const MODULE = 'access-change-plan';

/**
 * A stored permission-change plan. The immutable fields are written once by `createAccessChangePlan`; the CAS
 * fields (`state`, `latestReview`, `execution`, `rejection`, `staleReason`) move only through the closed functions
 * below, each of which names the exact row state it may leave. The structured payloads (`command`, `expected`,
 * `before`, `after`, `diff`, `impact`, `risk`) are opaque to this module: the plan service owns their shape.
 */
export type AccessChangePlanState = 'proposed' | 'stale' | 'rejected' | 'expired' | 'executing' | 'completed' | 'failed';
export type AccessChangeStaleReason = 'no-actionable-manager' | 'evidence-changed' | 'restore-source-conflict';

export interface AccessChangePlanCredential {
  kind: 'web' | 'pat' | 'oauth';
  tokenId?: string;
  clientId?: string;
  scopes: readonly string[];
}

export interface AccessChangeReviewRecord {
  reviewId: Types.ObjectId;
  approverId: Types.ObjectId;
  reviewDigest: string;
  validUntil: Date;
  [field: string]: unknown;
}

export interface AccessChangeExecutionRecord {
  executionId: Types.ObjectId;
  [field: string]: unknown;
}

export interface AccessChangeRejection {
  actorId: Types.ObjectId;
  at: Date;
}

export interface AccessChangePlanDocument {
  version: 1;
  _id: Types.ObjectId;
  proposerId: Types.ObjectId;
  credential: AccessChangePlanCredential;
  creationKey: string;
  requestFingerprint: string;
  command: Record<string, unknown>;
  expected: Record<string, unknown>;
  before: unknown;
  after: unknown;
  diff: Record<string, unknown>;
  impact: Record<string, unknown>;
  risk: Record<string, unknown>;
  digest: string;
  createdAt: Date;
  expiresAt: Date;
  restoreOfOperationId: string | null;
  state: AccessChangePlanState;
  latestReview: AccessChangeReviewRecord | null;
  execution: (AccessChangeExecutionRecord & { operationId?: Types.ObjectId; admissionFailure?: AccessChangeAdmissionFailure }) | null;
  rejection: AccessChangeRejection | null;
  staleReason: AccessChangeStaleReason | null;
}

export interface AccessChangeAdmissionFailure {
  failureCode: 'command-rejected' | 'recovery-closed';
  operationFailureCode: string;
}

const STATES: readonly AccessChangePlanState[] = ['proposed', 'stale', 'rejected', 'expired', 'executing', 'completed', 'failed'];
const STALE_REASONS: readonly AccessChangeStaleReason[] = ['no-actionable-manager', 'evidence-changed', 'restore-source-conflict'];

const planSchema = new Schema<AccessChangePlanDocument>(
  {
    version: { type: Number, required: true },
    proposerId: { type: Schema.Types.ObjectId, required: true },
    credential: { type: Schema.Types.Mixed, required: true },
    creationKey: { type: String, required: true },
    requestFingerprint: { type: String, required: true },
    command: { type: Schema.Types.Mixed, required: true },
    expected: { type: Schema.Types.Mixed, required: true },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    diff: { type: Schema.Types.Mixed, required: true },
    impact: { type: Schema.Types.Mixed, required: true },
    risk: { type: Schema.Types.Mixed, required: true },
    digest: { type: String, required: true },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    restoreOfOperationId: { type: String, default: null },
    state: { type: String, enum: STATES, required: true },
    latestReview: { type: Schema.Types.Mixed, default: null },
    execution: { type: Schema.Types.Mixed, default: null },
    rejection: { type: Schema.Types.Mixed, default: null },
    staleReason: { type: String, default: null },
  },
  { autoIndex: false, autoCreate: false, minimize: false, versionKey: false },
);

// `execution.operationId` is absent until attach (never null), so the unique index is partial on its type;
// sparse would be accepted by Mongo but is not something the index bootstrap can verify.
const OPERATION_ID_PARTIAL = { 'execution.operationId': { $type: 'objectId' } } as const;
planSchema.index({ proposerId: 1, creationKey: 1 }, { unique: true });
planSchema.index({ 'execution.operationId': 1 }, { unique: true, partialFilterExpression: OPERATION_ID_PARTIAL });
planSchema.index({ proposerId: 1, state: 1, expiresAt: 1, _id: 1 });

let compiled: Model<AccessChangePlanDocument> | undefined;

/** Lazy single compile: only this file's sanctioned APIs reach it, and the Model never leaves the closure. */
function compileAccessChangePlan(_crowi: Crowi) {
  compiled ??= model('AccessChangePlan', planSchema) as unknown as Model<AccessChangePlanDocument>;
  return compiled;
}

export async function ensureAccessChangePlanIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileAccessChangePlan(crowi), [
    { key: { proposerId: 1, creationKey: 1 }, unique: true },
    { key: { 'execution.operationId': 1 }, unique: true, partialFilterExpression: OPERATION_ID_PARTIAL },
    { key: { proposerId: 1, state: 1, expiresAt: 1, _id: 1 } },
  ]);
}

const requireObjectId = (value: unknown, field: string): Types.ObjectId => {
  if (!isObjectId(value)) throw new AuthorizationModelValidationError(MODULE, `${field} must be an ObjectId`);
  return value;
};

const requireDate = (value: unknown, field: string): Date => {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new AuthorizationModelValidationError(MODULE, `${field} must be a valid Date`);
  return value;
};

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value === '') throw new AuthorizationModelValidationError(MODULE, `${field} must be a non-empty string`);
  return value;
};

/** Insert a freshly proposed plan. A concurrent request with the same `{ proposerId, creationKey }` reports `duplicate-key`. */
export async function createAccessChangePlan(crowi: Crowi, doc: AccessChangePlanDocument): Promise<'created' | 'duplicate-key'> {
  if (doc.version !== 1) throw new AuthorizationModelValidationError(MODULE, 'unsupported version');
  if (doc.state !== 'proposed') throw new AuthorizationModelValidationError(MODULE, 'a new plan is proposed');
  if (doc.latestReview !== null || doc.execution !== null || doc.rejection !== null || doc.staleReason !== null) {
    throw new AuthorizationModelValidationError(MODULE, 'a new plan carries no review, execution, rejection or stale reason');
  }
  requireObjectId(doc._id, '_id');
  requireObjectId(doc.proposerId, 'proposerId');
  requireString(doc.creationKey, 'creationKey');
  requireString(doc.digest, 'digest');
  requireDate(doc.createdAt, 'createdAt');
  requireDate(doc.expiresAt, 'expiresAt');
  return guarded(MODULE, async () => {
    try {
      await compileAccessChangePlan(crowi).collection.insertOne({ ...doc });
      return 'created' as const;
    } catch (err) {
      if (isDuplicateKeyError(err)) return 'duplicate-key' as const;
      throw err;
    }
  });
}

export async function readAccessChangePlan(crowi: Crowi, planId: Types.ObjectId): Promise<AccessChangePlanDocument | null> {
  requireObjectId(planId, 'planId');
  return guarded(MODULE, async () => compileAccessChangePlan(crowi).findOne({ _id: planId }).read('primary').lean<AccessChangePlanDocument | null>().exec());
}

export async function readAccessChangePlanByCreationKey(
  crowi: Crowi,
  input: { proposerId: Types.ObjectId; creationKey: string },
): Promise<AccessChangePlanDocument | null> {
  requireObjectId(input.proposerId, 'proposerId');
  requireString(input.creationKey, 'creationKey');
  return guarded(MODULE, async () =>
    compileAccessChangePlan(crowi)
      .findOne({ proposerId: input.proposerId, creationKey: input.creationKey })
      .read('primary')
      .lean<AccessChangePlanDocument | null>()
      .exec(),
  );
}

/** The proposer's unexpired `proposed` plans, counted up to 21 so a caller can compare against its quota. */
export async function countOpenAccessChangePlans(crowi: Crowi, proposerId: Types.ObjectId, now: Date): Promise<number> {
  requireObjectId(proposerId, 'proposerId');
  requireDate(now, 'now');
  return guarded(MODULE, async () =>
    compileAccessChangePlan(crowi)
      .countDocuments({ proposerId, state: 'proposed', expiresAt: { $gt: now } }, { limit: 21 })
      .read('primary'),
  );
}

/** The rows of `planIds`, in no particular order; an id with no row is left out. */
export async function readAccessChangePlans(crowi: Crowi, planIds: readonly Types.ObjectId[]): Promise<AccessChangePlanDocument[]> {
  planIds.forEach((planId) => requireObjectId(planId, 'planIds'));
  return guarded(MODULE, async () =>
    compileAccessChangePlan(crowi)
      .find({ _id: { $in: [...planIds] } })
      .read('primary')
      .lean<AccessChangePlanDocument[]>()
      .exec(),
  );
}

/** The plans whose execution has not been settled, in `_id` order, `limit` at a time from `after`. */
export async function readExecutingAccessChangePlans(
  crowi: Crowi,
  input: { after: Types.ObjectId | null; limit: number },
): Promise<AccessChangePlanDocument[]> {
  if (input.after !== null) requireObjectId(input.after, 'after');
  return guarded(MODULE, async () =>
    compileAccessChangePlan(crowi)
      .find({ state: 'executing', ...(input.after ? { _id: { $gt: input.after } } : {}) })
      .sort({ _id: 1 })
      .limit(input.limit)
      .read('primary')
      .lean<AccessChangePlanDocument[]>()
      .exec(),
  );
}

/** How many of `planIds` still wait for approval: `proposed` and unexpired. */
export async function countPendingAccessChangePlans(crowi: Crowi, planIds: readonly Types.ObjectId[], now: Date): Promise<number> {
  planIds.forEach((planId) => requireObjectId(planId, 'planIds'));
  requireDate(now, 'now');
  return guarded(MODULE, async () =>
    compileAccessChangePlan(crowi)
      .countDocuments({ _id: { $in: [...planIds] }, state: 'proposed', expiresAt: { $gt: now } })
      .read('primary'),
  );
}

type Cas = { planId: Types.ObjectId };

async function compareAndSet(crowi: Crowi, filter: Record<string, unknown>, set: Record<string, unknown>): Promise<boolean> {
  return guarded(MODULE, async () => {
    const result = await compileAccessChangePlan(crowi).collection.updateOne(filter, { $set: set });
    return result.matchedCount === 1;
  });
}

/** `proposed` -> `expired`, only once the primary's clock has reached `expiresAt`. */
export async function expireAccessChangePlan(crowi: Crowi, input: Cas & { now: Date }): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireDate(input.now, 'now');
  return compareAndSet(crowi, { _id: input.planId, state: 'proposed', expiresAt: { $lte: input.now } }, { state: 'expired' });
}

/** `proposed` -> `stale` for the digest the caller evaluated against. */
export async function staleAccessChangePlan(crowi: Crowi, input: Cas & { digest: string; reason: AccessChangeStaleReason; now: Date }): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireString(input.digest, 'digest');
  requireDate(input.now, 'now');
  if (!STALE_REASONS.includes(input.reason)) throw new AuthorizationModelValidationError(MODULE, 'unknown stale reason');
  return compareAndSet(
    crowi,
    { _id: input.planId, state: 'proposed', digest: input.digest, expiresAt: { $gt: input.now } },
    { state: 'stale', staleReason: input.reason },
  );
}

/** Replace `latestReview` on a live `proposed` plan whose digest the review evaluated. */
export async function storeAccessChangeReview(crowi: Crowi, input: Cas & { digest: string; review: AccessChangeReviewRecord; now: Date }): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireString(input.digest, 'digest');
  requireDate(input.now, 'now');
  return compareAndSet(crowi, { _id: input.planId, state: 'proposed', digest: input.digest, expiresAt: { $gt: input.now } }, { latestReview: input.review });
}

/** `proposed` -> `executing` for the review the approver holds. `execution.operationId` stays absent until attach. */
export async function claimAccessChangeExecution(
  crowi: Crowi,
  input: Cas & {
    digest: string;
    reviewId: Types.ObjectId;
    approverId: Types.ObjectId;
    reviewDigest: string;
    now: Date;
    execution: AccessChangeExecutionRecord;
  },
): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireObjectId(input.reviewId, 'reviewId');
  requireObjectId(input.approverId, 'approverId');
  requireString(input.digest, 'digest');
  requireString(input.reviewDigest, 'reviewDigest');
  requireDate(input.now, 'now');
  requireObjectId(input.execution?.executionId, 'execution.executionId');
  if ('operationId' in input.execution) throw new AuthorizationModelValidationError(MODULE, 'execution.operationId is attached later');
  return compareAndSet(
    crowi,
    {
      _id: input.planId,
      state: 'proposed',
      digest: input.digest,
      'latestReview.reviewId': input.reviewId,
      'latestReview.approverId': input.approverId,
      'latestReview.reviewDigest': input.reviewDigest,
      'latestReview.validUntil': { $gt: input.now },
      expiresAt: { $gt: input.now },
    },
    { state: 'executing', execution: { ...input.execution } },
  );
}

/** Record the operation an execution drives. Re-attaching the same operation is true; any other operation is refused. */
export async function attachAccessChangeOperation(crowi: Crowi, input: Cas & { executionId: Types.ObjectId; operationId: Types.ObjectId }): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireObjectId(input.executionId, 'executionId');
  requireObjectId(input.operationId, 'operationId');
  return compareAndSet(
    crowi,
    {
      _id: input.planId,
      state: 'executing',
      'execution.executionId': input.executionId,
      $or: [{ 'execution.operationId': { $exists: false } }, { 'execution.operationId': input.operationId }],
    },
    { 'execution.operationId': input.operationId },
  );
}

/**
 * `executing` -> `completed` | `failed`. A refusal that created no operation settles `failed` with
 * `admissionFailure`, and only while no operation is attached.
 */
export async function settleAccessChangePlan(
  crowi: Crowi,
  input: Cas & { executionId: Types.ObjectId; state: 'completed' | 'failed'; admissionFailure?: AccessChangeAdmissionFailure },
): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireObjectId(input.executionId, 'executionId');
  if (input.state !== 'completed' && input.state !== 'failed') throw new AuthorizationModelValidationError(MODULE, 'settle to completed or failed');
  const filter: Record<string, unknown> = { _id: input.planId, state: 'executing', 'execution.executionId': input.executionId };
  const set: Record<string, unknown> = { state: input.state };
  if (input.admissionFailure) {
    if (input.state !== 'failed') throw new AuthorizationModelValidationError(MODULE, 'an admission failure settles failed');
    requireString(input.admissionFailure.operationFailureCode, 'operationFailureCode');
    filter['execution.operationId'] = { $exists: false };
    set['execution.admissionFailure'] = { failureCode: input.admissionFailure.failureCode, operationFailureCode: input.admissionFailure.operationFailureCode };
  }
  return compareAndSet(crowi, filter, set);
}

/** `proposed` -> `rejected` for the digest the rejecter saw. */
export async function rejectAccessChangePlan(crowi: Crowi, input: Cas & { digest: string; rejection: AccessChangeRejection; now: Date }): Promise<boolean> {
  requireObjectId(input.planId, 'planId');
  requireString(input.digest, 'digest');
  requireDate(input.now, 'now');
  requireObjectId(input.rejection?.actorId, 'rejection.actorId');
  requireDate(input.rejection?.at, 'rejection.at');
  return compareAndSet(
    crowi,
    { _id: input.planId, state: 'proposed', digest: input.digest, expiresAt: { $gt: input.now } },
    { state: 'rejected', rejection: { actorId: input.rejection.actorId, at: input.rejection.at } },
  );
}
