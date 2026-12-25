/**
 * Which wording a failed passkey operation gets. Chosen from the code and status
 * only: the server's message and the authenticator's are never shown.
 */

import * as m from '@paraglide/messages.js';
import { errorMessage } from './error-message';
import { DEFAULT_RETRY_AFTER_SECONDS, type PasskeyFailure } from './passkey-browser';

export interface PasskeyNotice {
  /** `status` is not an error: the user stopped, or the time ran out without a clear cause. */
  tone: 'status' | 'error';
  text: string;
}

const status = (text: string): PasskeyNotice => ({ tone: 'status', text });
const error = (text: string): PasskeyNotice => ({ tone: 'error', text });

function common(failure: PasskeyFailure): PasskeyNotice | null {
  switch (failure.kind) {
    case 'cancelled':
      return status(failure.code === 'NotAllowedError' ? m['passkey.s37']() : m['passkey.s22']());
    case 'expired':
      return error(m['passkey.s23']());
    case 'rate_limited':
      return error(m['passkey.s27']({ seconds: String(failure.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) }));
    case 'unavailable':
      if (failure.code === 'PASSKEY_UNAVAILABLE') return error(m['passkey.s49']());
      if (failure.code === 'TWO_FACTOR_ENCRYPTION_UNAVAILABLE') {
        return error(`${m['me.two_factor.encryption_blocked_person']()} ${m['me.two_factor.encryption_blocked_operator']()}`);
      }
      return error(m['passkey.s10']());
    case 'network':
      return error(m['passkey.s28']());
    default:
      return null;
  }
}

/** An anonymous visitor learns one thing about a refusal, whatever caused it. */
export function signInNotice(failure: PasskeyFailure): PasskeyNotice {
  return common(failure) ?? error(m['passkey.s25']());
}

export function settingsNotice(failure: PasskeyFailure): PasskeyNotice {
  const shared = common(failure);
  if (shared) return shared;
  if (failure.kind === 'duplicate') return error(m['passkey.s24']());
  switch (failure.code) {
    case 'PASSKEY_LIMIT_REACHED':
      return error(m['passkey.s05']());
    case 'PASSKEY_NOT_ELIGIBLE':
      return error(m['passkey.s26']());
    case 'PASSKEY_REGISTRATION_ACTIVE':
      return error(m['passkey.s30']());
    case 'PASSKEY_NOT_FOUND':
      return error(m['passkey.s31']());
    case 'CURRENT_PASSWORD_INVALID':
    case 'TWO_FACTOR_CODE_INVALID':
    case 'TWO_FACTOR_CONFIRMATION_REQUIRED':
    case 'AUTHENTICATION_REQUIRED':
    case 'FORBIDDEN':
    case 'USER_REGISTERED':
    case 'USER_SUSPENDED':
    case 'USER_INVITED':
    case 'USER_NOT_ACTIVE':
      return error(errorMessage(failure.code));
    default:
      return error(m['passkey.s26']());
  }
}
