/** Two-factor fixtures shared by the integration suites. */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { issueChallenge } from 'src/service/mfa-challenge';
import { canonicalizeBackupCode, generateBackupCodes, hashBackupCode } from 'src/util/backup-code';
import { encryptMfaSecret } from 'src/util/mfa-secret-crypto';
import { generateTotpCode, generateTotpSecret } from 'src/util/totp';

/** Replaces the user's two-factor state with a fresh, enrolled one. */
export async function enrollTotpForTest(crowi: Crowi, userId: Types.ObjectId) {
  const secret = generateTotpSecret();
  const backupCodes = generateBackupCodes();
  const backupCodeHashes = backupCodes.map((code) => hashBackupCode(canonicalizeBackupCode(code)));
  await crowi.model('User').collection.updateOne(
    { _id: userId },
    {
      $set: {
        mfa: {
          totp: {
            enabledAt: new Date(),
            secretEncrypted: encryptMfaSecret(secret),
            backupCodeHashes,
            backupCodesGeneratedAt: new Date(),
            backupCodesConfirmedAt: null,
          },
        },
        mfaFenceVersion: 0,
        mfaChallenges: [],
      },
      $unset: { lastUsedTotpStep: '', mfaAttempts: '' },
    },
  );
  return { secret, backupCodes, backupCodeHashes };
}

export const totpCodeForTest = (secret: string, now: Date) => generateTotpCode(secret, now);

/** Issues a login challenge and returns what the next steps need. */
export async function challengeFixture(
  crowi: Crowi,
  userId: Types.ObjectId,
  overrides: { now?: Date; stagedPasswordHash?: string; bindingSecret?: string } = {},
) {
  const bindingSecret = overrides.bindingSecret ?? 'binding-secret';
  const now = overrides.now ?? new Date();
  const user = await crowi.model('User').findById(userId);
  const issued = await issueChallenge(crowi, {
    userId,
    fenceVersion: user?.mfaFenceVersion ?? 0,
    purpose: 'login',
    firstFactorAmr: ['pwd'],
    bindingSecret,
    stagedPasswordHash: overrides.stagedPasswordHash,
    now,
  });
  if (!issued.ok) throw new Error('challengeFixture: user not found');
  return {
    token: issued.token,
    tokenHash: issued.challenge.tokenHash,
    fenceVersion: issued.challenge.fenceVersion,
    challenge: issued.challenge,
    bindingSecret,
  };
}
