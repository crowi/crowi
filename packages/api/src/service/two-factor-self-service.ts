/**
 * What the signed-in user's own two-factor settings need on top of
 * `mfa-enrollment`: the status read, the backup code acknowledgement, and
 * checking the second factor a change is asked with.
 */
import type { TwoFactorMethod, TwoFactorStatusResponse } from '@crowi/api-contract';
import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import type { SecondFactorProof } from 'src/service/mfa-enrollment';
import { matchBackupCodeHash } from 'src/util/backup-code';
import { isEncryptionConfigured } from 'src/util/crypto';
import { decryptMfaSecret, MfaSecretError } from 'src/util/mfa-secret-crypto';
import { verifyTotp } from 'src/util/totp';

const SELF_SERVICE_USER_SELECT = '+password +mfa.totp.secretEncrypted +mfa.totp.backupCodeHashes';

/** The issuer name shown in the authenticator app. */
export function resolveInstanceDisplayName(crowi: Crowi): string {
  const title: unknown = crowi.getConfig()?.crowi?.['app:title'];
  return typeof title === 'string' && title.trim() !== '' ? title : 'Crowi';
}

export function loadSelfServiceUser(crowi: Crowi, userId: Types.ObjectId): Promise<UserDocument | null> {
  return crowi.model('User').findById(userId).select(SELF_SERVICE_USER_SELECT).exec();
}

/** One aggregation: the hashes and the password are measured in the database and never loaded. */
export async function readTwoFactorStatus(
  crowi: Crowi,
  { userId }: { userId: Types.ObjectId },
): Promise<Omit<TwoFactorStatusResponse, 'required' | 'setupRequired'> | null> {
  const [row] = await crowi.model('User').aggregate<{
    enabledAt?: Date | null;
    backupCodesRemaining: number;
    backupCodesConfirmedAt?: Date | null;
    hasPassword: boolean;
  }>([
    { $match: { _id: userId } },
    {
      $project: {
        enabledAt: '$mfa.totp.enabledAt',
        backupCodesRemaining: { $size: { $ifNull: ['$mfa.totp.backupCodeHashes', []] } },
        backupCodesConfirmedAt: '$mfa.totp.backupCodesConfirmedAt',
        hasPassword: { $ne: [{ $ifNull: ['$password', ''] }, ''] },
      },
    },
  ]);
  if (!row) return null;
  return {
    enabled: row.enabledAt != null,
    enabledAt: row.enabledAt ? row.enabledAt.toISOString() : null,
    backupCodesRemaining: row.backupCodesRemaining,
    backupCodesConfirmed: row.backupCodesConfirmedAt != null,
    hasPassword: row.hasPassword,
    encryptionAvailable: isEncryptionConfigured(),
  };
}

/** Bound to `generatedAt`, so a stale screen cannot confirm a set made after it was drawn. */
export async function acknowledgeBackupCodes(
  crowi: Crowi,
  { userId, generatedAt, now }: { userId: Types.ObjectId; generatedAt: Date; now: Date },
): Promise<{ ok: true; confirmed: boolean } | { ok: false; reason: 'not-enabled' | 'user-not-found' }> {
  const User = crowi.model('User');
  const written = await User.updateOne(
    { _id: userId, 'mfa.totp.enabledAt': { $ne: null }, 'mfa.totp.backupCodesConfirmedAt': null, 'mfa.totp.backupCodesGeneratedAt': generatedAt },
    { $set: { 'mfa.totp.backupCodesConfirmedAt': now } },
  );
  if (written.matchedCount > 0) return { ok: true, confirmed: true };

  const current = await User.findById(userId);
  if (!current) return { ok: false, reason: 'user-not-found' };
  const totp = current.mfa?.totp;
  if (totp?.enabledAt == null) return { ok: false, reason: 'not-enabled' };
  return { ok: true, confirmed: totp.backupCodesGeneratedAt?.getTime() === generatedAt.getTime() && totp.backupCodesConfirmedAt != null };
}

/** Checks the second factor of an enrolled user loaded with `SELF_SERVICE_USER_SELECT`, without spending it. */
export async function verifySelfServiceFactor({
  user,
  method,
  code,
  now,
}: {
  user: UserDocument;
  method: TwoFactorMethod;
  code: string;
  now: Date;
}): Promise<{ ok: true; proof: SecondFactorProof } | { ok: false; reason: 'invalid' | 'replay' | 'secret-unusable' }> {
  if (method === 'backup_code') {
    const hash = matchBackupCodeHash(user.mfa?.totp?.backupCodeHashes ?? [], code);
    return hash ? { ok: true, proof: { method, hash } } : { ok: false, reason: 'invalid' };
  }

  let secret: string;
  try {
    secret = decryptMfaSecret(user.mfa?.totp?.secretEncrypted);
  } catch (err) {
    if (err instanceof MfaSecretError) return { ok: false, reason: 'secret-unusable' };
    throw err;
  }
  const verified = await verifyTotp(secret, code, now);
  if (!verified) return { ok: false, reason: 'invalid' };
  if (user.lastUsedTotpStep != null && user.lastUsedTotpStep >= verified.matchedStep) return { ok: false, reason: 'replay' };
  return { ok: true, proof: { method, matchedStep: verified.matchedStep } };
}
