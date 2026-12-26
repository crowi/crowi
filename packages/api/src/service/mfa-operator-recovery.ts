/**
 * The operator's way back into an account locked out of two-factor authentication:
 * names one account and removes its second factor and passkeys through `resetAllCredentials`;
 * and the removal of every passkey before going back to an older build.
 */
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { assertSecurityEventReason } from 'src/models/security-event';
import { USER_UNIQUE_COLLATION, type UserDocument } from 'src/models/user';
import { isTotpEnabled, nextCounter } from 'src/models/user-authentication-state';

import { HAS_FACTOR, resetAllCredentials } from './mfa-reset';
import { appendPasskeyEvent } from './passkey-notice';

/** Leaf paths only: selecting the parent `mfa` would also load the `select: false` secrets under it. */
export const TWO_FACTOR_RECOVERY_USER_PROJECTION = '_id username email name status lang mfa.totp.enabledAt';

export type TwoFactorRecoveryIdentifierKind = 'id' | 'email' | 'username';
export type TwoFactorRecoveryStatus = 'registered' | 'active' | 'suspended' | 'deleted' | 'invited' | 'unknown';

export type TwoFactorRecoveryTarget = {
  userId: string;
  username: string;
  email: string;
  name: string;
  status: TwoFactorRecoveryStatus;
  lang: string | null;
  twoFactorEnabled: boolean;
  passkeyCount: number;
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

const targetOf = (crowi: Crowi, user: UserDocument, passkeyCount: number): TwoFactorRecoveryTarget => ({
  userId: String(user._id),
  username: user.username ?? '',
  email: user.email ?? '',
  name: user.name ?? '',
  status: statusOf(crowi, user.status),
  lang: user.lang ?? null,
  twoFactorEnabled: isTotpEnabled(user),
  passkeyCount,
});

/** Counted in the database: no key material is loaded. */
async function countPasskeys(crowi: Crowi, userId: Types.ObjectId): Promise<number> {
  const [row] = await crowi
    .model('User')
    .aggregate<{ count: number }>([{ $match: { _id: userId } }, { $project: { count: { $size: { $ifNull: ['$mfa.passkeys', []] } } } }])
    .read('primary');
  return row?.count ?? 0;
}

export type TwoFactorSummary = { enabled: boolean; passkeyCount: number; backupCodesSaved: boolean | null };

/** The second factors of several accounts in one query, computed in the database: no secret, hash or key name is loaded. */
export async function readTwoFactorSummaries(crowi: Crowi, userIds: Types.ObjectId[]): Promise<Map<string, TwoFactorSummary>> {
  const isSet = (path: string) => ({ $ne: [{ $ifNull: [path, null] }, null] });
  const rows = await crowi
    .model('User')
    .aggregate<{ _id: Types.ObjectId; enabled: boolean; passkeyCount: number; saved: boolean }>([
      { $match: { _id: { $in: userIds } } },
      {
        $project: {
          enabled: isSet('$mfa.totp.enabledAt'),
          passkeyCount: { $size: { $ifNull: ['$mfa.passkeys', []] } },
          saved: isSet('$mfa.totp.backupCodesConfirmedAt'),
        },
      },
    ])
    .read('primary');
  return new Map(
    rows.map((row) => [String(row._id), { enabled: row.enabled, passkeyCount: row.passkeyCount, backupCodesSaved: row.enabled ? row.saved : null }]),
  );
}

/** Whether the account has two-factor on or a passkey; one query that reads the id only. */
export async function hasSecondFactor(crowi: Crowi, userId: Types.ObjectId): Promise<boolean> {
  return (
    (await crowi
      .model('User')
      .exists({ _id: userId, ...HAS_FACTOR })
      .read('primary')) !== null
  );
}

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
  return user ? { ok: true, target: targetOf(crowi, user, await countPasskeys(crowi, user._id)) } : { ok: false, reason: 'user-not-found' };
}

export type DisableTwoFactorByOperatorInput = { userId: string; reason: string; actorId?: string; operationId?: string };

export type DisableTwoFactorByOperatorResult =
  /** `linkedProviders` still sign in after the reset; `null` when they could not be read. */
  | { ok: true; changed: true; auditRecorded: boolean; linkedProviders: string[] | null; passkeysRemoved: number }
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
 * Writes nothing unless two-factor is enabled or the account has a passkey: the reset ends every credential of the
 * account, so it must not run for an account that has neither.
 */
export async function disableTwoFactorByOperator(crowi: Crowi, input: DisableTwoFactorByOperatorInput): Promise<DisableTwoFactorByOperatorResult> {
  const { userId, reason, actorId, operationId } = input;
  if (!Types.ObjectId.isValid(userId)) return { ok: false, reason: 'user-not-found' };
  if (!isValidReason(reason)) return { ok: false, reason: 'invalid-reason' };

  const user = await findById(crowi, userId);
  if (!user) return { ok: false, reason: 'user-not-found' };
  if (!isTotpEnabled(user) && (await countPasskeys(crowi, user._id)) === 0) return { ok: true, changed: false };

  const reset = await resetAllCredentials(crowi, { userId, reason, actorId, operationId });
  if (!reset.ok) return reset.reason === 'nothing-to-reset' ? { ok: true, changed: false } : { ok: false, reason: 'user-not-found' };
  return {
    ok: true,
    changed: true,
    auditRecorded: reset.auditRecorded,
    linkedProviders: await readLinkedProviders(crowi, userId),
    passkeysRemoved: reset.passkeysRemoved,
  };
}

export type PurgePasskeysResult = { affectedAccounts: number; remainingPasskeys: number; remainingChallenges: number };

/**
 * For going back to a build without passkeys, with every api stopped: removes every stored key of every account (and
 * ends those accounts' web sessions) and every challenge. Safe to repeat; an account without keys is not touched.
 */
export async function purgePasskeysWhileStopped(crowi: Crowi): Promise<PurgePasskeysResult> {
  const User = crowi.model('User');
  const Challenges = crowi.model('WebAuthnChallenge');
  const withKeys = { 'mfa.passkeys.0': { $exists: true } };
  const owners = await User.find(withKeys).select('_id').read('primary').lean<{ _id: Types.ObjectId }[]>().exec();
  const updated = await User.updateMany(
    withKeys,
    [{ $set: { authVersion: nextCounter('authVersion'), mfaFenceVersion: nextCounter('mfaFenceVersion') } }, { $unset: 'mfa.passkeys' }],
    { updatePipeline: true },
  );
  await Challenges.deleteMany({});
  for (const owner of owners) {
    await appendPasskeyEvent(crowi, { kind: 'passkey.recovery', userId: owner._id, actorId: null, metadata: { source: 'operator' } });
  }

  const [remaining] = await User.aggregate<{ total: number }>([{ $group: { _id: null, total: { $sum: { $size: { $ifNull: ['$mfa.passkeys', []] } } } } }]).read(
    'primary',
  );
  return {
    affectedAccounts: updated.modifiedCount,
    remainingPasskeys: remaining?.total ?? 0,
    remainingChallenges: await Challenges.countDocuments({}).read('primary'),
  };
}

export const OPERATOR_NOTICE_TIMEOUT_MS = 10_000;

/**
 * Best effort: the reset runs without the Config collection, so the mailer is brought up afterwards, and anything that
 * fails (a lost encryption key, a plugin, the transport) leaves the reset as it was.
 */
export async function trySendOperatorPasskeyNotice(
  crowi: Crowi,
  input: { to: string; lang: string | null; removedCount: number },
): Promise<'sent' | 'unavailable'> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'unavailable'>((resolve) => {
    timer = setTimeout(() => resolve('unavailable'), OPERATOR_NOTICE_TIMEOUT_MS);
  });
  const attempt = (async (): Promise<'sent' | 'unavailable'> => {
    try {
      if (!input.to || input.removedCount <= 0) return 'unavailable';
      await crowi.setupConfig();
      crowi.setupRenderer({ registerPageEventListeners: false });
      await crowi.setupPlugins();
      await crowi.setupMailer();
      const mailer = crowi.getMailer();
      if (!mailer.isConfigured()) return 'unavailable';
      await mailer.sendPasskeyNotice(input.to, input.lang ?? undefined, 'removed');
      return 'sent';
    } catch {
      return 'unavailable';
    }
  })();
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
