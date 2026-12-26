/**
 * The cookie that binds a pending second-factor challenge to the browser that
 * started it. It never authenticates anything, and one browser holds one value
 * so parallel challenges do not overwrite each other.
 */
import { MFA_CHALLENGE_TTL_MS } from 'src/models/user-authentication-state';

import { readOrIssueBindingValue } from './oauth-authorize-context';

export const PREAUTH_BINDING_COOKIE = 'crowi.preauth';
/** `/api`, not `/api/auth`, so invite acceptance reads the same cookie as the other issuers. */
export const PREAUTH_BINDING_COOKIE_PATH = '/api';
export const PREAUTH_BINDING_COOKIE_TTL_SECONDS = MFA_CHALLENGE_TTL_MS / 1000;

export const preauthBindingCookieOptions = (nodeEnv: string, path: string = PREAUTH_BINDING_COOKIE_PATH) => ({
  httpOnly: true as const,
  sameSite: 'Strict' as const,
  secure: nodeEnv === 'production',
  path,
  maxAge: PREAUTH_BINDING_COOKIE_TTL_SECONDS,
});

/**
 * A fixed value set and read back before two-factor can be turned on, so a setup that drops the sign-in cookie
 * (web and api on different sites, or production over plain HTTP) is refused instead of locking the account out.
 * Its attributes are the binding cookie's, which is what makes the check mean anything, minus the short lifetime.
 */
export const PREAUTH_CHECK_COOKIE = 'crowi.preauth-check';
export const PREAUTH_CHECK_VALUE = '1';

export const preauthCheckCookieOptions = (nodeEnv: string) => {
  const { maxAge: _maxAge, ...options } = preauthBindingCookieOptions(nodeEnv);
  return options;
};

/**
 * The anonymous passkey sign-in has a cookie of its own: sharing `crowi.preauth` would let an options request that
 * overlaps a password sign-in rebind the pending second-factor challenge to another value.
 */
export const PASSKEY_BINDING_COOKIE = 'crowi.passkey-preauth';
export const PASSKEY_BINDING_COOKIE_PATH = '/api/auth/passkeys';

/** `issued` says the value is new; a `Set-Cookie` is due on every challenge regardless, to extend the lifetime. */
export const readOrIssuePreauthBinding = (cookieValue: string | undefined): { value: string; issued: boolean } => readOrIssueBindingValue(cookieValue);
