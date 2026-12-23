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

export const preauthBindingCookieOptions = (nodeEnv: string) => ({
  httpOnly: true as const,
  sameSite: 'Strict' as const,
  secure: nodeEnv === 'production',
  path: PREAUTH_BINDING_COOKIE_PATH,
  maxAge: PREAUTH_BINDING_COOKIE_TTL_SECONDS,
});

/** `issued` says the value is new; a `Set-Cookie` is due on every challenge regardless, to extend the lifetime. */
export const readOrIssuePreauthBinding = (cookieValue: string | undefined): { value: string; issued: boolean } => readOrIssueBindingValue(cookieValue);
