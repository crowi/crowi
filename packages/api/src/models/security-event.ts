/**
 * Append-only record of two-factor and passkey changes on an account. The Model never leaves
 * this file, and no factor or credential material is ever stored.
 */
import Debug from 'debug';
import { model, Schema, Types, type Model } from 'mongoose';
import type Crowi from 'src/crowi';

const debug = Debug('crowi:models:security-event');

export const SECURITY_EVENT_KINDS = [
  'two_factor.enabled',
  'two_factor.disabled',
  'two_factor.backup_codes_regenerated',
  'two_factor.backup_code_used',
  'two_factor.admin_reset',
  'passkey.registered',
  'passkey.renamed',
  'passkey.removed',
  'passkey.recovery',
  'passkey.authentication_rejected',
  'password_sign_in.admins_only_enabled',
  'password_sign_in.all_enabled',
] as const;

export type SecurityEventKind = (typeof SECURITY_EVENT_KINDS)[number];

const METADATA_VALUES = {
  factor: ['totp', 'backup', 'webauthn'],
  source: ['web', 'admin', 'operator'],
  rejection: ['verification', 'counter', 'conflict'],
} as const;

export interface SecurityEventMetadata {
  factor?: (typeof METADATA_VALUES.factor)[number];
  source?: (typeof METADATA_VALUES.source)[number];
  rejection?: (typeof METADATA_VALUES.rejection)[number];
}

export const SECURITY_EVENT_REASON_MAX_LENGTH = 500;

export interface SecurityEventInput {
  kind: SecurityEventKind;
  userId: Types.ObjectId | string;
  /** `null` for the operator CLI. */
  actorId: Types.ObjectId | string | null;
  outcome: 'succeeded' | 'failed';
  reason?: string;
  operationId?: string;
  metadata?: SecurityEventMetadata;
}

export type SecurityEventEntry = Readonly<{
  id: Types.ObjectId;
  kind: SecurityEventKind;
  userId: Types.ObjectId;
  actorId: Types.ObjectId | null;
  outcome: 'succeeded' | 'failed';
  reason: string | null;
  operationId: string | null;
  metadata: Readonly<SecurityEventMetadata>;
  at: Date;
}>;

interface SecurityEventRow {
  kind: SecurityEventKind;
  userId: Types.ObjectId;
  actorId: Types.ObjectId | null;
  outcome: 'succeeded' | 'failed';
  reason: string | null;
  operationId: string | null;
  metadata?: SecurityEventMetadata;
  at: Date;
}

const schema = new Schema<SecurityEventRow>({
  kind: { type: String, enum: SECURITY_EVENT_KINDS, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  actorId: { type: Schema.Types.ObjectId, default: null },
  outcome: { type: String, enum: ['succeeded', 'failed'], required: true },
  reason: { type: String, default: null },
  operationId: { type: String, default: null },
  metadata: { factor: { type: String }, source: { type: String }, rejection: { type: String } },
  at: { type: Date, required: true },
});
schema.index({ userId: 1, at: -1 });
schema.index({ at: -1 });

let compiled: Model<SecurityEventRow> | undefined;

function securityEventModel(_crowi: Crowi): Model<SecurityEventRow> {
  compiled ??= model<SecurityEventRow>('SecurityEvent', schema);
  return compiled;
}

/** Creates the collection and its indexes. */
export async function prepareSecurityEvents(crowi: Crowi): Promise<void> {
  await securityEventModel(crowi).init();
}

function validateMetadata(metadata: object): void {
  for (const [key, value] of Object.entries(metadata)) {
    const allowed: readonly string[] | undefined = Object.hasOwn(METADATA_VALUES, key) ? METADATA_VALUES[key as keyof typeof METADATA_VALUES] : undefined;
    if (!allowed || !allowed.includes(value as string)) {
      throw new RangeError('security event metadata is outside the allow-list');
    }
  }
}

/** Also the rule for an operator's reset reason. */
export function assertSecurityEventReason(reason: string): void {
  if (reason.trim() === '' || reason.length > SECURITY_EVENT_REASON_MAX_LENGTH) {
    throw new RangeError(`security event reason must be 1 to ${SECURITY_EVENT_REASON_MAX_LENGTH} characters`);
  }
}

export async function appendSecurityEvent(crowi: Crowi, input: SecurityEventInput): Promise<void> {
  if (input.reason !== undefined) assertSecurityEventReason(input.reason);
  if (input.metadata !== undefined) validateMetadata(input.metadata);
  await securityEventModel(crowi).create({
    kind: input.kind,
    userId: input.userId,
    actorId: input.actorId,
    outcome: input.outcome,
    reason: input.reason ?? null,
    operationId: input.operationId ?? null,
    metadata: input.metadata,
    at: new Date(),
  });
}

/** For a change that has already been written: a failed append is logged, never thrown. Returns whether the row exists. */
export async function tryAppendSecurityEvent(crowi: Crowi, input: SecurityEventInput): Promise<boolean> {
  try {
    await appendSecurityEvent(crowi, input);
    return true;
  } catch (err) {
    debug('failed to append %s for user %s: %s', input.kind, String(input.userId), (err as Error).name);
    return false;
  }
}

export async function listSecurityEvents(crowi: Crowi, { userId, limit }: { userId: Types.ObjectId | string; limit: number }): Promise<SecurityEventEntry[]> {
  const rows = await securityEventModel(crowi)
    .find({ userId: new Types.ObjectId(userId) })
    .sort({ at: -1, _id: -1 })
    .limit(limit)
    .lean()
    .exec();
  return rows.map((row) => ({
    id: row._id,
    kind: row.kind,
    userId: row.userId,
    actorId: row.actorId,
    outcome: row.outcome,
    reason: row.reason,
    operationId: row.operationId,
    metadata: { ...row.metadata },
    at: row.at,
  }));
}
