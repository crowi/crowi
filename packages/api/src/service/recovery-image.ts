/**
 * A recovery reads the pre-image of its one update, to know which passkeys it
 * removed, and rebuilds the post-image from it, so that the token it issues
 * carries the generations of that update and nothing a later request wrote.
 */
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { INITIAL_API_CREDENTIAL_VERSION } from 'src/util/jwt';

/** The stored keys without their key material, on top of the default fields: enough to count what the update removes. */
export const PASSKEY_IDS_SELECT = '+mfa.passkeys -mfa.passkeys.publicKey -mfa.passkeys.credentialId';

type Counter = 'authVersion' | 'mfaFenceVersion' | 'passwordResetGeneration' | 'activationGeneration' | 'apiCredentialVersion';

export function recoveryPostImage(
  crowi: Crowi,
  before: UserDocument,
  changes: { raise: readonly Counter[]; set?: Record<string, unknown>; unsetPassword?: boolean; unsetTotp?: boolean; removeBackupHash?: string },
): { user: UserDocument; passkeysRemoved: number } {
  const passkeysRemoved = before.mfa?.passkeys?.length ?? 0;
  const image = before.toObject({ transform: false }) as unknown as Record<string, unknown> & {
    mfa?: { passkeys?: unknown; totp?: { backupCodeHashes?: string[] } | null };
  };
  if (image.mfa) delete image.mfa.passkeys;
  for (const field of changes.raise) {
    const initial = field === 'apiCredentialVersion' ? INITIAL_API_CREDENTIAL_VERSION : 0;
    image[field] = ((image[field] as number | null | undefined) ?? initial) + 1;
  }
  if (changes.unsetPassword) delete image.password;
  if (changes.unsetTotp && image.mfa) delete image.mfa.totp;
  if (changes.removeBackupHash && image.mfa?.totp?.backupCodeHashes) {
    image.mfa.totp.backupCodeHashes = image.mfa.totp.backupCodeHashes.filter((hash) => hash !== changes.removeBackupHash);
  }
  Object.assign(image, changes.set);
  return { user: crowi.model('User').hydrate(image) as unknown as UserDocument, passkeysRemoved };
}
