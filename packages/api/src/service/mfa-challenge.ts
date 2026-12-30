/**
 * Second-factor sign-in challenges, held on the User document. Each transition is
 * one conditional update of that document, so it holds on a standalone MongoDB,
 * across replicas and without Redis.
 */
import crypto from 'node:crypto';

import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { tryAppendSecurityEvent } from 'src/models/security-event';
import type { UserDocument, UserModel } from 'src/models/user';
import {
  AMR_VALUES,
  MFA_ATTEMPT_CAP,
  MFA_ATTEMPT_WINDOW_MS,
  MFA_CHALLENGE_TTL_MS,
  MFA_MAX_CHALLENGES,
  MFA_NO_ATTEMPTS,
  toMfaChallenge,
  versionMatch,
  type MfaChallenge,
  type MfaChallengePurpose,
} from 'src/models/user-authentication-state';
import { decryptMfaSecret, mfaSecretUnavailableReason, type MfaSecretUnavailableReason } from 'src/util/mfa-secret-crypto';
import { RESERVED_ACCOUNT_EMAIL_PATTERN } from 'src/util/reserved-account-email';

import { CREDENTIAL_FENCE_COUNTERS, credentialFenceUpdate, revokeCredentialRows } from './mfa-reset';
import { recordPasskeyRecovery } from './passkey-notice';
import { PASSKEY_IDS_SELECT, recoveryPostImage } from './recovery-image';

export const MFA_CHALLENGE_TOKEN_BYTES = 32;

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

type UserId = Types.ObjectId | string;

export interface ConsumeCommit {
  passwordHash: string;
  /** The reset link reached the account's address, which confirms it. */
  emailConfirmedAt: Date;
}

export type IssuedChallenge = { ok: true; token: string; challenge: MfaChallenge } | { ok: false; reason: 'user-not-found' };

export type SpendAttemptResult =
  | {
      ok: true;
      userId: Types.ObjectId;
      challenge: MfaChallenge;
      totpSecret: string | null;
      totpSecretUnavailable: MfaSecretUnavailableReason | null;
      backupCodeHashes: string[];
    }
  | { ok: false; reason: 'challenge-not-found' | 'budget-exhausted' };

export type ConsumeChallengeResult =
  | { ok: true; user: UserDocument }
  | { ok: false; reason: 'challenge-gone' | 'fence-mismatch' | 'replay' | 'backup-code-mismatch' };

export const sha256hex = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

function assertPasswordHash(hash: string): void {
  if (!BCRYPT_HASH.test(hash)) throw new RangeError('password hash must be a bcrypt hash');
}

export async function issueChallenge(
  crowi: Crowi,
  input: {
    userId: UserId;
    purpose: MfaChallengePurpose;
    firstFactorAmr: string[];
    /** `mfaFenceVersion` as read when the first factor was checked. */
    fenceVersion: number;
    bindingSecret: string;
    stagedPasswordHash?: string | null;
    now: Date;
  },
): Promise<IssuedChallenge> {
  const { firstFactorAmr, now } = input;
  if (firstFactorAmr.length === 0 || !firstFactorAmr.every((method) => AMR_VALUES.includes(method))) {
    throw new RangeError('firstFactorAmr must be a non-empty list of known amr values');
  }
  const stagedPasswordHash = input.stagedPasswordHash ?? null;
  if (stagedPasswordHash !== null) assertPasswordHash(stagedPasswordHash);

  const token = crypto.randomBytes(MFA_CHALLENGE_TOKEN_BYTES).toString('base64url');
  const tokenHash = sha256hex(token);
  // Caller-supplied strings are `$literal`: a pipeline reads a leading `$` (every bcrypt hash) as a field path.
  const challenge = {
    tokenHash: { $literal: tokenHash },
    bindingHash: { $literal: sha256hex(input.bindingSecret) },
    purpose: { $literal: input.purpose },
    firstFactorAmr: { $literal: firstFactorAmr },
    fenceVersion: '$mfaFenceVersion',
    stagedPasswordHash: { $literal: stagedPasswordHash },
    expiresAt: new Date(now.getTime() + MFA_CHALLENGE_TTL_MS),
    createdAt: now,
  };

  const user = await crowi
    .model('User')
    .findOneAndUpdate(
      { _id: input.userId, mfaFenceVersion: versionMatch(input.fenceVersion) },
      [
        { $set: { mfaFenceVersion: { $ifNull: ['$mfaFenceVersion', 0] } } },
        { $set: { mfaChallenges: { $slice: [{ $concatArrays: [{ $ifNull: ['$mfaChallenges', []] }, [challenge]] }, -MFA_MAX_CHALLENGES] } } },
      ],
      { returnDocument: 'after', updatePipeline: true },
    )
    .select('+mfaChallenges');
  const stored = user?.mfaChallenges?.find((c) => c.tokenHash === tokenHash);
  if (!stored) return { ok: false, reason: 'user-not-found' };
  return { ok: true, token, challenge: toMfaChallenge(stored) };
}

/**
 * Spends one attempt before anything is verified, and never refunds it. The
 * result has no fence value of its own: `consume*` takes `challenge.fenceVersion`.
 */
export async function spendAttempt(crowi: Crowi, input: { token: string; bindingSecret: string; now: Date }): Promise<SpendAttemptResult> {
  const { now } = input;
  const User = crowi.model('User');
  const tokenHash = sha256hex(input.token);
  const live = {
    mfaChallenges: { $elemMatch: { tokenHash, bindingHash: sha256hex(input.bindingSecret), expiresAt: { $gt: now } } },
    // A credential change voids the challenge, so it must not cost the account an attempt either.
    $expr: {
      $in: [
        { $ifNull: ['$mfaFenceVersion', 0] },
        {
          $map: {
            input: { $filter: { input: { $ifNull: ['$mfaChallenges', []] }, cond: { $eq: ['$$this.tokenHash', tokenHash] } } },
            in: '$$this.fenceVersion',
          },
        },
      ],
    },
  };
  const windowStart = new Date(now.getTime() - MFA_ATTEMPT_WINDOW_MS);

  const user = await User.findOneAndUpdate(
    {
      ...live,
      $or: [
        { 'mfaAttempts.windowStartedAt': null },
        { 'mfaAttempts.windowStartedAt': { $lte: windowStart } },
        { 'mfaAttempts.count': { $lt: MFA_ATTEMPT_CAP } },
      ],
    },
    [
      {
        $set: {
          mfaAttempts: {
            $cond: [
              {
                $or: [{ $eq: [{ $ifNull: ['$mfaAttempts.windowStartedAt', null] }, null] }, { $lte: ['$mfaAttempts.windowStartedAt', windowStart] }],
              },
              { windowStartedAt: now, count: 1 },
              { windowStartedAt: '$mfaAttempts.windowStartedAt', count: { $add: [{ $ifNull: ['$mfaAttempts.count', 0] }, 1] } },
            ],
          },
        },
      },
    ],
    { returnDocument: 'after', updatePipeline: true },
  ).select('+mfaChallenges +mfa.totp.secretEncrypted +mfa.totp.backupCodeHashes');

  const stored = user?.mfaChallenges?.find((c) => c.tokenHash === tokenHash);
  if (!user || !stored) {
    const alive = await User.exists(live);
    return { ok: false, reason: alive ? 'budget-exhausted' : 'challenge-not-found' };
  }

  let totpSecret: string | null = null;
  let totpSecretUnavailable: MfaSecretUnavailableReason | null = null;
  try {
    totpSecret = decryptMfaSecret(user.mfa?.totp?.secretEncrypted);
  } catch (err) {
    totpSecretUnavailable = mfaSecretUnavailableReason(err);
  }
  return {
    ok: true,
    userId: user._id,
    challenge: toMfaChallenge(stored),
    totpSecret,
    totpSecretUnavailable,
    backupCodeHashes: [...(user.mfa?.totp?.backupCodeHashes ?? [])],
  };
}

interface ConsumeInput {
  userId: UserId;
  tokenHash: string;
  /** `challenge.fenceVersion`, never the user's current value. */
  fenceVersion: number;
  commit?: ConsumeCommit;
  now: Date;
}

function challengeFilter(User: UserModel, { userId, tokenHash, fenceVersion, now }: ConsumeInput) {
  return {
    _id: userId,
    status: User.STATUS_ACTIVE,
    mfaChallenges: { $elemMatch: { tokenHash, expiresAt: { $gt: now }, fenceVersion: versionMatch(fenceVersion) } },
    mfaFenceVersion: versionMatch(fenceVersion),
  };
}

/** A password is only ever set through a mailed link, so a reserved address, which none can reach, completes nothing. */
const reachableAddress = { email: { $not: RESERVED_ACCOUNT_EMAIL_PATTERN } };

/** Completing a password reset with the second factor. `mfaChallenges` is replaced since a pipeline has no `$pull`. */
function commitSet(commit: ConsumeCommit) {
  return {
    ...credentialFenceUpdate(),
    password: { $literal: commit.passwordHash },
    emailConfirmedAt: commit.emailConfirmedAt,
    mfaChallenges: [],
    mfaAttempts: MFA_NO_ATTEMPTS,
  };
}

/** A lost password also takes the passkeys with it. */
const removePasskeys = { $unset: 'mfa.passkeys' as const };

/** The post-image of a committed reset, with its event and notice. */
async function finishCommit(crowi: Crowi, before: UserDocument, set: Record<string, unknown>, removeBackupHash?: string): Promise<UserDocument> {
  const { user, passkeysRemoved } = recoveryPostImage(crowi, before, {
    raise: CREDENTIAL_FENCE_COUNTERS,
    set: { ...set, mfaChallenges: [], mfaAttempts: MFA_NO_ATTEMPTS },
    removeBackupHash,
  });
  await revokeCredentialRows(crowi, user._id);
  await recordPasskeyRecovery(crowi, { user, removed: passkeysRemoved, source: 'web', actorId: user._id });
  return user;
}

/** Why a consume matched nothing; `null` when the challenge and fences are fine. */
async function consumeFailure(crowi: Crowi, input: ConsumeInput): Promise<'challenge-gone' | 'fence-mismatch' | null> {
  const User = crowi.model('User');
  const user = await User.findById(input.userId).select('+mfaChallenges');
  const challenge = user?.mfaChallenges?.find((c) => c.tokenHash === input.tokenHash && c.expiresAt > input.now);
  if (user?.status !== User.STATUS_ACTIVE || !challenge) return 'challenge-gone';
  return challenge.fenceVersion !== input.fenceVersion || (user.mfaFenceVersion ?? 0) !== input.fenceVersion ? 'fence-mismatch' : null;
}

export async function consumeTotpChallenge(crowi: Crowi, input: ConsumeInput & { matchedStep: number }): Promise<ConsumeChallengeResult> {
  const { tokenHash, matchedStep, commit } = input;
  if (commit) assertPasswordHash(commit.passwordHash);
  const User = crowi.model('User');
  const filter = {
    ...challengeFilter(User, input),
    ...(commit ? reachableAddress : {}),
    $or: [{ lastUsedTotpStep: null }, { lastUsedTotpStep: { $lt: matchedStep } }],
  };

  let user: UserDocument | null;
  if (commit) {
    const before = await User.findOneAndUpdate(filter, [{ $set: { ...commitSet(commit), lastUsedTotpStep: matchedStep } }, removePasskeys], {
      returnDocument: 'before',
      updatePipeline: true,
    }).select(PASSKEY_IDS_SELECT);
    user = before && (await finishCommit(crowi, before, { password: commit.passwordHash, lastUsedTotpStep: matchedStep }));
  } else {
    user = await User.findOneAndUpdate(
      filter,
      { $set: { lastUsedTotpStep: matchedStep, mfaAttempts: MFA_NO_ATTEMPTS }, $pull: { mfaChallenges: { tokenHash } } },
      { returnDocument: 'after' },
    );
  }
  if (!user) return { ok: false, reason: (await consumeFailure(crowi, input)) ?? 'replay' };
  return { ok: true, user };
}

export async function consumeBackupChallenge(crowi: Crowi, input: ConsumeInput & { backupCodeHash: string }): Promise<ConsumeChallengeResult> {
  const { tokenHash, backupCodeHash, commit } = input;
  if (commit) assertPasswordHash(commit.passwordHash);
  const User = crowi.model('User');
  const filter = { ...challengeFilter(User, input), ...(commit ? reachableAddress : {}), 'mfa.totp.backupCodeHashes': backupCodeHash };

  let user: UserDocument | null;
  if (commit) {
    const before = await User.findOneAndUpdate(
      filter,
      [
        {
          $set: {
            ...commitSet(commit),
            'mfa.totp.backupCodeHashes': {
              $filter: { input: '$mfa.totp.backupCodeHashes', cond: { $ne: ['$$this', { $literal: backupCodeHash }] } },
            },
          },
        },
        removePasskeys,
      ],
      { returnDocument: 'before', updatePipeline: true },
    ).select(PASSKEY_IDS_SELECT);
    user = before && (await finishCommit(crowi, before, { password: commit.passwordHash }, backupCodeHash));
  } else {
    user = await User.findOneAndUpdate(
      filter,
      { $pull: { mfaChallenges: { tokenHash }, 'mfa.totp.backupCodeHashes': backupCodeHash }, $set: { mfaAttempts: MFA_NO_ATTEMPTS } },
      { returnDocument: 'after' },
    );
  }
  if (!user) return { ok: false, reason: (await consumeFailure(crowi, input)) ?? 'backup-code-mismatch' };

  await tryAppendSecurityEvent(crowi, {
    kind: 'two_factor.backup_code_used',
    userId: user._id,
    actorId: user._id,
    outcome: 'succeeded',
    metadata: { factor: 'backup' },
  });
  return { ok: true, user };
}
