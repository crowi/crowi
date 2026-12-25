'use client';

import * as m from '@paraglide/messages.js';
import { apiClient } from './api-client';
import { storeTokens } from './auth-token';
import { readUserId } from './editor-reauth-account';
import { errorMessage } from './error-message';
import {
  authenticatePasskey,
  type PasskeyAttempt,
  type PasskeyFailure,
  type PasskeyMode,
  passkeyError,
  readHttpFailure,
  stoppedFailure,
} from './passkey-browser';
import { signInNotice } from './passkey-messages';
import type { AuthProviderSummary } from './use-auth-providers';

export type TwoFactorMethod = 'totp' | 'backup_code';

/** The ways an account refused a password sign-in can sign in instead. */
export type UsableSignInMethods = { providers: AuthProviderSummary[]; passkey: boolean };

/** `signInSetupRequired`: the session may only set up a sign-in method until it has one. */
type AuthenticatedResult = { kind: 'authenticated'; username: string; signInSetupRequired?: true };

export type LoginResult =
  | AuthenticatedResult
  | { kind: 'two_factor_required'; methods: TwoFactorMethod[]; challengeToken: string; expiresIn: number }
  | { kind: 'error'; message: string; signInMethods?: UsableSignInMethods };

/** The pending second factor: kept in component state only, never persisted. */
export type TwoFactorChallenge = Extract<LoginResult, { kind: 'two_factor_required' }>;

/** `sign_in_method_required`: the operation went through, but this account does not sign in with a password, so no session. */
export type VerifyTwoFactorResult = AuthenticatedResult | { kind: 'sign_in_method_required' } | { kind: 'error'; message: string; failure?: PasskeyFailure };

/** The credentials were right but belong to someone other than the expected user; nothing was stored. */
export type AccountMismatchResult = { kind: 'account_mismatch' };

/** `undefined` expects nobody in particular; `null` expects someone unknown, which no sign-in can satisfy. */
function isOtherAccount(userId: string, expectedUserId: string | null | undefined): boolean {
  return expectedUserId !== undefined && (!expectedUserId || userId !== expectedUserId);
}

/**
 * Shared email/password login. Posts to `/auth/login`, and on a 200
 * persists the returned token pair via `storeTokens` (which also mirrors
 * the access token into the `crowi.accessToken` cookie and — because it
 * writes localStorage — fires a `storage` event other tabs observe).
 *
 * Used by both the public login form and the editor's inline
 * session-reauth modal so the two stay in lock-step (single source of
 * truth for the wire format + token persistence). The caller owns
 * navigation / UI state and never stores tokens itself. The challenge
 * token of a 202 is only returned, never persisted.
 */
export function loginWithPassword(email: string, password: string, expectedUserId?: undefined): Promise<LoginResult>;
export function loginWithPassword(email: string, password: string, expectedUserId: string | null): Promise<LoginResult | AccountMismatchResult>;
export async function loginWithPassword(email: string, password: string, expectedUserId?: string | null): Promise<LoginResult | AccountMismatchResult> {
  try {
    const response = await apiClient.auth.login.$post({
      json: { email, password },
    });

    if (response.status === 200) {
      const body = await response.json();
      if (isOtherAccount(body.user.id, expectedUserId)) return { kind: 'account_mismatch' };
      storeTokens(body, body.expiresIn);
      // The login response already carries the signed-in user, so the
      // caller can compute its default landing path (`/user/<username>`)
      // without a follow-up `/me` round-trip.
      return { kind: 'authenticated', username: body.user.username, ...setupMark(body) };
    }

    if (response.status === 202) {
      const { methods, challengeToken, expiresIn } = await response.json();
      return { kind: 'two_factor_required', methods, challengeToken, expiresIn };
    }

    if (response.status === 401 || response.status === 403 || response.status === 503) {
      const body = await response.json();
      const message = errorMessage(body.error?.code, body.error?.message || m['auth.login.error']());
      return 'providers' in body ? { kind: 'error', message, signInMethods: { providers: body.providers, passkey: body.passkey } } : { kind: 'error', message };
    }

    return { kind: 'error', message: m['auth.login.unexpected_error']() };
  } catch {
    return { kind: 'error', message: m['auth.common.server_error']() };
  }
}

const setupMark = (body: { signInSetupRequired?: true }) => (body.signInSetupRequired ? { signInSetupRequired: true as const } : {});

type VerifyTwoFactorInput = { challengeToken: string; method: TwoFactorMethod; code: string };

/** Second factor for a challenge returned by a sign-in route. Stores the token pair itself on success. */
export function verifyTwoFactor(input: VerifyTwoFactorInput, expectedUserId?: undefined): Promise<VerifyTwoFactorResult>;
export function verifyTwoFactor(input: VerifyTwoFactorInput, expectedUserId: string | null): Promise<VerifyTwoFactorResult | AccountMismatchResult>;
export async function verifyTwoFactor(input: VerifyTwoFactorInput, expectedUserId?: string | null): Promise<VerifyTwoFactorResult | AccountMismatchResult> {
  try {
    const response = await apiClient.auth['two-factor'].verify.$post({ json: input });

    if (response.status === 200) {
      const body = await response.json();
      if (isOtherAccount(body.user.id, expectedUserId)) return { kind: 'account_mismatch' };
      if (!('accessToken' in body)) return { kind: 'sign_in_method_required' };
      storeTokens(body, body.expiresIn);
      return { kind: 'authenticated', username: body.user.username, ...setupMark(body) };
    }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      const body = await response.json();
      const error = 'error' in body ? body.error : undefined;
      return { kind: 'error', message: errorMessage(error?.code, error?.message || m['auth.login.error']()) };
    }

    return { kind: 'error', message: m['auth.login.unexpected_error']() };
  } catch {
    return { kind: 'error', message: m['auth.common.server_error']() };
  }
}

/** `cancelled`, `expired` and `interrupted` stored nothing; only an `interrupted` one says nothing to the user. */
export type PasskeyLoginResult = VerifyTwoFactorResult | { kind: 'cancelled' | 'expired' | 'interrupted'; failure?: PasskeyFailure };

function stopped(failure: PasskeyFailure): PasskeyLoginResult {
  if (failure.kind === 'cancelled' || failure.kind === 'expired' || failure.kind === 'interrupted') return { kind: failure.kind, failure };
  return { kind: 'error', message: signInNotice(failure).text, failure };
}

/** How the assertion is asked for; `onAssertion` is only called in `autofill` mode. */
export interface PasskeyCeremony {
  mode?: PasskeyMode;
  onAssertion?: () => void;
}

/**
 * Sign-in with a passkey alone. Stores the token pair itself, and only while
 * the attempt is still the current one. With `expectedUserId`, a session for
 * anyone else is not stored.
 */
export function loginWithPasskey(attempt: PasskeyAttempt, expectedUserId?: undefined, ceremony?: PasskeyCeremony): Promise<PasskeyLoginResult>;
export function loginWithPasskey(
  attempt: PasskeyAttempt,
  expectedUserId: string | null,
  ceremony?: PasskeyCeremony,
): Promise<PasskeyLoginResult | AccountMismatchResult>;
export async function loginWithPasskey(
  attempt: PasskeyAttempt,
  expectedUserId?: string | null,
  ceremony?: PasskeyCeremony,
): Promise<PasskeyLoginResult | AccountMismatchResult> {
  const halted = () => stopped(stoppedFailure(attempt));
  try {
    const requestedAt = Date.now();
    const optionsResponse = await apiClient.auth.passkeys.options.$post({ json: {} }, { init: { signal: attempt.signal } });
    if (optionsResponse.status !== 200) return stopped(passkeyError(await readHttpFailure(optionsResponse), attempt));
    const { challengeToken, expiresIn, options } = await optionsResponse.json();
    attempt.setDeadline(expiresIn, requestedAt);
    if (!attempt.isActive() || attempt.isExpired()) return halted();

    const assertion =
      ceremony?.mode === 'autofill'
        ? await authenticatePasskey(options, attempt, { onAssertion: ceremony.onAssertion })
        : await authenticatePasskey(options, attempt);
    if (!attempt.isActive() || attempt.isExpired()) return halted();

    const response = await apiClient.auth.passkeys.verify.$post({ json: { challengeToken, response: assertion } }, { init: { signal: attempt.signal } });
    if (response.status !== 200) return stopped(passkeyError(await readHttpFailure(response), attempt));
    const body = await response.json();
    // No `await` from here to `storeTokens`: nothing may cancel the attempt in between.
    if (!attempt.isActive()) return halted();
    const claimed = [body.user.id, readUserId(body.accessToken), readUserId(body.refreshToken)];
    if (expectedUserId === undefined) {
      if (!claimed.every((userId) => userId !== null && userId === body.user.id)) return stopped({ kind: 'refused' });
    } else if (!expectedUserId || !claimed.every((userId) => userId === expectedUserId)) {
      return { kind: 'account_mismatch' };
    }
    storeTokens(body, body.expiresIn);
    return { kind: 'authenticated', username: body.user.username };
  } catch (error) {
    return stopped(passkeyError(error, attempt));
  }
}
