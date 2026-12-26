import type { ExternalMemberDirectory } from '@crowi/plugin-api';
import { createOidcDriver } from '@crowi/plugin-api';
import { fakeAuthDriver, fakeMemberDirectory, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import { clearPasswordSignInSettings, setPasswordSignInScope } from 'src/test/password-sign-in';
import request from 'supertest';

const listRoles = jest.fn<ReturnType<ExternalMemberDirectory['listRoles']>, []>();

const NOBODY = { enabled: true, linkedUsers: 0, usersWithoutOtherSignIn: 0, usersNeedingSetup: 0 };

describe('Routes /api/admin/auth/providers (Hono)', () => {
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let userToken: string;

  beforeAll(async () => {
    admin = await createTestUser({ name: 'Providers Admin', username: 'providersAdmin', email: 'providers-admin@example.com', admin: true });
    userToken = (await createTestUser({ name: 'Providers User', username: 'providersUser', email: 'providers-user@example.com', admin: false })).accessToken;
  });

  beforeEach(() => {
    listRoles.mockReset().mockResolvedValue({ kind: 'ok', roles: [{ id: '1', name: 'Members' }] });
    jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() });
    useAuthRegistry(crowi, {
      zeta: fakeAuthDriver({
        buttonLabel: 'Zeta',
        syncsExternalRoles: true,
        memberDirectory: fakeMemberDirectory({ listRoles }),
        getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
      }),
      unready: fakeAuthDriver({ syncsExternalRoles: true, memberDirectory: fakeMemberDirectory({ isConfigured: () => false }) }),
      alpha: createOidcDriver({ buttonLabel: 'Alpha', discoveryUrl: 'https://idp.example.com/.well-known/openid-configuration', getClientConfig: () => null }),
      password: { kind: 'credential', fields: [], verify: async () => ({ ok: false, reason: 'n/a' }) },
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const get = (path: string) => request(app).get(`/api/admin/auth/providers${path}`).set(authHeaders(admin.accessToken));
  const startRun = (name: string, body: object = {}) =>
    request(app).post(`/api/admin/auth/providers/${name}/sync-runs`).set(authHeaders(admin.accessToken)).send(body);

  it('lists the redirect providers by name without reaching out to any of them', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const res = await get('');

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      {
        name: 'alpha',
        plugin: 'test-plugin',
        kind: 'oidc',
        buttonLabel: 'Alpha',
        configured: false,
        syncsExternalRoles: false,
        directory: 'absent',
        ...NOBODY,
      },
      {
        name: 'unready',
        plugin: 'test-plugin',
        kind: 'oauth2',
        buttonLabel: 'Fake',
        configured: false,
        syncsExternalRoles: true,
        directory: 'unconfigured',
        ...NOBODY,
      },
      {
        name: 'zeta',
        plugin: 'test-plugin',
        kind: 'oauth2',
        buttonLabel: 'Zeta',
        configured: true,
        syncsExternalRoles: true,
        directory: 'configured',
        ...NOBODY,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(listRoles).not.toHaveBeenCalled();
  });

  it('refuses everyone but a web-session administrator', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: admin.user._id, name: 'providers-admin-pat', scopes: ['read', 'write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: admin.user as never,
      scopes: ['read', 'write'],
      clientId: 'crowi-cli',
    });
    const routes = [
      ['get', '/api/admin/auth/providers'],
      ['get', '/api/admin/auth/providers/zeta/external-roles'],
      ['post', '/api/admin/auth/providers/zeta/sync-runs'],
    ] as const;

    for (const [method, path] of routes) {
      expect([path, (await request(app)[method](path)).status]).toEqual([path, 401]);
      for (const [label, headers] of [
        ['non-admin', authHeaders(userToken)],
        ['admin PAT', { Authorization: `Bearer ${pat}` }],
        ['admin OAuth', { Authorization: `Bearer ${oauth}` }],
      ] as const) {
        const res = await request(app)[method](path).set(headers);
        expect([path, label, res.status, res.body.error?.code]).toEqual([path, label, 403, 'ADMIN_REQUIRED']);
      }
    }
    expect(listRoles).not.toHaveBeenCalled();
    await PersonalAccessToken.deleteMany({ userId: admin.user._id });
  });

  it('answers the role list, or why there is none', async () => {
    expect(await get('/zeta/external-roles')).toMatchObject({ status: 200, body: { status: 'ok', roles: [{ id: '1', name: 'Members' }] } });
    expect((await get('/alpha/external-roles')).body).toEqual({ status: 'unavailable', reason: 'not-role-syncing' });
    expect((await get('/unready/external-roles')).body).toEqual({ status: 'unavailable', reason: 'not-configured' });

    listRoles.mockResolvedValue({ kind: 'failed', reason: 'auth-failed' });
    expect(await get('/zeta/external-roles')).toMatchObject({ status: 200, body: { status: 'failed', reason: 'auth-failed' } });

    for (const name of ['missing', 'password']) {
      expect(await get(`/${name}/external-roles`)).toMatchObject({ status: 404, body: { error: { code: 'NOT_FOUND' } } });
    }
  });

  it('runs a sync and answers its result', async () => {
    const res = await startRun('zeta');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ counts: { reconciled: 0, failed: 0, notReached: 0 }, departed: [], next: null, stoppedBy: null });
  });

  it('refuses a run it cannot make', async () => {
    expect(await startRun('missing')).toMatchObject({ status: 404, body: { error: { code: 'NOT_FOUND' } } });
    expect(await startRun('zeta', { after: 'not-an-id' })).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    expect(await startRun('alpha')).toMatchObject({
      status: 409,
      body: { error: { code: 'EXTERNAL_DIRECTORY_UNAVAILABLE', details: { reason: 'not-role-syncing' } } },
    });

    for (const reason of ['resource-missing', 'auth-failed'] as const) {
      listRoles.mockResolvedValue({ kind: 'failed', reason });
      expect(await startRun('zeta')).toMatchObject({ status: 409, body: { error: { code: 'EXTERNAL_DIRECTORY_UNAVAILABLE', details: { reason } } } });
    }
  });
});

describe('sign-in provider counts and switching off yourself', () => {
  const URLS = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };
  const configured = () => fakeAuthDriver({ getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }) });
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let savedUrls: typeof URLS | null;

  const User = () => crowi.model('User');
  const UserIdentity = () => crowi.model('UserIdentity');
  const save = (value: string[]) => crowi.getConfigService().saveConfigValue('crowi', 'auth:disabledProviders', value);
  const list = () => request(app).get('/api/admin/auth/providers').set(authHeaders(admin.accessToken));
  const patch = (name: string, enabled: boolean) =>
    request(app).patch(`/api/admin/auth/providers/${name}`).set(authHeaders(admin.accessToken)).send({ enabled });

  async function member(username: string, providers: string[], { password = false, status }: { password?: boolean; status?: number } = {}) {
    const user = new (User())({ name: username, username, email: `${username}@example.com`, status: status ?? User().STATUS_ACTIVE });
    if (password) user.setPassword('Password!1');
    await user.save();
    for (const provider of providers) await UserIdentity().create({ userId: user._id, provider, providerUserId: `${username}-${provider}` });
  }

  beforeAll(async () => {
    savedUrls = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = URLS;
    admin = await createTestUser({ name: 'Switch Admin', username: 'switchAdmin', email: 'switch-admin@example.com', admin: true });
    await UserIdentity().deleteMany({});
    await member('count-only-a', ['a']);
    await member('count-with-password', ['a'], { password: true });
    await member('count-both', ['a', 'b']);
    await member('count-a-and-off', ['a', 'off']);
    await member('count-suspended', ['a'], { status: User().STATUS_SUSPENDED });
    await member('count-invited', ['a'], { status: User().STATUS_INVITED });
    await member('count-deleted', ['a'], { status: User().STATUS_DELETED });
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = savedUrls;
    await save([]);
    await UserIdentity().deleteMany({});
  });

  beforeEach(async () => {
    useAuthRegistry(crowi, { a: configured(), b: configured(), off: configured() });
    await save(['off']);
    await UserIdentity().deleteMany({ userId: admin.user._id });
    await User().updateOne({ _id: admin.user._id }, { $unset: { password: '' } });
  });

  afterEach(() => jest.restoreAllMocks());

  it('AC-6: counts only active users, and who would have no other way in', async () => {
    const res = await list();
    expect(res.body.items.map((i: Record<string, unknown>) => [i.name, i.enabled, i.linkedUsers, i.usersWithoutOtherSignIn])).toEqual([
      ['a', true, 4, 2],
      ['b', true, 1, 0],
      ['off', false, 1, 0],
    ]);
    expect(typeof res.body.canSendPasswordReset).toBe('boolean');
  });

  it('AC-6: asks the database once however many providers there are', async () => {
    const aggregate = jest.spyOn(UserIdentity(), 'aggregate');
    await list();
    expect(aggregate).toHaveBeenCalledTimes(1);
  });

  it('AC-13: says whether a password reset mail can reach anyone', async () => {
    const mailer = crowi.getMailer();
    jest.spyOn(mailer, 'isConfigured').mockReturnValue(true);
    jest.spyOn(crowi, 'getBaseUrl').mockReturnValue('https://wiki.example.com');
    expect((await list()).body.canSendPasswordReset).toBe(true);
    jest.spyOn(crowi, 'getBaseUrl').mockReturnValue(null);
    expect((await list()).body.canSendPasswordReset).toBe(false);
  });

  it.each([
    ['no password and no other provider', ['a'], false, 409],
    ['a password', ['a'], true, 200],
    ['another usable provider', ['a', 'b'], false, 200],
    ['only a switched-off other provider', ['a', 'off'], false, 409],
    ['no account of the provider at all', ['b'], false, 200],
  ])('AC-12: switching off with %s', async (_label, providers, password, status) => {
    for (const provider of providers) await UserIdentity().create({ userId: admin.user._id, provider, providerUserId: `admin-${provider}` });
    if (password) {
      const user = await User().findById(admin.user._id);
      user!.setPassword('Password!1');
      await user!.save();
    }

    const res = await patch('a', false);
    expect(res.status).toBe(status);
    if (status === 409) expect(res.body.error.code).toBe('WOULD_LOCK_OUT_SELF');
    expect((await list()).body.items.find((i: { name: string }) => i.name === 'a').enabled).toBe(status === 409);
  });

  it('switches on again, answers the row, and 404s for a name that is not a redirect provider', async () => {
    const res = await patch('off', true);
    expect(res.body).toMatchObject({ name: 'off', enabled: true, linkedUsers: 1 });
    expect((await patch('nothing', false)).status).toBe(404);
  });

  it('AC-8: refuses a member', async () => {
    const other = await createTestUser({ name: 'Switch Member', username: 'switchMember', email: 'switch-member@example.com' });
    const res = await request(app).patch('/api/admin/auth/providers/a').set(authHeaders(other.accessToken)).send({ enabled: false });
    expect(res.status).toBe(403);
  });
});

describe('sign-in provider counts while password sign-in is for administrators only', () => {
  const PASSKEY_URLS = { apiUrl: 'https://web.test.example', webUrl: 'https://web.test.example' };
  const NO_PASSKEY_URLS = { apiUrl: 'http://192.0.2.1', webUrl: 'http://192.0.2.1' };
  const configured = () => fakeAuthDriver({ getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }) });
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let savedUrls: typeof crowi.federatedAuthPublicUrls;

  const User = () => crowi.model('User');
  const UserIdentity = () => crowi.model('UserIdentity');
  const counts = async (name: string) => {
    const res = await request(app).get('/api/admin/auth/providers').set(authHeaders(admin.accessToken));
    const row = res.body.items.find((item: { name: string }) => item.name === name);
    return { linked: row.linkedUsers, stranded: row.usersWithoutOtherSignIn, setup: row.usersNeedingSetup, body: res.body };
  };
  const patch = (name: string) => request(app).patch(`/api/admin/auth/providers/${name}`).set(authHeaders(admin.accessToken)).send({ enabled: false });

  async function member(username: string, providers: string[], options: { password?: boolean; admin?: boolean; rpId?: string } = {}) {
    const user = new (User())({ name: username, username, email: `${username}@example.com`, status: User().STATUS_ACTIVE, admin: options.admin ?? false });
    if (options.password !== false) user.setPassword('Password!1');
    await user.save();
    if (options.rpId)
      await User().collection.updateOne({ _id: user._id }, { $set: { 'mfa.passkeys': [{ id: 'k', rpId: options.rpId, credentialId: username }] } });
    for (const provider of providers) await UserIdentity().create({ userId: user._id, provider, providerUserId: `${username}-${provider}` });
  }

  beforeAll(async () => {
    savedUrls = crowi.federatedAuthPublicUrls;
    admin = await createTestUser({ name: 'Scope Switch Admin', username: 'scopeSwitchAdmin', email: 'scope-switch@example.com', admin: true });
    admin.user.setPassword('Password!1');
    await admin.user.save();
    await UserIdentity().deleteMany({});
    await member('scope-no-password', ['a'], { password: false });
    await member('scope-no-password-admin', ['a'], { password: false, admin: true });
    await member('scope-no-password-passkey', ['a'], { password: false, rpId: 'web.test.example' });
    await member('scope-plain', ['a']);
    await member('scope-old-passkey', ['a'], { rpId: 'old.example.com' });
    await member('scope-passkey', ['a'], { rpId: 'web.test.example' });
    await member('scope-admin', ['a'], { admin: true });
    await member('scope-other-provider', ['a', 'b']);
  });

  beforeEach(async () => {
    crowi.federatedAuthPublicUrls = PASSKEY_URLS;
    useAuthRegistry(crowi, { a: configured(), b: configured() });
    await crowi.getConfigService().saveConfig('crowi', { 'auth:disabledProviders': [], 'security:registrationMethods': 'external-only' });
    await setPasswordSignInScope('admins-only');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearPasswordSignInSettings();
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = savedUrls;
    await crowi.getConfigService().saveConfigValue('crowi', 'auth:disabledProviders', []);
    await UserIdentity().deleteMany({});
  });

  it('splits people into those left with no way in and those who must set up another method', async () => {
    const a = await counts('a');
    expect(a).toMatchObject({ linked: 8, stranded: 3, setup: 2 });
    expect(a.body).toMatchObject({ passwordSignInScope: 'admins-only', passkeyAvailable: true });

    crowi.federatedAuthPublicUrls = NO_PASSKEY_URLS;
    expect(await counts('a')).toMatchObject({ linked: 8, stranded: 6, setup: 0 });
  });

  it('counts as before while the scope is all', async () => {
    await setPasswordSignInScope('all');
    expect(await counts('a')).toMatchObject({ linked: 8, stranded: 3, setup: 0 });
  });

  it('refuses to switch off the last usable provider, with or without passkeys, and allows it while another remains', async () => {
    expect((await patch('b')).status).toBe(200);
    for (const urls of [PASSKEY_URLS, NO_PASSKEY_URLS]) {
      crowi.federatedAuthPublicUrls = urls;
      const res = await patch('a');
      expect([res.status, res.body.error.code]).toEqual([409, 'NO_USABLE_PROVIDER']);
    }
  });

  it('refuses an administrator without a password who would lose their own way in', async () => {
    await User().updateOne({ _id: admin.user._id }, { $unset: { password: '' } });
    await UserIdentity().create({ userId: admin.user._id, provider: 'a', providerUserId: 'scope-switch-admin-a' });
    const res = await patch('a');
    expect([res.status, res.body.error.code]).toEqual([409, 'WOULD_LOCK_OUT_SELF']);
  });
});
