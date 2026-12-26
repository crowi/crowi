import { decryptWithKey, deriveSubkey, encryptWithKey, getMasterKey, isEncrypted } from './crypto';

/** HKDF `info` of the key TOTP secrets are encrypted under, so it differs from the sensitive Config key. */
export const MFA_SECRET_KEY_INFO = 'crowi:mfa:totp:v1';

/** Public error code for "two-factor cannot be set up on this server". */
export const MFA_ENCRYPTION_UNAVAILABLE = 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE';

export type MfaSecretErrorCode = 'MFA_ENCRYPTION_UNAVAILABLE' | 'MFA_SECRET_NOT_ENCRYPTED' | 'MFA_SECRET_MALFORMED' | 'MFA_SECRET_UNDECRYPTABLE';

export type MfaSecretUnavailableReason = 'not-configured' | 'not-encrypted' | 'malformed' | 'undecryptable';

/** Carries only a closed code: never the secret, the envelope or the key. */
export class MfaSecretError extends Error {
  constructor(readonly code: MfaSecretErrorCode) {
    super(code);
    this.name = 'MfaSecretError';
  }
}

const REASONS: Record<MfaSecretErrorCode, MfaSecretUnavailableReason> = {
  MFA_ENCRYPTION_UNAVAILABLE: 'not-configured',
  MFA_SECRET_NOT_ENCRYPTED: 'not-encrypted',
  MFA_SECRET_MALFORMED: 'malformed',
  MFA_SECRET_UNDECRYPTABLE: 'undecryptable',
};

/** The closed reason of a `decryptMfaSecret` failure; anything else is rethrown. */
export function mfaSecretUnavailableReason(err: unknown): MfaSecretUnavailableReason {
  if (err instanceof MfaSecretError) return REASONS[err.code];
  throw err;
}

function mfaKey(): Buffer {
  let master: Buffer;
  try {
    master = getMasterKey();
  } catch {
    throw new MfaSecretError('MFA_ENCRYPTION_UNAVAILABLE');
  }
  return deriveSubkey(master, MFA_SECRET_KEY_INFO);
}

export function encryptMfaSecret(secret: string): string {
  return encryptWithKey(secret, mfaKey());
}

/** Unlike `decrypt`, never passes an unencrypted value through: every failure throws. */
export function decryptMfaSecret(envelope: unknown): string {
  if (!isEncrypted(envelope)) throw new MfaSecretError('MFA_SECRET_NOT_ENCRYPTED');
  // `enc` : `v1` : iv : tag : ciphertext
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts.slice(2).some((part) => part === '')) throw new MfaSecretError('MFA_SECRET_MALFORMED');
  const key = mfaKey();
  try {
    return decryptWithKey(envelope, key);
  } catch {
    throw new MfaSecretError('MFA_SECRET_UNDECRYPTABLE');
  }
}
