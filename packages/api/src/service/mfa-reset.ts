/** Ends every credential of an account and removes its second factor. */
import Debug from 'debug';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertSecurityEventReason, tryAppendSecurityEvent } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import { MFA_NO_ATTEMPTS } from 'src/models/user-authentication-state';

import { NEXT_API_CREDENTIAL_VERSION } from './api-credential-version';

const debug = Debug('crowi:service:mfa-reset');

/** Pipeline expression: `field` plus one, a row without it counting as 0. */
const next = (field: string) => ({ $add: [{ $ifNull: [`$${field}`, 0] }, 1] });

/** `$set` entries that end web sessions, password reset links, second-factor challenges and API credentials at once. */
export function credentialFenceUpdate() {
  return {
    authVersion: next('authVersion'),
    mfaFenceVersion: next('mfaFenceVersion'),
    passwordResetGeneration: next('passwordResetGeneration'),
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

export type ResetAllCredentialsResult = { ok: true; user: UserDocument; auditRecorded: boolean } | { ok: false; reason: 'user-not-found' };

/**
 * For authenticated callers only. One update moves every fence and drops the
 * two-factor state; it neither reads Redis nor decrypts the secret, so it works
 * when either is broken.
 */
export async function resetAllCredentials(crowi: Crowi, input: ResetAllCredentialsInput): Promise<ResetAllCredentialsResult> {
  assertSecurityEventReason(input.reason);
  const user = await crowi.model('User').findOneAndUpdate(
    { _id: input.userId },
    [
      {
        $set: {
          ...credentialFenceUpdate(),
          activationGeneration: next('activationGeneration'),
          mfaChallenges: [],
          lastUsedTotpStep: null,
          mfaAttempts: MFA_NO_ATTEMPTS,
        },
      },
      // Unset, not null: a later `$set` of `mfa.totp.*` cannot traverse null.
      { $unset: 'mfa.totp' },
    ],
    { returnDocument: 'after', updatePipeline: true },
  );
  if (!user) return { ok: false, reason: 'user-not-found' };

  await revokeCredentialRows(crowi, user._id);
  const auditRecorded = await tryAppendSecurityEvent(crowi, {
    kind: 'two_factor.admin_reset',
    userId: user._id,
    actorId: input.actorId ?? null,
    outcome: 'succeeded',
    reason: input.reason,
    operationId: input.operationId,
  });
  return { ok: true, user, auditRecorded };
}
