import type { Model } from 'mongoose';
import { model, Schema, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertLiveImportStep, type ImportStepContext, SYSTEM_IMPORT_AUDIT_DETAIL } from 'src/service/import/authority';
import { type AuthorizationAuditProposal, isAuthorizationAuditProposal } from './authorization-audit-proposal';
import { AuthorizationModelValidationError, ensureCollectionAndIndexes, guarded, isObjectId, resolveLimit } from './authorization-model-support';

const MODULE = 'authorization-audit-event';

const AUDIT_PAGE_LIMIT = 100;
const AUDIT_PAGE_MAX = 200;
const CURSOR_MAX_LENGTH = 512;

/**
 * The administrators-only record of Role, membership, external-key and root-policy changes, of what an
 * administrator did to a user's credentials and email address, and of an administrator cancelling a pending
 * page creation. It is kept out of page history, activity and notifications so Role and membership
 * information never reaches ordinary users. Append-only: one row per operation, keyed by the operation id,
 * so a resumed operation converges on the row it already wrote.
 *
 * Like the authority models, its Model never leaves this file and no plugin can be handed it. That is a
 * visibility boundary only; the audit trail is not an input to any authorization decision.
 */

const AUTHORIZATION_AUDIT_KINDS = [
  'role.create',
  'role.update',
  'role.delete',
  'membership.add',
  'membership.remove',
  'external-key.set',
  'external-key.unset',
  'root-policy.replace',
  'recovery.repair',
  'user.password-reset',
  'user.identity-unlink',
  'user.email-change',
  'page-creation.cancel',
  'link-claim.add',
  'link-claim.remove',
  'link-share.regenerate',
  'user.import',
  'page.import',
] as const;

export type AuthorizationAuditKind = (typeof AUTHORIZATION_AUDIT_KINDS)[number];
export type AuthorizationAuditOutcome = 'succeeded' | 'failed' | 'refused';

interface AuditTarget {
  roleId?: Types.ObjectId;
  userId?: Types.ObjectId;
  policyId?: Types.ObjectId;
  pageId?: Types.ObjectId;
  operationId?: Types.ObjectId;
  provider?: string;
}

type TargetIdKey = 'roleId' | 'userId' | 'policyId' | 'pageId' | 'operationId';
const TARGET_ID_KEYS: readonly TargetIdKey[] = ['roleId', 'userId', 'policyId', 'pageId', 'operationId'];
type AuditTargetInput = Partial<Record<TargetIdKey, Types.ObjectId>> & { provider?: string };

interface AuditFields {
  at: Date;
  /** `null` only with `detail: 'system-import'`. */
  actorId: Types.ObjectId | null;
  kind: AuthorizationAuditKind;
  target: AuditTarget;
  operationId: string;
  outcome: AuthorizationAuditOutcome;
  detail?: string | null;
  proposal?: AuthorizationAuditProposal | null;
}

type AuditRow = AuditFields & { _id: Types.ObjectId };

const auditSchema = new Schema<AuditFields>(
  {
    at: { type: Date, required: true },
    actorId: { type: Schema.Types.ObjectId, default: null },
    kind: { type: String, enum: AUTHORIZATION_AUDIT_KINDS, required: true },
    target: {
      roleId: { type: Schema.Types.ObjectId },
      userId: { type: Schema.Types.ObjectId },
      policyId: { type: Schema.Types.ObjectId },
      pageId: { type: Schema.Types.ObjectId },
      operationId: { type: Schema.Types.ObjectId },
      provider: { type: String },
    },
    operationId: { type: String, required: true },
    outcome: { type: String, enum: ['succeeded', 'failed', 'refused'], required: true },
    detail: { type: String, default: null },
    proposal: { type: Schema.Types.Mixed, default: null },
  },
  { autoIndex: false, autoCreate: false },
);
auditSchema.index({ operationId: 1 }, { unique: true });
auditSchema.index({ at: -1, _id: -1 });
auditSchema.index({ 'target.roleId': 1, at: -1, _id: -1 });

let compiled: Model<AuditFields> | undefined;

function compileAuthorizationAuditEvent(_crowi: Crowi) {
  compiled ??= model('AuthorizationAuditEvent', auditSchema) as unknown as Model<AuditFields>;
  return compiled;
}

export async function ensureAuthorizationAuditEventIndexes(crowi: Crowi): Promise<void> {
  await ensureCollectionAndIndexes(MODULE, compileAuthorizationAuditEvent(crowi), [
    { key: { operationId: 1 }, unique: true },
    { key: { at: -1, _id: -1 } },
    { key: { 'target.roleId': 1, at: -1, _id: -1 } },
  ]);
}

/** One audit row as the read hands it out: plain and frozen, with nothing that can write. */
export type AuthorizationAuditEventEntry = Readonly<{
  id: Types.ObjectId;
  at: Date;
  actorId: Types.ObjectId | null;
  kind: AuthorizationAuditKind;
  target: Readonly<AuditTargetInput>;
  operationId: string;
  outcome: AuthorizationAuditOutcome;
  detail: string | null;
  proposal: Readonly<AuthorizationAuditProposal> | null;
}>;

export interface AppendAuthorizationAuditEventInput {
  operationId: string;
  at: Date;
  actorId: Types.ObjectId | null;
  kind: AuthorizationAuditKind;
  target: AuditTargetInput;
  outcome: AuthorizationAuditOutcome;
  detail?: string;
  proposal?: AuthorizationAuditProposal;
}

const OPERATION_ID = /^[0-9a-f]{24}$/;
const DETAIL = /^[a-z0-9-]{1,64}$/;

/** A null actor is accepted only for the row the live import step itself must leave. */
function isOwnImportRow(entry: AppendAuthorizationAuditEventInput, context: ImportStepContext | undefined): boolean {
  if (!context || entry.detail !== SYSTEM_IMPORT_AUDIT_DETAIL) return false;
  const { step, session } = assertLiveImportStep(context);
  if (entry.at.toISOString() !== session.executionAt || entry.outcome !== 'succeeded') return false;
  const target = Object.entries(entry.target ?? {}).filter(([, value]) => value !== undefined);
  const targetIs = (expected: Record<string, string>) =>
    target.length === Object.keys(expected).length && target.every(([key, value]) => isObjectId(value) && expected[key] === value.toHexString());
  switch (step.kind) {
    case 'person.create':
      return entry.kind === 'user.import' && entry.operationId === step.auditOperationId && targetIs({ userId: step.userId });
    case 'role.create':
      return entry.kind === 'role.create' && entry.operationId === step.operationId && targetIs({ roleId: step.roleId });
    case 'membership.add':
      return entry.kind === 'membership.add' && entry.operationId === step.operationId && targetIs({ roleId: step.roleId, userId: step.userId });
    case 'page.create': {
      const own = step.policy.kind === 'own' ? step.policy.allocation : null;
      return (
        entry.kind === 'page.import' &&
        entry.operationId === (own ? own.operationId : step.page.creationId) &&
        targetIs({ pageId: step.page.pageId, policyId: own ? own.policyId : step.parentScope.policyId })
      );
    }
    default:
      return false;
  }
}

function validateAppend(entry: AppendAuthorizationAuditEventInput, context?: ImportStepContext): void {
  const reject = (reason: string): never => {
    throw new AuthorizationModelValidationError(MODULE, reason);
  };
  if (typeof entry?.operationId !== 'string' || !OPERATION_ID.test(entry.operationId)) reject('operationId');
  if (!(entry.at instanceof Date) || Number.isNaN(entry.at.getTime())) reject('at');
  if (entry.actorId === null ? !isOwnImportRow(entry, context) : !isObjectId(entry.actorId)) reject('actorId');
  if (entry.actorId !== null && (entry.detail === SYSTEM_IMPORT_AUDIT_DETAIL || entry.kind === 'user.import' || entry.kind === 'page.import')) {
    reject('detail');
  }
  if (!(AUTHORIZATION_AUDIT_KINDS as readonly string[]).includes(entry.kind)) reject('kind');
  if (!['succeeded', 'failed', 'refused'].includes(entry.outcome)) reject('outcome');
  if (entry.detail !== undefined && (typeof entry.detail !== 'string' || !DETAIL.test(entry.detail))) reject('detail');
  if (entry.proposal !== undefined && !isAuthorizationAuditProposal(entry.proposal)) reject('proposal');
  const target = entry.target;
  if (typeof target !== 'object' || target === null) reject('target');
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined) continue;
    if (key === 'provider') {
      if (typeof value !== 'string') reject('target');
    } else if (!(TARGET_ID_KEYS as readonly string[]).includes(key) || !isObjectId(value)) {
      reject('target');
    }
  }
}

/**
 * Append the audit row for one operation. The operation id is the row's identity: a second append for
 * the same operation (a resumed operation after a crash) finds the first row and writes nothing.
 */
export async function appendAuthorizationAuditEvent(
  crowi: Crowi,
  entry: AppendAuthorizationAuditEventInput,
  importContext?: ImportStepContext,
): Promise<'appended' | 'existing'> {
  validateAppend(entry, importContext);
  const target: Record<string, unknown> = {};
  for (const key of [...TARGET_ID_KEYS, 'provider'] as const) {
    if (entry.target[key] !== undefined) target[key] = entry.target[key];
  }
  return guarded(MODULE, async () => {
    const result = await compileAuthorizationAuditEvent(crowi).collection.updateOne(
      { operationId: entry.operationId },
      {
        $setOnInsert: {
          at: entry.at,
          actorId: entry.actorId,
          kind: entry.kind,
          target,
          operationId: entry.operationId,
          outcome: entry.outcome,
          detail: entry.detail ?? null,
          ...(entry.proposal ? { proposal: { ...entry.proposal } } : {}),
        },
      },
      { upsert: true },
    );
    return result.upsertedCount === 1 ? 'appended' : 'existing';
  });
}

/** The keyset position a page of audit rows ends at, and the Role filter it was read under. */
export type AuthorizationAuditCursor = { v: 1; roleId: string | null; after: { at: string; id: string } };

/** A cursor this module did not produce, or one read under a different Role filter. */
const cursorError = (reason: string): AuthorizationModelValidationError => new AuthorizationModelValidationError(MODULE, `cursor: ${reason}`);

const isRecord = (value: unknown): value is Record<string, unknown> => value != null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const isCanonicalObjectId = (value: unknown): value is string => typeof value === 'string' && OPERATION_ID.test(value) && Types.ObjectId.isValid(value);
const isCanonicalDate = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
};

export function encodeAuthorizationAuditCursor(cursor: AuthorizationAuditCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, roleId: cursor.roleId, after: { at: cursor.after.at, id: cursor.after.id } }), 'utf8').toString('base64url');
}

/**
 * Decode a cursor strictly: canonical base64url, exact keys, version 1, a canonical ISO date and lowercase
 * ids, and a Role filter equal to the request's (`null` when the request has none).
 */
export function decodeAuthorizationAuditCursor(raw: string, roleId: string | null): AuthorizationAuditCursor {
  if (typeof raw !== 'string' || raw.length === 0) throw cursorError('bad length');
  if (raw.length > CURSOR_MAX_LENGTH) throw cursorError('too long');
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw cursorError('not canonical base64url');
  let parsed: unknown;
  try {
    const decoded = Buffer.from(raw, 'base64url');
    if (decoded.toString('base64url') !== raw) throw new Error('non-canonical');
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch {
    throw cursorError('not decodable');
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, ['after', 'roleId', 'v'])) throw cursorError('bad shape');
  if (parsed.v !== 1) throw cursorError('unsupported version');
  if (parsed.roleId !== null && !isCanonicalObjectId(parsed.roleId)) throw cursorError('bad role');
  if (parsed.roleId !== roleId) throw cursorError('role filter mismatch');
  const after = parsed.after;
  if (!isRecord(after) || !hasExactKeys(after, ['at', 'id']) || !isCanonicalDate(after.at) || !isCanonicalObjectId(after.id)) {
    throw cursorError('bad after');
  }
  return { v: 1, roleId: parsed.roleId as string | null, after: { at: after.at, id: after.id } };
}

const toEntry = (row: AuditRow): AuthorizationAuditEventEntry => {
  const target: AuditTargetInput = {};
  for (const key of TARGET_ID_KEYS) {
    const value = row.target?.[key];
    if (isObjectId(value)) target[key] = value;
  }
  if (typeof row.target?.provider === 'string') target.provider = row.target.provider;
  return Object.freeze({
    id: row._id,
    at: row.at,
    actorId: row.actorId ?? null,
    kind: row.kind,
    target: Object.freeze(target),
    operationId: row.operationId,
    outcome: row.outcome,
    detail: row.detail ?? null,
    proposal: isAuthorizationAuditProposal(row.proposal) ? Object.freeze({ ...row.proposal }) : null,
  });
};

/**
 * Newest first, `(at, _id)` descending, from the primary, optionally only the rows about one Role. A page
 * ends strictly before its cursor, so no row appears twice; `next` is the last row's position, or `null`
 * when this read reached the end. It is not a snapshot: a row appended later with a newer time shows up on
 * a fresh read from the top, and one appended late with an older time can appear on a later page.
 */
export async function readAuthorizationAuditEvents(
  crowi: Crowi,
  input: { after?: AuthorizationAuditCursor; limit?: number; roleId?: Types.ObjectId } = {},
): Promise<{ items: readonly AuthorizationAuditEventEntry[]; next: AuthorizationAuditCursor | null }> {
  const limit = resolveLimit(MODULE, input.limit, { fallback: AUDIT_PAGE_LIMIT, max: AUDIT_PAGE_MAX });
  const roleHex = input.roleId ? input.roleId.toHexString() : null;
  if (input.after && input.after.roleId !== roleHex) throw new AuthorizationModelValidationError(MODULE, 'cursor role filter mismatch');
  return guarded(MODULE, async () => {
    const clauses: Record<string, unknown>[] = [];
    if (input.roleId) clauses.push({ 'target.roleId': input.roleId });
    if (input.after) {
      const at = new Date(input.after.after.at);
      const id = new Types.ObjectId(input.after.after.id);
      clauses.push({ $or: [{ at: { $lt: at } }, { at, _id: { $lt: id } }] });
    }
    const filter = clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0] : { $and: clauses };
    const rows = await compileAuthorizationAuditEvent(crowi)
      .find(filter)
      .sort({ at: -1, _id: -1 })
      .limit(limit + 1)
      .read('primary')
      .lean<AuditRow[]>()
      .exec();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last ? { v: 1 as const, roleId: roleHex, after: { at: last.at.toISOString(), id: last._id.toHexString() } } : null;
    return Object.freeze({ items: Object.freeze(page.map(toEntry)), next });
  });
}

/**
 * The audit row an operation id names, from the primary, or `null`. The operation id is the row's unique identity,
 * so a repair compares what it would append with what is already there before it reports an obligation done.
 */
export async function readAuthorizationAuditEventByOperationId(crowi: Crowi, operationId: string): Promise<AuthorizationAuditEventEntry | null> {
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) throw new AuthorizationModelValidationError(MODULE, 'operationId');
  return guarded(MODULE, async () => {
    const row = await compileAuthorizationAuditEvent(crowi).findOne({ operationId }).read('primary').lean<AuditRow | null>().exec();
    return row ? toEntry(row) : null;
  });
}
