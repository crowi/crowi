/** The wire side of a pending challenge, identical for the four routes that can issue one. */
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

import type { InteractiveAuthCompletion } from 'src/service/interactive-auth';
import {
  PASSKEY_BINDING_COOKIE,
  PASSKEY_BINDING_COOKIE_PATH,
  PREAUTH_BINDING_COOKIE,
  PREAUTH_BINDING_COOKIE_PATH,
  preauthBindingCookieOptions,
  readOrIssuePreauthBinding,
} from 'src/service/preauth-binding';

const BINDING_COOKIES = {
  'second-factor': { name: PREAUTH_BINDING_COOKIE, path: PREAUTH_BINDING_COOKIE_PATH },
  passkey: { name: PASSKEY_BINDING_COOKIE, path: PASSKEY_BINDING_COOKIE_PATH },
};
export type PreauthBindingKind = keyof typeof BINDING_COOKIES;

export const readPreauthBinding = (c: Context, kind: PreauthBindingKind = 'second-factor'): string =>
  readOrIssuePreauthBinding(getCookie(c, BINDING_COOKIES[kind].name)).value;

export const requestOriginOf = (c: Context) => ({ origin: c.req.header('origin'), host: c.req.header('host') });

/** Every time a challenge is issued, to slide the cookie's lifetime. */
export const setPreauthBindingCookie = (c: Context, nodeEnv: string, bindingValue: string, kind: PreauthBindingKind = 'second-factor') => {
  const { name, path } = BINDING_COOKIES[kind];
  setCookie(c, name, bindingValue, preauthBindingCookieOptions(nodeEnv, path));
};

/** Sets the binding cookie (every time, to slide its lifetime) and returns the 202 body. */
export function pendingChallengeBody(
  c: Context,
  nodeEnv: string,
  bindingValue: string,
  result: Extract<InteractiveAuthCompletion, { kind: 'two_factor_required' }>,
) {
  setPreauthBindingCookie(c, nodeEnv, bindingValue);
  return {
    status: 'two_factor_required' as const,
    expiresIn: result.expiresIn,
    methods: result.methods,
    challengeToken: result.challengeToken,
  };
}
