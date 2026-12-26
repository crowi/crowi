import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

import type Crowi from 'src/crowi';
import { PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions } from 'src/service/preauth-binding';

import type { CrowiHonoBindings } from '../../app';

export const COOKIE_BLOCKED_BODY = {
  error: { code: 'TWO_FACTOR_COOKIE_BLOCKED' as const, message: 'The sign-in cookie did not come back from this browser' },
};

export const issueCheckCookie = (crowi: Crowi, c: Context<CrowiHonoBindings>) =>
  setCookie(c, PREAUTH_CHECK_COOKIE, PREAUTH_CHECK_VALUE, preauthCheckCookieOptions(crowi.node_env));

/**
 * Whether this browser returned the check cookie. When it did not, the cookie is sent again, so that someone who has
 * only just cleared cookies passes on a second try.
 */
export const confirmCheckCookie = (crowi: Crowi, c: Context<CrowiHonoBindings>): boolean => {
  if (getCookie(c, PREAUTH_CHECK_COOKIE) === PREAUTH_CHECK_VALUE) return true;
  issueCheckCookie(crowi, c);
  return false;
};
