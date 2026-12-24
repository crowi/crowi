/**
 * The two places a web session is minted. `completeInteractiveAuth` is called
 * right after a first factor passed; `reissueSession` is for the paths that do
 * not prompt for a second factor. Nothing else may call `generateTokens`.
 */
import type { TwoFactorMethod } from '@crowi/api-contract';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled, MFA_CHALLENGE_TTL_MS, type MfaChallengePurpose } from 'src/models/user-authentication-state';
import { type AuthRequestOrigin, isAllowedAuthOrigin } from 'src/util/auth-origin';
import { createJwtUtil } from 'src/util/jwt';

import { issueChallenge } from './mfa-challenge';

export const INTERACTIVE_AUTH_CHALLENGE_METHODS: readonly TwoFactorMethod[] = ['totp', 'backup_code'];

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export type InteractiveAuthSource =
  | { kind: 'password' | 'password_reset' | 'activation' | 'invite'; amr: readonly string[] }
  /** A passkey assertion this server has already verified, with user verification: no second factor is asked. */
  | { kind: 'webauthn' };

export type InteractiveAuthCompletion =
  | { kind: 'tokens'; tokens: TokenPair; user: UserDocument }
  | { kind: 'two_factor_required'; challengeToken: string; expiresIn: number; methods: TwoFactorMethod[] }
  | { kind: 'origin_rejected' }
  | { kind: 'unavailable' };

export const unixSeconds = (now: Date): number => Math.floor(now.getTime() / 1000);

/** The `amr` of a session whose second factor just passed. */
export function buildAssuranceAmr(firstFactorAmr: readonly string[], factor: TwoFactorMethod): string[] {
  return [...new Set([...firstFactorAmr, factor === 'totp' ? 'otp' : 'recovery'])];
}

/** An account without two-factor is never refused over its `Origin`. */
export function canIssueTwoFactorChallenge(crowi: Crowi, user: Pick<UserDocument, 'mfa'>, requestOrigin: AuthRequestOrigin): boolean {
  return !isTotpEnabled(user) || isAllowedAuthOrigin(crowi, requestOrigin);
}

export function reissueSession(crowi: Crowi, input: { user: UserDocument; amr: string[]; authTime: number }): TokenPair {
  return createJwtUtil(crowi).generateTokens(input.user, { amr: input.amr, authTime: input.authTime });
}

export async function completeInteractiveAuth(
  crowi: Crowi,
  input: {
    user: UserDocument;
    source: InteractiveAuthSource;
    challengePurpose: MfaChallengePurpose;
    bindingSecret: string;
    requestOrigin: AuthRequestOrigin;
    stagedPasswordHash?: string;
    now?: Date;
  },
): Promise<InteractiveAuthCompletion> {
  const { user, source, requestOrigin } = input;
  const now = input.now ?? new Date();

  if (source.kind === 'webauthn') {
    return { kind: 'tokens', tokens: reissueSession(crowi, { user, amr: ['webauthn'], authTime: unixSeconds(now) }), user };
  }

  if (!isTotpEnabled(user)) {
    return { kind: 'tokens', tokens: reissueSession(crowi, { user, amr: [...source.amr], authTime: unixSeconds(now) }), user };
  }
  if (!canIssueTwoFactorChallenge(crowi, user, requestOrigin)) return { kind: 'origin_rejected' };

  const issued = await issueChallenge(crowi, {
    userId: user._id,
    purpose: input.challengePurpose,
    firstFactorAmr: [...source.amr],
    fenceVersion: user.mfaFenceVersion ?? 0,
    bindingSecret: input.bindingSecret,
    stagedPasswordHash: input.stagedPasswordHash,
    now,
  });
  if (!issued.ok) return { kind: 'unavailable' };
  return {
    kind: 'two_factor_required',
    challengeToken: issued.token,
    expiresIn: MFA_CHALLENGE_TTL_MS / 1000,
    methods: [...INTERACTIVE_AUTH_CHALLENGE_METHODS],
  };
}
