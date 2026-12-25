/** Shared by the anonymous and the signed-in passkey routes. */
import type { PasskeyError } from '@crowi/api-contract';
import type { Context } from 'hono';

import type { PasskeyBudgetScope } from 'src/service/webauthn-challenge';

import type { CrowiHonoBindings } from '../../app';

export const PASSKEY_BODY_LIMIT_BYTES = 16 * 1024;
export const JSON_CONTENT_TYPE = /^application\/json\s*(;.*)?$/i;

export const passkeyErrorBody = <C extends PasskeyError['error']['code']>(code: C, message: string, details?: Record<string, unknown>) => ({
  error: { code, message, ...(details ? { details } : {}) },
});

export const PASSKEY_UNAVAILABLE_BODY = passkeyErrorBody('PASSKEY_UNAVAILABLE', 'Passkeys are unavailable');
export const PAYLOAD_TOO_LARGE_BODY = passkeyErrorBody('PAYLOAD_TOO_LARGE', 'The request body is too large');
export const RECENT_AUTH_BODY = passkeyErrorBody('PASSKEY_RECENT_AUTH_REQUIRED', 'Sign in again to continue');
export const rateLimitedBody = (retryAfterSeconds: number) => passkeyErrorBody('PASSKEY_RATE_LIMITED', 'Too many attempts', { retryAfterSeconds });

/** The assurance claims of the web session; a PAT or OAuth caller has none. */
export const sessionClaims = (c: Context<CrowiHonoBindings>) => {
  const auth = c.get('authContext');
  return auth.kind === 'web' ? { amr: auth.amr ?? [], authTime: auth.authTime } : { amr: [], authTime: undefined };
};

export type BudgetRequest = { scope: PasskeyBudgetScope; subject: string };
