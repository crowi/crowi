/** Ends every credential of an account and removes its second factor and passkeys. */
import Debug from 'debug';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertSecurityEventReason, tryAppendSecurityEvent } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { MFA_NO_ATTEMPTS, nextCounter } from 'src/models/user-authentication-state';

import { NEXT_API_CREDENTIAL_VERSION } from './api-credential-version';
import { recordPasskeyRecovery } from './passkey-notice';
import { PASSKEY_IDS_SELECT, recoveryPostImage } from './recovery-image';

const debug = Debug('crowi:service:mfa-reset');

/** The counters `credentialFenceUpdate` moves, for rebuilding its post-image. */
export const CREDENTIAL_FENCE_COUNTERS = ['authVersion', 'mfaFenceVersion', 'passwordResetGeneration', 'apiCredentialVersion'] as const;

/** `$set` entries that end web sessions, password reset links, second-factor challenges and API credentials at once. */
export function credentialFenceUpdate() {
  return {
    authVersion: nextCounter('authVersion'),
    mfaFenceVersion: nextCounter('mfaFenceVersion'),
    passwordResetGeneration: nextCounter('passwordResetGeneration'),
    apiCredentialVersion: NEXT_API_CREDENTIAL_VERSION,
  };
}

/** Marks the PAT and OAuth refresh rows revoked. The version fence already rejects them, so a failure is only logged. */
export async function revokeCredentialRows(crowi: Crowi, userId: Types.ObjectId): Promise<void> {
  const results = await Promise.allSettled([
    crowi.model('PersonalAccessToken').revokeAllByUser(userId),
    crowi.model('OAuthRefreshToken').revokeAllByUser(userId),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') debug('failed to revoke credential rows of user %s: %s', String(userId), (result.reason as Error).name);
  }
}

export interface ResetAllCredentialsInput {
  userId: Types.ObjectId | string;
  reason: string;
  /** Absent for the operator CLI. */
  actorId?: Types.ObjectId | string | null;
  operationId?: string;
}

export type ResetAllCredentialsResult =
  | { ok: true; user: UserDocument; auditRecorded: boolean; passkeysRemoved: number }
  | { ok: false; reason: 'user-not-found' | 'nothing-to-reset' };

/** The accounts that have a second factor to remove: two-factor on, or at least one passkey. */
export const HAS_FACTOR = { $or: [{ 'mfa.totp.enabledAt': { $ne: null } }, { 'mfa.passkeys.0': { $exists: true } }] };

/**
 * For authenticated callers only. One update moves every fence and drops the
 * second factors; it neither reads Redis nor decrypts the secret, so it works
 * when either is broken. It writes nothing for an account with neither two-factor
 * nor a passkey, so a lost race does not end its credentials.
 */
export async function resetAllCredentials(crowi: Crowi, input: ResetAllCredentialsInput): Promise<ResetAllCredentialsResult> {
  assertSecurityEventReason(input.reason);
  const before = await crowi
    .model('User')
    .findOneAndUpdate(
      { _id: input.userId, ...HAS_FACTOR },
      [
        {
          $set: {
            ...credentialFenceUpdate(),
            activationGeneration: nextCounter('activationGeneration'),
            mfaChallenges: [],
            lastUsedTotpStep: null,
            mfaAttempts: MFA_NO_ATTEMPTS,
          },
        },
        // Unset, not null: a later `$set` of `mfa.totp.*` cannot traverse null. The user handle stays.
        { $unset: ['mfa.totp', 'mfa.passkeys'] },
      ],
      { returnDocument: 'before', updatePipeline: true },
    )
    .select(PASSKEY_IDS_SELECT);
  if (!before) {
    const exists = await crowi.model('User').exists({ _id: input.userId }).read('primary');
    return { ok: false, reason: exists ? 'nothing-to-reset' : 'user-not-found' };
  }
  const { user, passkeysRemoved } = recoveryPostImage(crowi, before, {
    raise: [...CREDENTIAL_FENCE_COUNTERS, 'activationGeneration'],
    set: { mfaChallenges: [], lastUsedTotpStep: null, mfaAttempts: MFA_NO_ATTEMPTS },
    unsetTotp: true,
  });

  await revokeCredentialRows(crowi, user._id);
  const auditRecorded = await tryAppendSecurityEvent(crowi, {
    kind: 'two_factor.admin_reset',
    userId: user._id,
    actorId: input.actorId ?? null,
    outcome: 'succeeded',
    reason: input.reason,
    operationId: input.operationId,
  });
  const passkeyAuditRecorded = await recordPasskeyRecovery(crowi, {
    user,
    removed: passkeysRemoved,
    source: input.actorId ? 'admin' : 'operator',
    actorId: input.actorId ?? null,
    reason: input.reason,
    operationId: input.operationId,
    mail: false,
  });
  return { ok: true, user, auditRecorded: auditRecorded && passkeyAuditRecorded, passkeysRemoved };
}
