/**
 * The only place that talks to WebAuthn. The library is loaded when an operation
 * starts, and the only type conversions between the wire contract and the
 * library types live here.
 */

import type { PasskeyAuthenticationOptions, PasskeyAuthenticationResponse, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@crowi/api-contract';

type WebAuthnLibrary = typeof import('@simplewebauthn/browser');

/** One operation the user started: everything it waits for checks this before going on. */
export interface PasskeyAttempt {
  signal: AbortSignal;
  isActive: () => boolean;
  /** Only ever shortens the deadline. */
  setDeadline: (expiresIn: number, requestedAt: number) => void;
  /** Compares the clock with the deadline: a timer can fire late after sleep. */
  isExpired: () => boolean;
}

export interface PasskeyFailure {
  status?: number;
  kind: 'cancelled' | 'expired' | 'interrupted' | 'duplicate' | 'unavailable' | 'refused' | 'rate_limited' | 'network' | 'api';
  code?: string;
  retryAfterSeconds?: number;
}

class PasskeyBrowserError extends Error {
  constructor(readonly failure: PasskeyFailure) {
    super(`passkey ${failure.kind}`);
    this.name = 'PasskeyBrowserError';
  }
}

/** What an HTTP answer says, without the body. */
export interface PasskeyHttpFailure {
  status: number;
  code?: string;
  retryAfterSeconds?: number;
}

const isHttpFailure = (value: unknown): value is PasskeyHttpFailure =>
  typeof value === 'object' && value !== null && typeof (value as { status?: unknown }).status === 'number';

export const DEFAULT_RETRY_AFTER_SECONDS = 300;

/** `autofill` waits behind the email field until the user picks a passkey from the browser's suggestions. */
export type PasskeyMode = 'button' | 'autofill';

export async function readHttpFailure(response: { status: number; json: () => Promise<unknown> }): Promise<PasskeyHttpFailure> {
  const body = (await response.json().catch(() => undefined)) as { error?: { code?: unknown; details?: { retryAfterSeconds?: unknown } } } | null | undefined;
  const code = typeof body?.error?.code === 'string' ? body.error.code : undefined;
  const retry = body?.error?.details?.retryAfterSeconds;
  return { status: response.status, code, ...(typeof retry === 'number' && Number.isInteger(retry) && retry > 0 ? { retryAfterSeconds: retry } : {}) };
}

/** A 5xx that names none of the passkey or two-factor codes leaves it unknown whether the change was made. */
function classifyHttp({ status, code, retryAfterSeconds }: PasskeyHttpFailure): PasskeyFailure {
  const base = { status, code };
  if (status === 429) return { ...base, kind: 'rate_limited', retryAfterSeconds: retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS };
  if (code === 'PASSKEY_UNAVAILABLE' || code === 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE') return { ...base, kind: 'unavailable' };
  if (status >= 500 && !code?.startsWith('PASSKEY_') && !code?.startsWith('TWO_FACTOR_')) return { ...base, kind: 'network' };
  if (code === 'AUTH_REQUEST_REJECTED') return { ...base, kind: 'unavailable' };
  if (code === 'PASSKEY_INVALID' || code === 'PASSKEY_INTENT_INVALID') return { ...base, kind: 'refused' };
  if (code === 'PASSKEY_DUPLICATE') return { ...base, kind: 'duplicate' };
  return { ...base, kind: 'api' };
}

export function passkeyError(error: unknown, attempt: PasskeyAttempt): PasskeyFailure {
  if (error instanceof PasskeyBrowserError) return error.failure;
  if (attempt.isExpired()) return { kind: 'expired' };
  if (!attempt.isActive()) return { kind: 'interrupted' };
  if (isHttpFailure(error)) return classifyHttp(error);
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  switch (name) {
    case 'AbortError':
      return { kind: 'cancelled' };
    case 'NotAllowedError':
      return { kind: 'cancelled', code: name };
    case 'InvalidStateError':
      return { kind: 'duplicate', code: name };
    case 'SecurityError':
      return { kind: 'unavailable', code: name };
    case 'TypeError':
    case 'TimeoutError':
    case 'SyntaxError':
      return { kind: 'network' };
    default:
      // `fetch` rejects with the abort reason itself, which is a string for our own timeout.
      return typeof error === 'string' ? { kind: 'network' } : { kind: 'api' };
  }
}

export function supportsPasskeys(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.get === 'function' &&
    typeof navigator.credentials?.create === 'function'
  );
}

export async function supportsPasskeyAutofill(): Promise<boolean> {
  try {
    return (await window.PublicKeyCredential?.isConditionalMediationAvailable?.()) === true;
  } catch {
    return false;
  }
}

let promptSequence = 0;

/** Why an attempt that may no longer go on was stopped. */
export const stoppedFailure = (attempt: PasskeyAttempt): PasskeyFailure => ({ kind: attempt.isExpired() ? 'expired' : 'interrupted' });

async function ceremony<T>(attempt: PasskeyAttempt, start: (library: WebAuthnLibrary) => Promise<T>): Promise<T> {
  const library = await import('@simplewebauthn/browser');
  if (!attempt.isActive() || attempt.isExpired()) throw new PasskeyBrowserError(stoppedFailure(attempt));

  const promptId = ++promptSequence;
  const cancel = () => {
    if (promptId === promptSequence) library.WebAuthnAbortService.cancelCeremony();
  };
  attempt.signal.addEventListener('abort', cancel);
  try {
    const response = await start(library);
    if (!attempt.isActive() || attempt.isExpired()) throw new PasskeyBrowserError(stoppedFailure(attempt));
    return response;
  } catch (error) {
    throw new PasskeyBrowserError(passkeyError(error, attempt));
  } finally {
    attempt.signal.removeEventListener('abort', cancel);
  }
}

/** Passing `autofill` waits in conditional mediation; `onAssertion` is the first sign that the user picked a passkey. */
export async function authenticatePasskey(
  options: PasskeyAuthenticationOptions,
  attempt: PasskeyAttempt,
  autofill?: { onAssertion?: () => void },
): Promise<PasskeyAuthenticationResponse> {
  return ceremony(attempt, async (library) => {
    const optionsJSON = options as Parameters<WebAuthnLibrary['startAuthentication']>[0]['optionsJSON'];
    const response = await library.startAuthentication(
      autofill
        ? {
            optionsJSON,
            useBrowserAutofill: true,
            // The library checks for support before it creates the signal `cancelCeremony` aborts,
            // so an attempt that ended in between is only stopped here.
            overrideGetOptions: (getOptions) => {
              if (!attempt.isActive()) library.WebAuthnAbortService.cancelCeremony();
              return getOptions;
            },
          }
        : { optionsJSON, useBrowserAutofill: false },
    );
    // Before the checks below: an assertion that arrives too late still means the user chose.
    autofill?.onAssertion?.();
    const { userHandle } = response.response;
    // The wire contract requires it; a browser that leaves it out cannot name the account.
    if (!userHandle) throw new PasskeyBrowserError({ kind: 'refused' });
    return {
      ...response,
      response: { ...response.response, userHandle },
      clientExtensionResults: { ...response.clientExtensionResults },
    };
  });
}

export async function createPasskey(options: PasskeyRegistrationOptions, attempt: PasskeyAttempt): Promise<PasskeyRegistrationResponse> {
  return ceremony(attempt, async (library) => {
    const optionsJSON = options as Parameters<WebAuthnLibrary['startRegistration']>[0]['optionsJSON'];
    const response = await library.startRegistration({ optionsJSON, useAutoRegister: false });
    return { ...response, clientExtensionResults: { ...response.clientExtensionResults } };
  });
}
