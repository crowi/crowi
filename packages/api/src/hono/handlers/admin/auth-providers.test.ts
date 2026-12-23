import type { ExternalMemberDirectory } from '@crowi/plugin-api';
import { createOidcDriver } from '@crowi/plugin-api';
import { fakeAuthDriver, fakeMemberDirectory, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import request from 'supertest';

const listRoles = jest.fn<ReturnType<ExternalMemberDirectory['listRoles']>, []>();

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
      },
      {
        name: 'unready',
        plugin: 'test-plugin',
        kind: 'oauth2',
        buttonLabel: 'Fake',
        configured: false,
        syncsExternalRoles: true,
        directory: 'unconfigured',
      },
      { name: 'zeta', plugin: 'test-plugin', kind: 'oauth2', buttonLabel: 'Zeta', configured: true, syncsExternalRoles: true, directory: 'configured' },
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
