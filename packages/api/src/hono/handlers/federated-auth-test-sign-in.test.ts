import type { AuthDriver, OAuth2AuthDriver, OidcAuthDriver } from '@crowi/plugin-api';
import Debug from 'debug';
import mongoose, { type Types } from 'mongoose';
import { createHonoApp } from 'src/hono/app';
import { registerFederatedAuthRoutes } from 'src/hono/handlers/federated-auth';
import { AUTH_TEST_RESULT_TTL_MS, createAuthTestResultStore } from 'src/service/auth-test-sign-in-store';
import * as externalRoleSync from 'src/service/page-access/external-role-sync';
import { collectionOf, makeRole } from 'src/test/authorization-fixtures';
import { fakeAuthDriver, insertRoleMapping, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createFederatedAuthStateUtil, generateSignInStateValue, generateTestStateValue, testCookieNameFor } from 'src/util/federated-auth-state';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import request from 'supertest';

jest.mock('openid-client', () => ({
  discovery: jest.fn(),
  buildAuthorizationUrl: jest.fn(),
  authorizationCodeGrant: jest.fn(),
}));
const oidcMock = jest.requireMock('openid-client') as { buildAuthorizationUrl: jest.Mock; authorizationCodeGrant: jest.Mock };

const TEST_URLS = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };

const SECRETS = {
  token: 'secret-access-token-value',
  reason: 'secret-rejection-reason-value',
  name: 'Secret Display Name',
  email: 'secret-address@example.com',
  externalRole: 'secret-unmapped-role-id',
};

const UNTOUCHED_COLLECTIONS = ['users', 'useridentities', 'pendingauthregistrations', 'authorizationoperations', 'authorizationauditevents'] as const;

describe('test sign-in callback', () => {
  let savedUrls: { apiUrl: string; webUrl: string } | null;
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let otherAdmin: Awaited<ReturnType<typeof createTestUser>>;
  let plainToken: string;
  const originalFetch = globalThis.fetch;
  const logs: string[] = [];

  const authorize = jest.fn<ReturnType<NonNullable<OidcAuthDriver['authorize']>>, [Record<string, unknown>]>();
  const fetchProfile = jest.fn<ReturnType<OAuth2AuthDriver['fetchProfile']>, [unknown]>();

  beforeAll(async () => {
    savedUrls = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = TEST_URLS;
    admin = await createTestUser({ name: 'TSI Admin', username: 'tsiAdmin', email: 'tsi-admin@example.com', admin: true });
    otherAdmin = await createTestUser({ name: 'TSI Other', username: 'tsiOther', email: 'tsi-other@example.com', admin: true });
    plainToken = (await createTestUser({ name: 'TSI Plain', username: 'tsiPlain', email: 'tsi-plain@example.com' })).accessToken;
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = savedUrls;
  });

  const oidcDriver: AuthDriver = {
    kind: 'oidc',
    buttonLabel: 'OIDC',
    discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
    scopes: ['openid'],
    pkce: true,
    getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
    getConfiguration: async () => ({}) as never,
    authorize,
  };

  beforeEach(() => {
    logs.length = 0;
    const record = (...args: unknown[]) => {
      logs.push(JSON.stringify(args));
    };
    jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn: record, info: record, error: record, debug: record });
    fetchProfile.mockReset().mockResolvedValue({
      ok: true,
      profile: { providerUserId: 'tsi-provider-user', email: SECRETS.email, name: SECRETS.name, externalRoles: ['mapped-role', SECRETS.externalRole] },
    });
    authorize.mockReset().mockResolvedValue({ ok: true });
    oidcMock.authorizationCodeGrant.mockReset().mockResolvedValue({ claims: () => ({ sub: 'oidc-sub', email: SECRETS.email, email_verified: true }) });
    useAuthRegistry(crowi, {
      tsi: fakeAuthDriver({ syncsExternalRoles: true, getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }), fetchProfile }),
      tsioidc: oidcDriver,
    });
    globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: SECRETS.token }), { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  /** Starts a test through the real admin route, and returns the cookie and state it handed the browser. */
  async function start(provider = 'tsi', token = admin.accessToken) {
    const res = await request(app).post(`/api/admin/auth/providers/${provider}/test-sign-in`).set(authHeaders(token));
    expect(res.status).toBe(200);
    const state = new URL(res.body.authorizationUrl).searchParams.get('state') as string;
    const cookie = ([] as string[]).concat(res.headers['set-cookie']).find((c) => c.startsWith(`crowi.oauthTestState.${state}=`)) as string;
    return { state, cookie: cookie.split(';')[0] };
  }

  const callback = (state: string, cookie: string | null, provider = 'tsi') => {
    const req = request(app).get(`/api/auth/providers/${provider}/callback?code=abc&state=${state}`).redirects(0);
    return cookie ? req.set('Cookie', cookie) : req;
  };

  const resultOf = (location: string, token = admin.accessToken, provider = 'tsi') =>
    request(app)
      .get(`/api/admin/auth/providers/${provider}/test-sign-in/${new URL(location).searchParams.get('auth_test')}`)
      .set(authHeaders(token));

  const errorOf = (location: string) => new URL(location).searchParams.get('auth_test_error');

  /** An app whose every sign-in side effect is a spy, with a test cookie minted for `admin`. */
  function spiedApp() {
    const store = createAuthTestResultStore();
    const put = jest.spyOn(store, 'put');
    const resolve = jest.fn(async () => ({ kind: 'redirect_error' as const, code: 'registration_unavailable' as const }));
    const handoffStore = { issue: jest.fn(), find: jest.fn(), consumeVerified: jest.fn() };
    const linkingTerminal = { link: jest.fn() };
    const linkCompletionRuntimeFactory = jest.fn();
    const hono = registerFederatedAuthRoutes(createHonoApp(), crowi, {
      terminal: { resolve },
      handoffStore,
      linkingTerminal,
      linkCompletionRuntimeFactory,
      getAuthTestResultStore: async () => store,
    });
    const state = generateTestStateValue();
    const value = createFederatedAuthStateUtil(crowi).issueTest({
      flow: 'test',
      state,
      provider: 'tsi',
      userId: admin.user._id.toString(),
      authVersion: admin.user.authVersion ?? 0,
    });
    return { hono, store, put, resolve, handoffStore, linkingTerminal, linkCompletionRuntimeFactory, state, cookie: `${testCookieNameFor(state)}=${value}` };
  }

  const countRows = async () => Promise.all(UNTOUCHED_COLLECTIONS.map((name) => mongoose.connection.collection(name).countDocuments({})));

  it.each([
    ['an account that is already linked', 'tsi-linked-user'],
    ['an account nobody has registered', 'tsi-unknown-user'],
  ])('only reports for %s: nothing is written, resolved, synced or signed in', async (_label, providerUserId) => {
    await crowi.model('UserIdentity').deleteMany({ provider: 'tsi' });
    await crowi.model('UserIdentity').create({ userId: admin.user._id, provider: 'tsi', providerUserId: 'tsi-linked-user' });
    await insertRoleMapping(await makeRole(crowi), 'tsi', `mapped-role-${providerUserId}`);
    fetchProfile.mockResolvedValue({ ok: true, profile: { providerUserId, externalRoles: [`mapped-role-${providerUserId}`] } });
    const sync = jest.spyOn(externalRoleSync, 'syncExternalRoles');
    const spied = spiedApp();
    const before = await countRows();

    const res = await spied.hono.request(`/auth/providers/tsi/callback?code=abc&state=${spied.state}`, { headers: { cookie: spied.cookie } });

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') as string);
    expect(location.pathname).toBe('/admin/plugins/edit');
    expect(Object.fromEntries(location.searchParams)).toEqual({ name: 'test-plugin', provider: 'tsi', auth_test: expect.any(String) });
    expect(await spied.store.find(location.searchParams.get('auth_test') as string)).toMatchObject({
      userId: admin.user._id.toString(),
      provider: 'tsi',
      result: { exchange: { status: 'passed' }, profile: { status: 'accepted', providerUserId } },
    });
    expect(await countRows()).toEqual(before);
    for (const spy of [spied.resolve, spied.handoffStore.issue, spied.linkingTerminal.link, spied.linkCompletionRuntimeFactory, sync]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(await res.text()).toBe('');
    expect(res.headers.get('set-cookie')).not.toMatch(/accessToken|refreshToken/);
  });

  it('reports an error from the provider without exchanging anything', async () => {
    const { state, cookie } = await start();

    const res = await request(app).get(`/api/auth/providers/tsi/callback?error=access_denied&state=${state}`).set('Cookie', cookie).redirects(0);

    expect((await resultOf(res.headers.location)).body).toMatchObject({ exchange: { status: 'failed', reason: 'idp_error' }, profile: { status: 'not-run' } });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('leaves a sign-in in flight in the same browser completable', async () => {
    const test = await start();
    const signInState = generateSignInStateValue();
    const stateUtil = createFederatedAuthStateUtil(crowi);
    const signInCookie = `crowi.oauthState=${stateUtil.issue({ state: signInState, provider: 'tsi', continuePath: '/', handoffJkt: 'jkt' })}`;
    const linkCookie = 'crowi.oauthLinkState.crowilnk_other=value';

    const res = await callback(test.state, `${signInCookie}; ${linkCookie}; ${test.cookie}`);

    const cleared = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cleared.map((c) => c.split('=')[0])).toEqual([`crowi.oauthTestState.${test.state}`]);

    const spied = spiedApp();
    await spied.hono.request(`/auth/providers/tsi/callback?code=abc&state=${signInState}`, { headers: { cookie: signInCookie } });
    expect(spied.resolve).toHaveBeenCalledTimes(1);
  });

  it('cannot be completed without the cookie, and is readable only by the administrator who started it', async () => {
    const stranger = spiedApp();
    const refused = await stranger.hono.request(`/auth/providers/tsi/callback?code=abc&state=${stranger.state}`);
    expect(errorOf(refused.headers.get('location') as string)).toBe('invalid_state');
    const malformed = await stranger.hono.request('/auth/providers/tsi/callback?code=abc&state=crowitst_short', { headers: { cookie: stranger.cookie } });
    expect(errorOf(malformed.headers.get('location') as string)).toBe('invalid_state');
    expect(stranger.put).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const { state, cookie } = await start();
    const { location } = (await callback(state, cookie)).headers;

    const first = await resultOf(location);
    expect(first.status).toBe(200);
    expect((await resultOf(location)).body).toEqual(first.body);
    expect((await resultOf(location, otherAdmin.accessToken)).status).toBe(404);
    expect((await resultOf(location, plainToken)).status).toBe(403);
    expect((await resultOf(location, admin.accessToken, 'tsioidc')).status).toBe(404);

    const later = Date.now() + AUTH_TEST_RESULT_TTL_MS + 1;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    expect((await resultOf(location, createJwtUtil(crowi).generateTokens(admin.user).accessToken)).status).toBe(404);
    clock.mockRestore();
  });

  it('is not readable once the session generation of its owner has moved on', async () => {
    const owner = await createTestUser({ name: 'TSI Bumped', username: 'tsiBumped', email: 'tsi-bumped@example.com', admin: true });
    const { state, cookie } = await start('tsi', owner.accessToken);
    const { location } = (await callback(state, cookie)).headers;
    expect((await resultOf(location, owner.accessToken)).status).toBe(200);

    owner.user.authVersion = (owner.user.authVersion ?? 0) + 1;
    await owner.user.save();

    expect((await resultOf(location, createJwtUtil(crowi).generateTokens(owner.user).accessToken)).status).toBe(404);
  });

  it.each([
    ['is no longer an administrator', { admin: false }],
    ['was suspended', { status: 3 }],
    ['moved to a new session generation', { authVersion: 9 }],
  ])('records nothing when the administrator who started it %s', async (_label, change) => {
    const spied = spiedApp();
    const before = await collectionOf('users').findOne({ _id: admin.user._id as Types.ObjectId });
    await collectionOf('users').updateOne({ _id: admin.user._id as Types.ObjectId }, { $set: change });
    try {
      const res = await spied.hono.request(`/auth/providers/tsi/callback?code=abc&state=${spied.state}`, { headers: { cookie: spied.cookie } });

      expect(errorOf(res.headers.get('location') as string)).toBe('session_changed');
      expect(spied.put).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      await collectionOf('users').replaceOne({ _id: admin.user._id as Types.ObjectId }, before as Record<string, unknown>);
    }
  });

  it('asks inspectProfile once instead of fetchProfile, and records what it saw', async () => {
    const inspectProfile = jest.fn<ReturnType<NonNullable<OAuth2AuthDriver['inspectProfile']>>, [unknown]>().mockResolvedValue({
      result: { ok: false, reason: SECRETS.reason },
      group: { kind: 'member', externalRoles: ['r2'], gate: 'pending' },
      requiredExternalRoles: ['r1', 'r2'],
    });
    useAuthRegistry(crowi, {
      tsi: fakeAuthDriver({ getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }), fetchProfile, inspectProfile }),
    });
    const spied = spiedApp();

    const res = await spied.hono.request(`/auth/providers/tsi/callback?code=abc&state=${spied.state}`, { headers: { cookie: spied.cookie } });

    expect(inspectProfile).toHaveBeenCalledTimes(1);
    expect(fetchProfile).not.toHaveBeenCalled();
    const code = new URL(res.headers.get('location') as string).searchParams.get('auth_test') as string;
    expect((await spied.store.find(code))?.result).toMatchObject({
      profile: { status: 'rejected' },
      group: { status: 'member', gate: 'pending' },
      requiredRoles: {
        allowed: true,
        items: [
          { externalId: 'r1', held: false },
          { externalId: 'r2', held: true },
        ],
      },
    });
  });

  it('reports the decision of an OIDC driver', async () => {
    oidcMock.buildAuthorizationUrl.mockImplementation((_config: unknown, params: URLSearchParams) => new URL(`https://idp.example.com/authorize?${params}`));
    const run = async () => {
      const { state, cookie } = await start('tsioidc');
      const { location } = (await callback(state, cookie, 'tsioidc')).headers;
      return (await resultOf(location, admin.accessToken, 'tsioidc')).body;
    };

    expect(await run()).toEqual({
      provider: 'tsioidc',
      exchange: { status: 'passed' },
      profile: { status: 'accepted', providerUserId: 'oidc-sub', email: 'verified' },
      group: null,
      requiredRoles: null,
      mappings: null,
      roles: null,
    });

    authorize.mockResolvedValue({ ok: false, reason: SECRETS.reason });
    expect(await run()).toMatchObject({ exchange: { status: 'passed' }, profile: { status: 'rejected' }, group: null, requiredRoles: null });
  });

  it('keeps tokens, reasons, names, addresses and reported roles out of the record, the URL and the logs', async () => {
    const originalLog = Debug.log;
    const namespaces = Debug.disable();
    Debug.enable('crowi:*');
    Debug.log = (...args: unknown[]) => {
      logs.push(args.join(' '));
    };
    try {
      await insertRoleMapping(await makeRole(crowi), 'tsi', 'mapped-role');
      const seen: string[] = [];
      for (const rejected of [false, true]) {
        if (rejected) fetchProfile.mockResolvedValue({ ok: false, reason: SECRETS.reason });
        const spied = spiedApp();
        const res = await spied.hono.request(`/auth/providers/tsi/callback?code=abc&state=${spied.state}`, { headers: { cookie: spied.cookie } });
        const location = res.headers.get('location') as string;
        const record = await spied.store.find(new URL(location).searchParams.get('auth_test') as string);
        expect(record?.result.profile.status).toBe(rejected ? 'rejected' : 'accepted');
        seen.push(location, JSON.stringify(record));
      }
      const everything = [...seen, ...logs].join('\n');
      for (const secret of Object.values(SECRETS)) expect(everything).not.toContain(secret);
    } finally {
      Debug.log = originalLog;
      Debug.disable();
      Debug.enable(namespaces);
    }
  });
});
