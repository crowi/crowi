import type { Model, Types } from 'mongoose';
import { model, Schema } from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureCollectionAndIndexes } from './authorization-model-support';

/**
 * The durable envelope of a multi-document authorization change. This module owns only the shape and
 * the indexes; the operation protocol — begin, lease, progress, terminal state, resume — lives with the
 * sibling operations spec, which adds its sanctioned persistence functions to this same file so the Model
 * never leaves it.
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
