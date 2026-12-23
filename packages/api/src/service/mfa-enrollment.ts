/**
 * Turning TOTP on and off. Each transition is one conditional update that also
 * carries the backup code hashes and the fence bumps. For authenticated callers
 * only.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type SecurityEventKind, tryAppendSecurityEvent } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { MFA_ENROLLMENT_TTL_MS, MFA_NO_ATTEMPTS, versionMatch } from 'src/models/user-authentication-state';
import { canonicalizeBackupCode, generateBackupCodes, hashBackupCode } from 'src/util/backup-code';
import { isEncryptionConfigured } from 'src/util/crypto';
import { decryptMfaSecret, encryptMfaSecret, MfaSecretError } from 'src/util/mfa-secret-crypto';
import { generateTotpSecret, verifyTotp } from 'src/util/totp';

type UserId = Types.ObjectId | string;

/** The second factor a change was asked with. It is spent by the change's own update, so a refused change costs nothing. */
export type SecondFactorProof = { method: 'totp'; matchedStep: number } | { method: 'backup_code'; hash: string };

/** What the request was authorized against; the change writes only while all of it still holds. */
export interface SelfServiceGuard {
  authVersion: number;
  mfaFenceVersion: number;
  proof?: SecondFactorProof;
}

function guardFilter(crowi: Crowi, guard: SelfServiceGuard | undefined) {
  if (!guard) return {};
  const { authVersion, mfaFenceVersion, proof } = guard;
  return {
    status: crowi.model('User').STATUS_ACTIVE,
    authVersion: versionMatch(authVersion),
    mfaFenceVersion: versionMatch(mfaFenceVersion),
    ...(proof?.method === 'totp' ? { $or: [{ lastUsedTotpStep: null }, { lastUsedTotpStep: { $lt: proof.matchedStep } }] } : {}),
    ...(proof?.method === 'backup_code' ? { 'mfa.totp.backupCodeHashes': proof.hash } : {}),
  };
}

export type BeginTotpEnrollmentResult =
  | { ok: true; secret: string; expiresAt: Date }
  | { ok: false; reason: 'encryption-unavailable' | 'already-enabled' | 'user-not-found' };

export type ConfirmTotpEnrollmentResult =
  | { ok: true; backupCodes: string[]; user: UserDocument; auditRecorded: boolean }
  | { ok: false; reason: 'already-enabled' | 'no-pending-enrollment' | 'enrollment-expired' | 'secret-unusable' | 'invalid-code' | 'stale' };

export type DisableTotpResult =
  | { ok: true; changed: true; user: UserDocument; auditRecorded: boolean }
  | { ok: true; changed: false }
  | { ok: false; reason: 'user-not-found' | 'stale' };

export type ReplaceBackupCodesResult =
  | { ok: true; backupCodes: string[]; user: UserDocument; auditRecorded: boolean }
  | { ok: false; reason: 'not-enabled' | 'stale' };

const SECURITY_BUMP = { authVersion: 1, mfaFenceVersion: 1 };

function newBackupCodes(): { codes: string[]; hashes: string[] } {
  const codes = generateBackupCodes();
  return { codes, hashes: codes.map((code) => hashBackupCode(canonicalizeBackupCode(code))) };
}

const audit = (crowi: Crowi, kind: SecurityEventKind, user: UserDocument) =>
  tryAppendSecurityEvent(crowi, { kind, userId: user._id, actorId: user._id, outcome: 'succeeded' });

/** Spends a proof on its own, for a confirmed action that changes nothing in the two-factor state. */
export async function spendSecondFactor(
  crowi: Crowi,
  { userId, guard }: { userId: UserId; guard: SelfServiceGuard & { proof: SecondFactorProof } },
): Promise<boolean> {
  const { proof } = guard;
  const updated = await crowi
    .model('User')
    .findOneAndUpdate(
      { _id: userId, 'mfa.totp.enabledAt': { $ne: null }, ...guardFilter(crowi, guard) },
      proof.method === 'totp' ? { $set: { lastUsedTotpStep: proof.matchedStep } } : { $pull: { 'mfa.totp.backupCodeHashes': proof.hash } },
      { returnDocument: 'after' },
    );
  return updated !== null;
}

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
  { userId, code, now, guard }: { userId: UserId; code: string; now: Date; guard?: SelfServiceGuard },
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
    { _id: userId, 'mfa.totp.enabledAt': null, 'mfa.totp.pendingEnrollment.secretEncrypted': secretEncrypted, ...guardFilter(crowi, guard) },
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
  if (!user) return { ok: false, reason: guard && !(await User.exists({ _id: userId, 'mfa.totp.enabledAt': { $ne: null } })) ? 'stale' : 'already-enabled' };
  return { ok: true, backupCodes: codes, user, auditRecorded: await audit(crowi, 'two_factor.enabled', user) };
}

export async function disableTotp(crowi: Crowi, { userId, guard }: { userId: UserId; now: Date; guard?: SelfServiceGuard }): Promise<DisableTotpResult> {
  const User = crowi.model('User');
  const user = await User.findOneAndUpdate(
    { _id: userId, 'mfa.totp.enabledAt': { $ne: null }, ...guardFilter(crowi, guard) },
    {
      // Unset, not null: a later `$set` of `mfa.totp.*` cannot traverse null.
      $unset: { 'mfa.totp': '' },
      $set: { mfaChallenges: [], lastUsedTotpStep: null, mfaAttempts: MFA_NO_ATTEMPTS },
      $inc: SECURITY_BUMP,
    },
    { returnDocument: 'after' },
  );
  if (!user) {
    const current = await User.findById(userId);
    if (!current) return { ok: false, reason: 'user-not-found' };
    return current.mfa?.totp?.enabledAt == null ? { ok: true, changed: false } : { ok: false, reason: 'stale' };
  }
  return { ok: true, changed: true, user, auditRecorded: await audit(crowi, 'two_factor.disabled', user) };
}

/** PATs and OAuth tokens stay: replacing backup codes is not a credential reset. */
export async function replaceBackupCodes(
  crowi: Crowi,
  { userId, now, guard }: { userId: UserId; now: Date; guard?: SelfServiceGuard },
): Promise<ReplaceBackupCodesResult> {
  const { codes, hashes } = newBackupCodes();
  const User = crowi.model('User');
  const user = await User.findOneAndUpdate(
    { _id: userId, 'mfa.totp.enabledAt': { $ne: null }, ...guardFilter(crowi, guard) },
    {
      $set: {
        'mfa.totp.backupCodeHashes': hashes,
        'mfa.totp.backupCodesGeneratedAt': now,
        'mfa.totp.backupCodesConfirmedAt': null,
        ...(guard?.proof?.method === 'totp' ? { lastUsedTotpStep: guard.proof.matchedStep } : {}),
        mfaChallenges: [],
        mfaAttempts: MFA_NO_ATTEMPTS,
      },
      $inc: SECURITY_BUMP,
    },
    { returnDocument: 'after' },
  );
  if (!user) return { ok: false, reason: (await User.exists({ _id: userId, 'mfa.totp.enabledAt': { $ne: null } })) ? 'stale' : 'not-enabled' };
  return { ok: true, backupCodes: codes, user, auditRecorded: await audit(crowi, 'two_factor.backup_codes_regenerated', user) };
}
