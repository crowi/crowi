import { createHonoApp } from 'src/hono/app';
import { registerAdminAuthRoutes } from 'src/hono/handlers/admin/auth';
import { registerAdminAuthTestSignInRoutes } from 'src/hono/handlers/admin/auth-test-sign-in';
import { fakeAuthDriver, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { buildStartCanonicalMessage, createFederatedAuthStateUtil } from 'src/util/federated-auth-state';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import request from 'supertest';
import crypto from 'node:crypto';

const TEST_URLS = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };
const CODE = 'a'.repeat(43);

describe('Routes /api/admin/auth/providers/{name}/test-sign-in (Hono)', () => {
  let savedUrls: { apiUrl: string; webUrl: string } | null;
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let userToken: string;

  beforeAll(async () => {
    savedUrls = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = TEST_URLS;
    admin = await createTestUser({ name: 'Test Start Admin', username: 'testStartAdmin', email: 'test-start-admin@example.com', admin: true });
    userToken = (await createTestUser({ name: 'Test Start User', username: 'testStartUser', email: 'test-start-user@example.com' })).accessToken;
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = savedUrls;
  });

  beforeEach(() => {
    useAuthRegistry(crowi, {
      ready: fakeAuthDriver({ scopes: ['identify', 'guilds'], getClientConfig: () => ({ clientId: 'ready-client', clientSecret: 'secret' }) }),
      unready: fakeAuthDriver(),
      password: { kind: 'credential', fields: [], verify: async () => ({ ok: false, reason: 'n/a' }) },
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const start = (name: string) => request(app).post(`/api/admin/auth/providers/${name}/test-sign-in`).set(authHeaders(admin.accessToken));

  /** The authorization URL a real sign-in is sent to. */
  async function signInAuthorizationUrl(): Promise<URL> {
    const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = Buffer.from(JSON.stringify(await crypto.webcrypto.subtle.exportKey('jwk', publicKey))).toString('base64url');
    const message = buildStartCanonicalMessage(TEST_URLS.apiUrl, 'ready', '/', jwk);
    const signature = await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message));
    const proof = Buffer.from(signature).toString('base64url');
    const res = await request(app).get(`/api/auth/providers/ready/start?continue=%2F&handoff_jwk=${jwk}&handoff_proof=${proof}`).redirects(0);
    return new URL(res.headers.location);
  }

  it('issues no web session tokens', async () => {
    const res = await start('ready');

    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['authorizationUrl']);
  });

  it('answers the authorization URL a real sign-in uses, and sets a cookie bound to the administrator', async () => {
    const res = await start('ready');

    expect(res.status).toBe(200);
    const url = new URL(res.body.authorizationUrl);
    const real = await signInAuthorizationUrl();
    for (const param of ['client_id', 'redirect_uri', 'scope', 'response_type']) {
      expect([param, url.searchParams.get(param)]).toEqual([param, real.searchParams.get(param)]);
    }
    expect(url.origin + url.pathname).toBe(real.origin + real.pathname);

    const state = url.searchParams.get('state') as string;
    const cookies = ([] as string[]).concat(res.headers['set-cookie']);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toContain('Path=/api/auth/providers');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('Max-Age=300');
    const [name, value] = cookies[0].split(';')[0].split('=');
    expect(name).toBe(`crowi.oauthTestState.${state}`);
    expect(createFederatedAuthStateUtil(crowi).verifyTest(value, { state, provider: 'ready' })).toMatchObject({
      userId: admin.user._id.toString(),
      authVersion: admin.user.authVersion ?? 0,
    });
  });

  it('answers 404 for a provider nobody can sign in with', async () => {
    for (const name of ['unready', 'password', 'missing']) {
      expect(await start(name)).toMatchObject({ status: 404, body: { error: { code: 'NOT_FOUND' } } });
    }
  });

  it('refuses everyone but a web-session administrator', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: admin.user._id, name: 'test-sign-in-pat', scopes: ['read', 'write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: admin.user as never,
      scopes: ['read', 'write'],
      clientId: 'crowi-cli',
    });

    for (const [method, path] of [
      ['post', '/api/admin/auth/providers/ready/test-sign-in'],
      ['get', `/api/admin/auth/providers/ready/test-sign-in/${CODE}`],
    ] as const) {
      expect((await request(app)[method](path)).status).toBe(401);
      for (const headers of [authHeaders(userToken), { Authorization: `Bearer ${pat}` }, { Authorization: `Bearer ${oauth}` }]) {
        expect((await request(app)[method](path).set(headers)).status).toBe(403);
      }
    }
    await PersonalAccessToken.deleteMany({ userId: admin.user._id });
  });

  it('answers 404 for an unknown code and 400 for a malformed one', async () => {
    const read = (code: string) => request(app).get(`/api/admin/auth/providers/ready/test-sign-in/${code}`).set(authHeaders(admin.accessToken));

    expect((await read(CODE)).status).toBe(404);
    expect((await read('short')).status).toBe(400);
  });

  it('registers even when the result store cannot be built, and answers 500 on its own routes only', async () => {
    jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() });
    const hono = createHonoApp();
    registerAdminAuthRoutes(hono, crowi);
    registerAdminAuthTestSignInRoutes(hono, crowi, {
      getAuthTestResultStore: async () => {
        throw new Error('no Redis');
      },
    });
    const headers = authHeaders(admin.accessToken);

    const started = await hono.request('/admin/auth/providers/ready/test-sign-in', { method: 'POST', headers });
    expect(started.status).toBe(500);
    expect(started.headers.get('set-cookie')).toBeNull();
    expect((await hono.request(`/admin/auth/providers/ready/test-sign-in/${CODE}`, { headers })).status).toBe(500);
  });
});
