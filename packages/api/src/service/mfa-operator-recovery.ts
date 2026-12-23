/**
 * The operator's way back into an account locked out of two-factor authentication:
 * names one account and removes its second factor through `resetAllCredentials`.
 */
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertSecurityEventReason } from 'src/models/security-event';
import { USER_UNIQUE_COLLATION, type UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';

import { resetAllCredentials } from './mfa-reset';

/** Leaf paths only: selecting the parent `mfa` would also load the `select: false` secrets under it. */
export const TWO_FACTOR_RECOVERY_USER_PROJECTION = '_id username email name status mfa.totp.enabledAt';

export type TwoFactorRecoveryIdentifierKind = 'id' | 'email' | 'username';
export type TwoFactorRecoveryStatus = 'registered' | 'active' | 'suspended' | 'deleted' | 'invited' | 'unknown';

export type TwoFactorRecoveryTarget = {
  userId: string;
  username: string;
  email: string;
  name: string;
  status: TwoFactorRecoveryStatus;
  twoFactorEnabled: boolean;
};

export type ResolveTwoFactorRecoveryTargetResult =
  | { ok: true; target: TwoFactorRecoveryTarget }
  | { ok: false; reason: 'invalid-identifier' | 'user-not-found' };

/** By shape, not by the username write grammar: an older installer allowed `.` in usernames. */
export function classifyTwoFactorRecoveryIdentifier(identifier: string): TwoFactorRecoveryIdentifierKind | null {
  if (identifier.trim() === '') return null;
  if (/^[0-9a-f]{24}$/i.test(identifier)) return 'id';
  return identifier.includes('@') ? 'email' : 'username';
}

function statusOf(crowi: Crowi, status: number): TwoFactorRecoveryStatus {
  const User = crowi.model('User');
  const names = new Map<number, TwoFactorRecoveryStatus>([
    [User.STATUS_REGISTERED, 'registered'],
    [User.STATUS_ACTIVE, 'active'],
    [User.STATUS_SUSPENDED, 'suspended'],
    [User.STATUS_DELETED, 'deleted'],
    [User.STATUS_INVITED, 'invited'],
  ]);
  return names.get(status) ?? 'unknown';
}

const targetOf = (crowi: Crowi, user: UserDocument): TwoFactorRecoveryTarget => ({
  userId: String(user._id),
  username: user.username ?? '',
  email: user.email ?? '',
  name: user.name ?? '',
  status: statusOf(crowi, user.status),
  twoFactorEnabled: isTotpEnabled(user),
});

const findById = (crowi: Crowi, userId: string) => crowi.model('User').findById(userId).select(TWO_FACTOR_RECOVERY_USER_PROJECTION).read('primary').exec();

export async function resolveTwoFactorRecoveryTarget(crowi: Crowi, input: { identifier: string }): Promise<ResolveTwoFactorRecoveryTargetResult> {
  const kind = classifyTwoFactorRecoveryIdentifier(input.identifier);
  if (!kind) return { ok: false, reason: 'invalid-identifier' };

  // The unique indexes fold case, so the lookup has to use the same collation.
  const user =
    kind === 'id'
      ? await findById(crowi, input.identifier)
      : await crowi
          .model('User')
          .findOne({ [kind]: input.identifier }, null, { collation: USER_UNIQUE_COLLATION })
          .select(TWO_FACTOR_RECOVERY_USER_PROJECTION)
          .read('primary')
          .exec();
  return user ? { ok: true, target: targetOf(crowi, user) } : { ok: false, reason: 'user-not-found' };
}

export type DisableTwoFactorByOperatorInput = { userId: string; reason: string; actorId?: string; operationId?: string };

export type DisableTwoFactorByOperatorResult =
  /** `linkedProviders` still sign in after the reset; `null` when they could not be read. */
  | { ok: true; changed: true; auditRecorded: boolean; linkedProviders: string[] | null }
  | { ok: true; changed: false }
  | { ok: false; reason: 'user-not-found' | 'invalid-reason' };

function isValidReason(reason: string): boolean {
  try {
    assertSecurityEventReason(reason);
    return true;
  } catch {
    return false;
  }
}

/** Unlinking is left to the operator: an account without a password could no longer sign in. */
async function readLinkedProviders(crowi: Crowi, userId: string): Promise<string[] | null> {
  try {
    const identities = await crowi.model('UserIdentity').find({ userId }).read('primary').lean();
    return identities.map((identity) => identity.provider).sort();
  } catch {
    return null;
  }
}

/**
 * Writes nothing unless two-factor is enabled: the reset ends every credential of
 * the account, so it must not run for an account that has no second factor.
 */
export async function disableTwoFactorByOperator(crowi: Crowi, input: DisableTwoFactorByOperatorInput): Promise<DisableTwoFactorByOperatorResult> {
  const { userId, reason, actorId, operationId } = input;
  if (!Types.ObjectId.isValid(userId)) return { ok: false, reason: 'user-not-found' };
  if (!isValidReason(reason)) return { ok: false, reason: 'invalid-reason' };

  const user = await findById(crowi, userId);
  if (!user) return { ok: false, reason: 'user-not-found' };
  if (!isTotpEnabled(user)) return { ok: true, changed: false };

  const reset = await resetAllCredentials(crowi, { userId, reason, actorId, operationId });
  if (!reset.ok) return { ok: false, reason: 'user-not-found' };
  return { ok: true, changed: true, auditRecorded: reset.auditRecorded, linkedProviders: await readLinkedProviders(crowi, userId) };
}
