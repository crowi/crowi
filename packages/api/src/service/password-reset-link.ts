import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { createMailTokenUtil } from 'src/util/mail-token';
import { isReservedAccountEmail, RESERVED_ACCOUNT_EMAIL_MESSAGE } from 'src/util/reserved-account-email';
import { recordPasskeyRecovery } from './passkey-notice';
import { PASSKEY_IDS_SELECT, recoveryPostImage } from './recovery-image';

/** A reset-page URL bound to the user's current reset generation. */
export function mintPasswordResetUrl(crowi: Crowi, user: Pick<UserDocument, '_id' | 'email' | 'passwordResetGeneration'>): { url: string; expiresAt: Date } {
  if (isReservedAccountEmail(user.email)) throw new Error(RESERVED_ACCOUNT_EMAIL_MESSAGE);
  const { token, expiresAt } = createMailTokenUtil().signMailToken({
    purpose: 'reset',
    userId: user._id.toString(),
    email: user.email,
    resetGeneration: user.passwordResetGeneration ?? 0,
  });
  const baseUrl = crowi.getBaseUrl() || '';
  return { url: `${baseUrl}/reset-password?token=${token}`, expiresAt };
}

/**
 * The administrator-initiated reset. One update signs the user out of every web session (`authVersion`),
 * removes the current password and every passkey, kills every reset link issued before (`passwordResetGeneration`) and
 * voids pending second-factor challenges (`mfaFenceVersion`); the returned link carries the new generation.
 * `null` when the user is not active or has a reserved address, in which case nothing changed.
 */
export async function issueAdminPasswordResetLink(
  crowi: Crowi,
  userId: Types.ObjectId,
  actorId: Types.ObjectId | null = null,
): Promise<{ user: UserDocument; url: string; expiresAt: Date } | null> {
  const User = crowi.model('User');
  const current = await User.findOne({ _id: userId, status: User.STATUS_ACTIVE }).select('email').read('primary').lean<{ email: string } | null>();
  if (!current || isReservedAccountEmail(current.email)) return null;
  const before = await User.findOneAndUpdate(
    { _id: userId, status: User.STATUS_ACTIVE, email: current.email },
    { $inc: { authVersion: 1, passwordResetGeneration: 1, mfaFenceVersion: 1 }, $unset: { password: '', 'mfa.passkeys': '' } },
    { returnDocument: 'before' },
  ).select(PASSKEY_IDS_SELECT);
  if (!before) return null;
  const { user, passkeysRemoved } = recoveryPostImage(crowi, before, {
    raise: ['authVersion', 'passwordResetGeneration', 'mfaFenceVersion'],
    unsetPassword: true,
  });
  await recordPasskeyRecovery(crowi, { user, removed: passkeysRemoved, source: 'admin', actorId });
  return { user, ...mintPasswordResetUrl(crowi, user) };
}

/** Whether "forgot password" can reach a user: mail can be sent and there is a URL to link to. */
export const canSendPasswordReset = (crowi: Crowi): boolean => crowi.getMailer().isConfigured() && Boolean(crowi.getBaseUrl());
