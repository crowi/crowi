/**
 * `admin.auth-providers` test sign-in: starting one, and reading its result (RFC-0028 §6.1).
 *
 * Auth: no guard is installed here. Every path is under `/admin/auth/`, which `registerAdminAuthRoutes`
 * guards with `createJwtAdminRequired(crowi)`, so that must be registered first.
 */
import { adminAuthTestSignInRoutes } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { setCookie } from 'hono/cookie';

import type Crowi from 'src/crowi';
import type { AuthTestResultStore } from 'src/service/auth-test-sign-in-store';
import {
  createFederatedAuthStateUtil,
  type FederatedAuthStateUtil,
  FederatedLinkStateCookieTooLargeError,
  generateTestStateValue,
  testCookieNameFor,
} from 'src/util/federated-auth-state';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../../app';
import { INTERNAL_ERROR_BODY, invalidRequestBody } from '../_helpers/errors';
import { getEnabledFederatedDriver, PROVIDER_NOT_FOUND_BODY, prepareIdpAuthorization } from '../federated-auth';

/** One body for every reason a result cannot be read, so a code says nothing to anyone but its owner. */
const resultNotFoundBody = {
  error: { code: 'NOT_FOUND' as const, message: 'This test sign-in result is invalid or expired' },
};

const logFailure = (operation: string, err: unknown): void => {
  createLogger('crowi:hono:handlers:admin:auth-test-sign-in').warn('admin test sign-in request failed', {
    operation,
    errorName: err instanceof Error ? err.name : typeof err,
  });
};

export interface RegisterAdminAuthTestSignInRoutesOptions {
  /** The getter also given to `registerFederatedAuthRoutes`, whose callback writes the results read here. */
  getAuthTestResultStore: () => Promise<AuthTestResultStore>;
  /** Test seam — defaults to `createFederatedAuthStateUtil(crowi)`. */
  stateUtil?: FederatedAuthStateUtil;
}

export const registerAdminAuthTestSignInRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(
  app: E,
  crowi: Crowi,
  options: RegisterAdminAuthTestSignInRoutesOptions,
) => {
  const { getAuthTestResultStore } = options;
  const stateUtil = options.stateUtil ?? createFederatedAuthStateUtil(crowi);

  return app
    .openapi(adminAuthTestSignInRoutes.startAuthTestSignInRoute, async (c) => {
      const { name } = c.req.valid('param');
      const user = c.get('user');
      try {
        const urls = crowi.getFederatedAuthPublicUrls();
        const driver = urls ? getEnabledFederatedDriver(crowi, name) : null;
        if (!urls || !driver) return c.json(PROVIDER_NOT_FOUND_BODY, 404);

        // A configuration that cannot hold the result must fail before the administrator is sent to the provider.
        await getAuthTestResultStore();

        const state = generateTestStateValue();
        const prepared = await prepareIdpAuthorization({ driver, provider: name, apiUrl: urls.apiUrl, state });
        const cookieName = testCookieNameFor(state);
        if (!prepared || !cookieName) return c.json(PROVIDER_NOT_FOUND_BODY, 404);
        const { authorizationUrl, oidcNonce, codeVerifier } = prepared;

        const cookieValue = stateUtil.issueTest({
          flow: 'test',
          state,
          provider: name,
          userId: user._id.toString(),
          authVersion: user.authVersion ?? 0,
          codeVerifier,
          oidcNonce,
        });
        setCookie(c, cookieName, cookieValue, stateUtil.linkCookieOptions);
        return c.json({ authorizationUrl }, 200);
      } catch (err) {
        if (err instanceof FederatedLinkStateCookieTooLargeError) {
          return c.json(invalidRequestBody('test sign-in state is too large to set as a cookie'), 400);
        }
        logFailure('start', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminAuthTestSignInRoutes.getAuthTestSignInResultRoute, async (c) => {
      const { name, code } = c.req.valid('param');
      const user = c.get('user');
      try {
        const record = await (await getAuthTestResultStore()).find(code);
        if (!record || record.userId !== user._id.toString() || record.provider !== name || record.authVersion !== (user.authVersion ?? 0)) {
          return c.json(resultNotFoundBody, 404);
        }
        return c.json(record.result, 200);
      } catch (err) {
        logFailure('read-result', err);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
