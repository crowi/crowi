/**
 * Drives the authorization-context flow the web consent screen runs
 * (`/oauth/authorize/context`, then approve or deny), for suites that only need
 * its outcome. `params` is the authorization request as the screen would read it
 * from its URL.
 */
import { EXTERNAL_SCOPE_CHOICES } from '@crowi/api-contract';
import request, { type Response } from 'supertest';

import { bearerAuthHeaders } from './test-helpers';

type App = Parameters<typeof request>[0];
type Params = Record<string, unknown>;

export const BINDING_COOKIE = 'crowi.oauthAuthorizeBinding';

/** `name=value` of the binding cookie a response set, or undefined. */
export const bindingCookieOf = (res: Response): string | undefined =>
  ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((header) => header.startsWith(`${BINDING_COOKIE}=`))
    ?.split(';')[0];

/** A POST from the web session, carrying `cookie` when given. */
export const postAsBrowser = (app: App, webToken: string, path: string, body: Params, cookie?: string) => {
  const req = request(app).post(path).set(bearerAuthHeaders(webToken));
  if (cookie !== undefined) req.set('Cookie', cookie);
  return req.send(body);
};

export const createAuthorizeContext = async (app: App, webToken: string, params: Params, options: { cookie?: string } = {}) => {
  const res = await postAsBrowser(app, webToken, '/api/oauth/authorize/context', params, options.cookie);
  return { res, cookie: bindingCookieOf(res) ?? options.cookie };
};

/** The creation response when it fails, otherwise the approval's. */
export const authorizeThroughContext = async (app: App, webToken: string, params: Params, options: { scope?: string } = {}): Promise<Response> => {
  const { res, cookie } = await createAuthorizeContext(app, webToken, params);
  if (res.status !== 200) return res;
  // Without a choice of its own, an external approval grants everything the context holds.
  const choice = res.body.scopeChoice?.options.includes('read_write') ? 'read_write' : 'read';
  const scope = options.scope ?? (res.body.scopeChoice ? EXTERNAL_SCOPE_CHOICES[choice].join(' ') : undefined);
  return postAsBrowser(app, webToken, '/api/oauth/authorize', { context: res.body.context, ...(scope ? { scope } : {}) }, cookie);
};

/** The creation response when it fails, otherwise the denial's. */
export const denyThroughContext = async (app: App, webToken: string, params: Params): Promise<Response> => {
  const { res, cookie } = await createAuthorizeContext(app, webToken, {
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    scope: 'pages:read',
    ...params,
  });
  if (res.status !== 200) return res;
  return postAsBrowser(app, webToken, '/api/oauth/authorize/deny', { context: res.body.context }, cookie);
};
