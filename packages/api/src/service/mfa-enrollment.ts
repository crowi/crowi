/**
 * Turning TOTP on and off. Each transition is one conditional update that also
 * carries the backup code hashes and the fence bumps. For authenticated callers
 * only.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { tryAppendSecurityEvent, type SecurityEventKind } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { MFA_ENROLLMENT_TTL_MS, MFA_NO_ATTEMPTS } from 'src/models/user-authentication-state';
import { canonicalizeBackupCode, generateBackupCodes, hashBackupCode } from 'src/util/backup-code';
import { isEncryptionConfigured } from 'src/util/crypto';
import { decryptMfaSecret, encryptMfaSecret, MfaSecretError } from 'src/util/mfa-secret-crypto';
import { generateTotpSecret, verifyTotp } from 'src/util/totp';

type UserId = Types.ObjectId | string;

export type BeginTotpEnrollmentResult =
  | { ok: true; secret: string; expiresAt: Date }
  | { ok: false; reason: 'encryption-unavailable' | 'already-enabled' | 'user-not-found' };

export type ConfirmTotpEnrollmentResult =
  | { ok: true; backupCodes: string[]; user: UserDocument; auditRecorded: boolean }
  | { ok: false; reason: 'already-enabled' | 'no-pending-enrollment' | 'enrollment-expired' | 'secret-unusable' | 'invalid-code' };

export type DisableTotpResult =
  | { ok: true; changed: true; user: UserDocument; auditRecorded: boolean }
  | { ok: true; changed: false }
  | { ok: false; reason: 'user-not-found' };

export type ReplaceBackupCodesResult = { ok: true; backupCodes: string[]; user: UserDocument; auditRecorded: boolean } | { ok: false; reason: 'not-enabled' };

const SECURITY_BUMP = { authVersion: 1, mfaFenceVersion: 1 };

function newBackupCodes(): { codes: string[]; hashes: string[] } {
  const codes = generateBackupCodes();
  return { codes, hashes: codes.map((code) => hashBackupCode(canonicalizeBackupCode(code))) };
}

const audit = (crowi: Crowi, kind: SecurityEventKind, user: UserDocument) =>
  tryAppendSecurityEvent(crowi, { kind, userId: user._id, actorId: user._id, outcome: 'succeeded' });

export async function beginTotpEnrollment(crowi: Crowi, { userId, now }: { userId: UserId; now: Date }): Promise<BeginTotpEnrollmentResult> {
  if (!isEncryptionConfigured()) return { ok: false, reason: 'encryption-unavailable' };
  const User = crowi.model('User');
  const secret = generateTotpSecret();
  const expiresAt = new Date(now.getTime() + MFA_ENROLLMENT_TTL_MS);

  // The whole of `mfa.totp` is replaced, so nothing of an earlier attempt survives.
  const result = await User.updateOne(
    { _id: userId, 'mfa.totp.enabledAt': null },
    {
      $set: {
        'mfa.totp': {
          enabledAt: null,
          secretEncrypted: null,
          backupCodeHashes: [],
          backupCodesGeneratedAt: null,
          backupCodesConfirmedAt: null,
          pendingEnrollment: { secretEncrypted: encryptMfaSecret(secret), expiresAt },
        },
      },
    },
  );
  if (result.matchedCount === 0) {
    return { ok: false, reason: (await User.exists({ _id: userId })) ? 'already-enabled' : 'user-not-found' };
  }
  return { ok: true, secret, expiresAt };
}

export async function confirmTotpEnrollment(
  crowi: Crowi,
  { userId, code, now }: { userId: UserId; code: string; now: Date },
): Promise<ConfirmTotpEnrollmentResult> {
  const User = crowi.model('User');
  const current = await User.findById(userId).select('+mfa.totp.pendingEnrollment.secretEncrypted');
  const totp = current?.mfa?.totp;
  if (totp?.enabledAt != null) return { ok: false, reason: 'already-enabled' };
  const pending = totp?.pendingEnrollment;
  if (!pending?.secretEncrypted) return { ok: false, reason: 'no-pending-enrollment' };
  if (pending.expiresAt <= now) return { ok: false, reason: 'enrollment-expired' };

  const { secretEncrypted } = pending;
  let secret: string;
  try {
    secret = decryptMfaSecret(secretEncrypted);
  } catch (err) {
    if (err instanceof MfaSecretError) return { ok: false, reason: 'secret-unusable' };
    throw err;
  }
  const verified = await verifyTotp(secret, code, now);
  if (!verified) return { ok: false, reason: 'invalid-code' };

  const { codes, hashes } = newBackupCodes();
  const user = await User.findOneAndUpdate(
    // Matching the verified ciphertext: an enrollment restarted meanwhile is not enabled by this code.
    { _id: userId, 'mfa.totp.enabledAt': null, 'mfa.totp.pendingEnrollment.secretEncrypted': secretEncrypted },
    {
      $set: {
        'mfa.totp.enabledAt': now,
        'mfa.totp.secretEncrypted': secretEncrypted,
        'mfa.totp.backupCodeHashes': hashes,
        'mfa.totp.backupCodesGeneratedAt': now,
        'mfa.totp.backupCodesConfirmedAt': null,
        lastUsedTotpStep: verified.matchedStep,
        mfaChallenges: [],
        mfaAttempts: MFA_NO_ATTEMPTS,
      },
      $unset: { 'mfa.totp.pendingEnrollment': '' },
      $inc: SECURITY_BUMP,
    },
    { returnDocument: 'after' },
  );
  if (!user) return { ok: false, reason: 'already-enabled' };
  return { ok: true, backupCodes: codes, user, auditRecorded: await audit(crowi, 'two_factor.enabled', user) };
}

export async function disableTotp(crowi: Crowi, { userId }: { userId: UserId; now: Date }): Promise<DisableTotpResult> {
  const User = crowi.model('User');
  const user = await User.findOneAndUpdate(
    { _id: userId, 'mfa.totp.enabledAt': { $ne: null } },
    {
      // Unset, not null: a later `$set` of `mfa.totp.*` cannot traverse null.
      $unset: { 'mfa.totp': '' },
      $set: { mfaChallenges: [], lastUsedTotpStep: null, mfaAttempts: MFA_NO_ATTEMPTS },
      $inc: SECURITY_BUMP,
    },
    { returnDocument: 'after' },
  );
  if (!user) {
    return (await User.exists({ _id: userId })) ? { ok: true, changed: false } : { ok: false, reason: 'user-not-found' };
  }
  return { ok: true, changed: true, user, auditRecorded: await audit(crowi, 'two_factor.disabled', user) };
}

/** PATs and OAuth tokens stay: replacing backup codes is not a credential reset. */
export async function replaceBackupCodes(crowi: Crowi, { userId, now }: { userId: UserId; now: Date }): Promise<ReplaceBackupCodesResult> {
  const { codes, hashes } = newBackupCodes();
  const user = await crowi.model('User').findOneAndUpdate(
    { _id: userId, 'mfa.totp.enabledAt': { $ne: null } },
    {
      $set: {
        'mfa.totp.backupCodeHashes': hashes,
        'mfa.totp.backupCodesGeneratedAt': now,
        'mfa.totp.backupCodesConfirmedAt': null,
        mfaChallenges: [],
        mfaAttempts: MFA_NO_ATTEMPTS,
      },
      $inc: SECURITY_BUMP,
    },
    { returnDocument: 'after' },
  );
  if (!user) return { ok: false, reason: 'not-enabled' };
  return { ok: true, backupCodes: codes, user, auditRecorded: await audit(crowi, 'two_factor.backup_codes_regenerated', user) };
}
