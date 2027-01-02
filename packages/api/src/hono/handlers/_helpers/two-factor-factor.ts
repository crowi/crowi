/**
 * The confirmation a signed-in account with two-factor on gives before a change
 * to how it can be signed in to: current password plus a second factor. Shared
 * by `/me/two-factor*` and provider linking.
 */
import type { TwoFactorFactorRequest, TwoFactorSelfServiceError } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';
import type { SecondFactorProof } from 'src/service/mfa-enrollment';
import { verifySelfServiceFactor } from 'src/service/two-factor-self-service';
import { createRateLimiter, type RateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';

const debug = Debug('crowi:hono:handlers:twoFactorFactor');

const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 5 * 60 * 1000;

export const TOO_MANY_ATTEMPTS_MESSAGE = 'Too many verification attempts. Try again later.';

export const selfServiceFailure = <C extends TwoFactorSelfServiceError['error']['code']>(code: C, message: string) => ({ error: { code, message } });

export const PASSWORD_REQUIRED_BODY = selfServiceFailure('TWO_FACTOR_PASSWORD_REQUIRED', 'This account has no password');
export const CURRENT_PASSWORD_INVALID_BODY = selfServiceFailure('CURRENT_PASSWORD_INVALID', 'The current password is incorrect');
export const CODE_INVALID_BODY = selfServiceFailure('TWO_FACTOR_CODE_INVALID', 'The verification code is incorrect');
export const NOT_ENABLED_BODY = selfServiceFailure('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not enabled');
export const ENCRYPTION_UNAVAILABLE_BODY = selfServiceFailure('TWO_FACTOR_ENCRYPTION_UNAVAILABLE', 'Two-factor secret encryption is not available');

const limiters = new WeakMap<Crowi, RateLimiter>();

/**
 * One limiter per process for every route that checks a code: without Redis each
 * instance counts on its own, so a second instance would double the guesses.
 */
export function selfServiceLimiter(crowi: Crowi): RateLimiter {
  let limiter = limiters.get(crowi);
  if (!limiter) {
    limiter = createRateLimiter({
      name: 'two-factor-self-service',
      limit: RATE_LIMIT,
      windowMs: RATE_WINDOW_MS,
      redisClient: crowi.redis ?? null,
      keyspace: resolveRedisKeyspaceIfEnabled(crowi),
      onRedisError: 'local',
    });
    limiters.set(crowi, limiter);
  }
  return limiter;
}

export const CONFIRMATION_REQUIRED_BODY = selfServiceFailure('TWO_FACTOR_CONFIRMATION_REQUIRED', 'Confirm with a two-factor code');

type FactorRefusalBody =
  | typeof PASSWORD_REQUIRED_BODY
  | typeof CURRENT_PASSWORD_INVALID_BODY
  | typeof NOT_ENABLED_BODY
  | typeof CONFIRMATION_REQUIRED_BODY
  | typeof ENCRYPTION_UNAVAILABLE_BODY
  | typeof CODE_INVALID_BODY;
type FactorRefusal = { ok: false; status: 400 | 409 | 503; body: FactorRefusalBody };

/**
 * Password, enrollment, then the second factor. Passing returns the proof for the change to spend. In `registration`
 * mode an account without two-factor passes on its password alone, so there is no proof to spend.
 */
export function checkSelfServiceFactor(
  crowi: Crowi,
  user: UserDocument,
  input: TwoFactorFactorRequest,
  now: Date,
): Promise<{ ok: true; proof: SecondFactorProof } | FactorRefusal>;
export function checkSelfServiceFactor(
  crowi: Crowi,
  user: UserDocument,
  input: Partial<TwoFactorFactorRequest> & { password: string },
  now: Date,
  mode: 'registration',
): Promise<{ ok: true; proof?: SecondFactorProof } | FactorRefusal>;
export async function checkSelfServiceFactor(
  crowi: Crowi,
  user: UserDocument,
  { password, method, code }: Partial<TwoFactorFactorRequest> & { password: string },
  now: Date,
  mode?: 'registration',
): Promise<{ ok: true; proof?: SecondFactorProof } | FactorRefusal> {
  const refuse = (status: 400 | 409 | 503, body: FactorRefusalBody) => ({ ok: false as const, status, body });
  if (!user.isPasswordSet()) return refuse(409, PASSWORD_REQUIRED_BODY);
  if (!user.isPasswordValid(password)) return refuse(400, CURRENT_PASSWORD_INVALID_BODY);
  if (!isTotpEnabled(user)) return mode === 'registration' ? { ok: true } : refuse(409, NOT_ENABLED_BODY);
  if (method === undefined || code === undefined) return refuse(409, CONFIRMATION_REQUIRED_BODY);

  const verified = await verifySelfServiceFactor({ user, method, code, now });
  if (verified.ok) return { ok: true, proof: verified.proof };
  debug('factor refused: user=%s reason=%s', user._id, verified.reason);
  if (verified.reason === 'secret-unusable') return refuse(503, ENCRYPTION_UNAVAILABLE_BODY);
  return refuse(400, CODE_INVALID_BODY);
}
