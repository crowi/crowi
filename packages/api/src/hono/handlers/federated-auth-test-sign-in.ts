/**
 * The callback branch of an administrator's test sign-in (RFC-0028 §6.1): the real provider exchange, whose
 * outcome is only reported. It resolves no user, writes nothing to the database, syncs no Role and issues no
 * session.
 */

import type { Context } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import { buildAuthTestSignInResult } from 'src/service/auth-test-sign-in';
import { buildAuthTestResultUrl, buildProviderCallbackUrl, testCookieNameFor } from 'src/util/federated-auth-state';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../app';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { exchangeProviderProfile, type FederatedAuthRouteDeps, PROVIDER_NOT_FOUND_BODY } from './federated-auth';

export async function completeTestSignInCallback(
  c: Context<CrowiHonoBindings>,
  deps: FederatedAuthRouteDeps,
  input: { name: string; returnedState: string; code: string | undefined; error: string | undefined },
): Promise<Response> {
  const { crowi, stateUtil, getConfiguredDriver, getAuthTestResultStore } = deps;
  const { name, returnedState, code, error } = input;

  const urls = crowi.getFederatedAuthPublicUrls();
  const driver = urls ? getConfiguredDriver(name) : null;
  if (!urls || !driver) {
    return c.json(PROVIDER_NOT_FOUND_BODY, 404);
  }
  const plugin =
    crowi
      .getPlugins()
      .auth.list()
      .find((entry) => entry.driverName === name)?.plugin ?? '';
  const failWith = (reason: 'invalid_state' | 'session_changed') =>
    c.redirect(buildAuthTestResultUrl(urls.webUrl, { plugin, provider: name, error: reason }), 302);

  // Only the cookie named after this state is touched: a sign-in or a link in flight in the same browser must
  // stay completable.
  const cookieName = testCookieNameFor(returnedState);
  if (!cookieName) return failWith('invalid_state');
  const cookieValue = getCookie(c, cookieName);
  if (cookieValue !== undefined) deleteCookie(c, cookieName, { path: stateUtil.linkCookieOptions.path });
  const testState = stateUtil.verifyTest(cookieValue, { state: returnedState, provider: name });
  if (!testState) return failWith('invalid_state');

  try {
    const User = crowi.model('User');
    const admin = await User.findById(testState.userId).select('status admin authVersion');
    if (!admin || admin.status !== User.STATUS_ACTIVE || !admin.admin || (admin.authVersion ?? 0) !== testState.authVersion) {
      return failWith('session_changed');
    }
    const store = await getAuthTestResultStore();
    const exchange =
      error || !code
        ? { kind: 'idp-error' as const }
        : await exchangeProviderProfile({
            driver,
            provider: name,
            callbackUrl: buildProviderCallbackUrl(urls.apiUrl, name),
            requestUrl: c.req.url,
            code,
            state: testState,
          });
    const result = await buildAuthTestSignInResult(crowi, { provider: name, driver, adminUserId: testState.userId, exchange });
    const resultCode = await store.put({ userId: testState.userId, authVersion: testState.authVersion, provider: name, result });
    return c.redirect(buildAuthTestResultUrl(urls.webUrl, { plugin, provider: name, code: resultCode }), 302);
  } catch (err) {
    createLogger('crowi:hono:handlers:federated-auth-test-sign-in').warn('test sign-in callback failed', {
      provider: name,
      errorName: err instanceof Error ? err.name : typeof err,
    });
    return c.json(INTERNAL_ERROR_BODY, 500);
  }
}
