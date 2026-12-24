/** Shared by the anonymous and the signed-in passkey routes. */
import type { PasskeyError } from '@crowi/api-contract';

import type { PasskeyBudgetScope } from 'src/service/webauthn-challenge';

export const PASSKEY_BODY_LIMIT_BYTES = 16 * 1024;
export const JSON_CONTENT_TYPE = /^application\/json\s*(;.*)?$/i;

export const passkeyErrorBody = <C extends PasskeyError['error']['code']>(code: C, message: string, details?: Record<string, unknown>) => ({
  error: { code, message, ...(details ? { details } : {}) },
});

export const PASSKEY_UNAVAILABLE_BODY = passkeyErrorBody('PASSKEY_UNAVAILABLE', 'Passkeys are unavailable');
export const PAYLOAD_TOO_LARGE_BODY = passkeyErrorBody('PAYLOAD_TOO_LARGE', 'The request body is too large');
export const rateLimitedBody = (retryAfterSeconds: number) => passkeyErrorBody('PASSKEY_RATE_LIMITED', 'Too many attempts', { retryAfterSeconds });

export type BudgetRequest = { scope: PasskeyBudgetScope; subject: string };
