/** Vocabulary of a user's two-factor state, and the one place missing fields are normalised. */
import type { UserDocument } from './user';

export const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MFA_MAX_CHALLENGES = 5;
export const MFA_ATTEMPT_CAP = 5;
export const MFA_ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
export const MFA_ENROLLMENT_TTL_MS = 10 * 60 * 1000;
/** `mfaAttempts` with nothing spent. */
export const MFA_NO_ATTEMPTS: Readonly<MfaAttemptState> = { windowStartedAt: null, count: 0 };
/** `amr` values that show a second factor was presented. A passkey with user verification is two factors in one. */
export const MFA_ASSURANCE_AMR: readonly string[] = ['otp', 'recovery', 'hwk', 'swk', 'webauthn'];
/** `hwk` / `swk` are reserved. `password_setup` marks a session that may only set up a sign-in method. */
export const AMR_VALUES: readonly string[] = ['pwd', 'otp', 'recovery', 'activation', 'invite', 'ext', 'hwk', 'swk', 'webauthn', 'password_setup'];

/** Pipeline expression: `field` plus one, a row without it counting as 0. */
export const nextCounter = (field: string) => ({ $add: [{ $ifNull: [`$${field}`, 0] }, 1] });

export const MAX_PASSKEYS = 10;

export interface PasskeyCredential {
  /** Crowi's own id; new for every registration, so a stale reader cannot mistake a re-registered key for the old one. */
  id: string;
  /** Canonical base64url. Compared byte for byte: no case folding. */
  credentialId: string;
  publicKey: Buffer;
  rpId: string;
  counter: number;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  transports: string[];
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export type MfaChallengePurpose = 'login' | 'password_reset' | 'policy_setup' | 'step_up';

export interface MfaChallenge {
  tokenHash: string;
  bindingHash: string;
  purpose: MfaChallengePurpose;
  firstFactorAmr: string[];
  /** `mfaFenceVersion` when the challenge was issued. */
  fenceVersion: number;
  /** A password that only takes effect once the second factor succeeds. */
  stagedPasswordHash: string | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface MfaAttemptState {
  windowStartedAt: Date | null;
  count: number;
}

export interface PendingTwoFactorEnrollment {
  secretEncrypted: string;
  expiresAt: Date;
}

export interface TwoFactorState {
  enabledAt: Date | null;
  secretEncrypted: string | null;
  backupCodeHashes: string[];
  backupCodesGeneratedAt: Date | null;
  backupCodesConfirmedAt: Date | null;
  pendingEnrollment: PendingTwoFactorEnrollment | null;
}

export interface UserAuthenticationState {
  authVersion: number;
  mfaFenceVersion: number;
  passwordResetGeneration: number;
  activationGeneration: number;
  lastUsedTotpStep: number | null;
  mfaAttempts: MfaAttemptState;
  mfaChallenges: MfaChallenge[];
  mfa: { totp: TwoFactorState | null };
}

/** A plain copy of a stored challenge. */
export function toMfaChallenge(stored: MfaChallenge): MfaChallenge {
  return {
    tokenHash: stored.tokenHash,
    bindingHash: stored.bindingHash,
    purpose: stored.purpose,
    firstFactorAmr: [...stored.firstFactorAmr],
    fenceVersion: stored.fenceVersion,
    stagedPasswordHash: stored.stagedPasswordHash ?? null,
    expiresAt: stored.expiresAt,
    createdAt: stored.createdAt,
  };
}

/**
 * Fields the query did not select read as `null` / `[]` too, so a `null`
 * `secretEncrypted` does not mean there is no secret. Use `isTotpEnabled` to
 * decide whether two-factor is on.
 */
export function readUserAuthenticationState(user: UserDocument): UserAuthenticationState {
  const totp = user.mfa?.totp;
  const pending = totp?.pendingEnrollment;
  return {
    authVersion: user.authVersion ?? 0,
    mfaFenceVersion: user.mfaFenceVersion ?? 0,
    passwordResetGeneration: user.passwordResetGeneration ?? 0,
    activationGeneration: user.activationGeneration ?? 0,
    lastUsedTotpStep: user.lastUsedTotpStep ?? null,
    mfaAttempts: { windowStartedAt: user.mfaAttempts?.windowStartedAt ?? null, count: user.mfaAttempts?.count ?? 0 },
    mfaChallenges: (user.mfaChallenges ?? []).map(toMfaChallenge),
    mfa: {
      totp: totp
        ? {
            enabledAt: totp.enabledAt ?? null,
            secretEncrypted: totp.secretEncrypted ?? null,
            backupCodeHashes: [...(totp.backupCodeHashes ?? [])],
            backupCodesGeneratedAt: totp.backupCodesGeneratedAt ?? null,
            backupCodesConfirmedAt: totp.backupCodesConfirmedAt ?? null,
            pendingEnrollment: pending?.secretEncrypted ? { secretEncrypted: pending.secretEncrypted, expiresAt: pending.expiresAt } : null,
          }
        : null,
    },
  };
}

/**
 * `enabledAt` alone: the secret is not selected by default, and requiring it
 * would read an enrolled user as not enrolled. A missing or unreadable secret
 * fails verification instead.
 */
export function isTotpEnabled(user: Pick<UserDocument, 'mfa'>): boolean {
  return user.mfa?.totp?.enabledAt != null;
}

export function hasMfaAssurance(amr: readonly string[] | undefined): boolean {
  return (amr ?? []).some((method) => MFA_ASSURANCE_AMR.includes(method));
}

/** Query match for `authVersion` / `mfaFenceVersion`: a missing counter and 0 are the same generation. */
export const versionMatch = (version: number) => (version === 0 ? { $in: [0, null] } : version);
