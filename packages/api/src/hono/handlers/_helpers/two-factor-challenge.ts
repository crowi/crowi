/** The wire side of a pending challenge, identical for the four routes that can issue one. */
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

import type { InteractiveAuthCompletion } from 'src/service/interactive-auth';
import { PREAUTH_BINDING_COOKIE, preauthBindingCookieOptions, readOrIssuePreauthBinding } from 'src/service/preauth-binding';

export const readPreauthBinding = (c: Context): string => readOrIssuePreauthBinding(getCookie(c, PREAUTH_BINDING_COOKIE)).value;

export const requestOriginOf = (c: Context) => ({ origin: c.req.header('origin'), host: c.req.header('host') });

/** Sets the binding cookie (every time, to slide its lifetime) and returns the 202 body. */
export function pendingChallengeBody(
  c: Context,
  nodeEnv: string,
  bindingValue: string,
  result: Extract<InteractiveAuthCompletion, { kind: 'two_factor_required' }>,
) {
  setCookie(c, PREAUTH_BINDING_COOKIE, bindingValue, preauthBindingCookieOptions(nodeEnv));
  return {
    status: 'two_factor_required' as const,
    expiresIn: result.expiresIn,
    methods: result.methods,
    challengeToken: result.challengeToken,
  };
}
