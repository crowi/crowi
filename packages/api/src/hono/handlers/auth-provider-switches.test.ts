process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import crypto from 'node:crypto';
import type { AuthDriver } from '@crowi/plugin-api';
import { createAuthRegistrationTerminal } from 'src/services/auth-registration';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { fakeAuthDriver, fakeMemberDirectory, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { buildHandoffCanonicalMessage, buildStartCanonicalMessage, computeJwkThumbprint } from 'src/util/federated-auth-state';
import * as loggerModule from 'src/util/logger';
import { createMailTokenUtil } from 'src/util/mail-token';
import request from 'supertest';

const URLS = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };
const PASSWORD = 'Password!1';

const driverFor = (subject: () => string): AuthDriver =>
  fakeAuthDriver({
    buttonLabel: 'Alpha button',
    syncsExternalRoles: true,
    memberDirectory: fakeMemberDirectory(),
    getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
    fetchProfile: async () => ({ ok: true, profile: { providerUserId: subject(), email: `${subject()}@example.com` } }),
  });

async function createSenderKey() {
  const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicJwk = (await crypto.webcrypto.subtle.exportKey('jwk', publicKey)) as JsonWebKey;
  const publicJwkB64 = Buffer.from(JSON.stringify(publicJwk)).toString('base64url');
  const sign = async (message: string) =>
    Buffer.from(await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(message))).toString('base64url');
  return { publicJwk, publicJwkB64, sign };
}

const cookiePair = (res: request.Response, prefix: string) => {
  const found = ([] as string[]).concat(res.headers['set-cookie']).find((c) => c.startsWith(prefix));
  if (!found) throw new Error(`no ${prefix} cookie`);
  return found.split(';')[0];
};

describe('sign-in provider switches and external-only registration', () => {
  let configSnapshot: ConfigRow[];
  let savedUrls: typeof URLS | null;
  let admin: Awaited<ReturnType<typeof createTestUser>>;
  let subject = 'aps-member';
  const originalFetch = globalThis.fetch;

  const Config = () => crowi.model('Config');
  const User = () => crowi.model('User');
  const UserIdentity = () => crowi.model('UserIdentity');
  const save = (key: string, value: unknown) => crowi.getConfigService().saveConfigValue('crowi', key, value);
  const setEnabled = (enabled: boolean, name = 'alpha') =>
    request(app).patch(`/api/admin/auth/providers/${name}`).set(authHeaders(admin.accessToken)).send({ enabled });
  const putSecurity = (body: object) => request(app).put('/api/admin/security').set(authHeaders(admin.accessToken)).send(body);
  const configValue = (key: string) => (crowi.getConfig().crowi as Record<string, unknown>)[key];

  beforeAll(async () => {
    savedUrls = crowi.federatedAuthPublicUrls;
    configSnapshot = await snapshotCrowiConfig(crowi);
    await Config().deleteMany({ ns: 'crowi' });
    await Config().applicationInstall();
    await crowi.getConfigService().load();
    admin = await createTestUser({ name: 'APS Admin', username: 'apsAdmin', email: 'aps-admin@example.com', admin: true });
    const user = await User().findById(admin.user._id);
    user!.setPassword(PASSWORD);
    await user!.save();
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = savedUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  beforeEach(async () => {
    subject = 'aps-member';
    crowi.federatedAuthPublicUrls = URLS;
    jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() });
    useAuthRegistry(crowi, {
      alpha: driverFor(() => subject),
      broken: fakeAuthDriver({ getClientConfig: () => null }),
    });
    globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }));
    await crowi
      .getConfigService()
      .saveConfig('crowi', { 'auth:disabledProviders': [], 'security:registrationMethods': 'all', 'security:registrationMode': 'Open' });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('keeps the list and the switch working while a plugin throws reading its settings', async () => {
    const throwing = fakeAuthDriver({
      getClientConfig: () => {
        throw new Error('unreadable');
      },
    });
    useAuthRegistry(crowi, { alpha: driverFor(() => subject), throwing });

    const list = await request(app).get('/api/admin/auth/providers').set(authHeaders(admin.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.items).toMatchObject([
      { name: 'alpha', configured: true },
      { name: 'throwing', configured: false },
    ]);
    expect((await setEnabled(false, 'throwing')).status).toBe(200);
    const visitors = await request(app).get('/api/auth/providers');
    expect(visitors.body.providers).toMatchObject([{ name: 'alpha' }]);
  });

  /** A member with a password and a linked `alpha` account whose subject is `subject`. */
  async function linkedMember(name: string) {
    subject = `${name}-sub`;
    const member = await createTestUser({ name, username: name, email: `${name}@example.com` });
    const user = await User().findById(member.user._id);
    user!.setPassword(PASSWORD);
    await user!.save();
    await UserIdentity().create({ userId: member.user._id, provider: 'alpha', providerUserId: subject });
    return member;
  }

  async function startSignIn() {
    const key = await createSenderKey();
    const proof = await key.sign(buildStartCanonicalMessage(URLS.apiUrl, 'alpha', '/dashboard', key.publicJwkB64));
    const res = await request(app)
      .get(`/api/auth/providers/alpha/start?continue=%2Fdashboard&handoff_jwk=${key.publicJwkB64}&handoff_proof=${proof}`)
      .redirects(0);
    return { key, res };
  }

  const followStart = (start: request.Response) => ({
    state: new URL(start.headers.location as string).searchParams.get('state') as string,
    cookie: cookiePair(start, 'crowi.oauthState='),
  });

  const callback = (state: string, cookie: string) =>
    request(app).get(`/api/auth/providers/alpha/callback?code=abc&state=${state}`).set('Cookie', cookie).redirects(0);

  const handoff = async (code: string, key: Awaited<ReturnType<typeof createSenderKey>>) =>
    request(app)
      .post('/api/auth/handoff')
      .send({ code, proof: { publicJwk: key.publicJwk, signature: await key.sign(buildHandoffCanonicalMessage(URLS.apiUrl, code)) } });

  async function signInCode() {
    const { key, res } = await startSignIn();
    const { state, cookie } = followStart(res);
    const location = new URL((await callback(state, cookie)).headers.location as string);
    return { key, code: location.searchParams.get('code') as string };
  }

  async function linkFlow(token: string) {
    const start = await request(app).post('/api/auth/providers/alpha/link-start').set(authHeaders(token)).send({});
    expect(start.status).toBe(200);
    const state = new URL(start.body.authorizationUrl).searchParams.get('state') as string;
    return { state, cookie: cookiePair(start, 'crowi.oauthLinkState.') };
  }

  describe('AC-2: a switched-off provider creates nothing at any step', () => {
    it('leaves the public list, and start goes back to the login screen', async () => {
      await setEnabled(false);
      const list = await request(app).get('/api/auth/providers');
      expect(list.body.providers).toEqual([]);

      const { res } = await startSignIn();
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(`${URLS.webUrl}/login?error=provider_disabled&continue=%2Fdashboard`);

      const unconfigured = await request(app).get('/api/auth/providers/broken/callback?code=abc&state=x').redirects(0);
      expect(unconfigured.status).toBe(404);
    });

    it('stops a sign-in already on its way at the callback, then at the handoff', async () => {
      await linkedMember('aps-flow');
      const { res } = await startSignIn();
      const { state, cookie } = followStart(res);
      await setEnabled(false);
      const stopped = await callback(state, cookie);
      expect(stopped.headers.location).toBe(`${URLS.webUrl}/login?error=provider_disabled&continue=%2Fdashboard`);
      expect(cookiePair(stopped, 'crowi.oauthState=')).toBe('crowi.oauthState=');

      await setEnabled(true);
      const { key, code } = await signInCode();
      await setEnabled(false);
      const refused = await handoff(code, key);
      expect([refused.status, refused.body.error.code]).toEqual([401, 'FEDERATED_HANDOFF_INVALID']);

      await setEnabled(true);
      const again = await signInCode();
      expect((await handoff(again.code, again.key)).status).toBe(200);
    });

    it('stops linking at the callback and at the confirmation, without spending the code', async () => {
      const member = await createTestUser({ name: 'APS Link', username: 'apsLink', email: 'aps-link@example.com' });
      subject = 'aps-link-sub';

      const pending = await linkFlow(member.accessToken);
      await setEnabled(false);
      expect((await request(app).post('/api/auth/providers/alpha/link-start').set(authHeaders(member.accessToken)).send({})).status).toBe(404);
      expect((await callback(pending.state, pending.cookie)).headers.location).toContain('link=link_failed');

      await setEnabled(true);
      const flow = await linkFlow(member.accessToken);
      const completion = new URL((await callback(flow.state, flow.cookie)).headers.location as string).searchParams.get('link_completion') as string;
      const path = `/api/auth/providers/alpha/link-completions/${completion}`;
      await setEnabled(false);
      expect((await request(app).get(path).set(authHeaders(member.accessToken))).status).toBe(404);
      expect((await request(app).post(path).set(authHeaders(member.accessToken))).status).toBe(404);
      expect(await UserIdentity().countDocuments({ userId: member.user._id })).toBe(0);

      await setEnabled(true);
      expect((await request(app).post(path).set(authHeaders(member.accessToken))).body).toEqual({ result: 'linked' });
    });

    it('refuses to finish a registration, but keeps answering one that already waits for approval', async () => {
      const terminal = createAuthRegistrationTerminal(crowi);
      const grant = async (id: string) => {
        const result = await terminal.resolve({
          provider: 'alpha',
          profile: { providerUserId: id, email: `${id}@example.com` },
          providerLabel: 'Alpha',
          handoffJkt: computeJwkThumbprint((await createSenderKey()).publicJwk),
        });
        if (result.kind !== 'registration') throw new Error(result.kind);
        return result.token;
      };
      const submit = (token: string, username: string) => request(app).post(`/api/auth/federated-registration/${token}`).send({ username });

      await save('security:registrationMode', 'Resricted');
      const waiting = await grant('aps-waiting');
      expect((await submit(waiting, 'aps-waiting')).body).toEqual({ status: 'approval_required' });
      const fresh = await grant('aps-fresh');
      await setEnabled(false);

      const refused = await submit(fresh, 'aps-fresh');
      expect([refused.status, refused.body.error.code]).toEqual([409, 'PROVIDER_DISABLED']);
      expect(await User().countDocuments({ username: 'aps-fresh' })).toBe(0);
      expect((await submit(waiting, 'aps-waiting')).body).toEqual({ status: 'approval_required' });
    });
  });

  it('AC-3: while switched off the test sign-in, the sync and unlinking still work', async () => {
    const own = await linkedMember('aps-own');
    const other = await linkedMember('aps-other');
    await setEnabled(false);

    const started = await request(app).post('/api/admin/auth/providers/alpha/test-sign-in').set(authHeaders(admin.accessToken));
    expect(started.status).toBe(200);
    const state = new URL(started.body.authorizationUrl).searchParams.get('state') as string;
    const finished = await callback(state, cookiePair(started, `crowi.oauthTestState.${state}=`));
    expect(new URL(finished.headers.location as string).searchParams.get('auth_test')).toBeTruthy();

    const sync = await request(app).post('/api/admin/auth/providers/alpha/sync-runs').set(authHeaders(admin.accessToken)).send({});
    expect(sync.status).toBe(200);

    expect((await request(app).get('/api/auth/providers/identities').set(authHeaders(own.accessToken))).body).toEqual({
      identities: [{ provider: 'alpha', label: 'Alpha button' }],
    });
    expect((await request(app).delete('/api/auth/providers/alpha/identity').set(authHeaders(own.accessToken))).status).toBe(204);
    const byAdmin = await request(app).delete(`/api/admin/users/${other.user._id}/identities/alpha`).set(authHeaders(admin.accessToken));
    expect(byAdmin.status).toBe(200);
  });

  describe('AC-4: external-only registration', () => {
    const register = (username: string) =>
      request(app)
        .post('/api/auth/register')
        .send({ username, name: username, email: `${username}@example.com`, password: PASSWORD });

    it.each([
      ['Open', 'REGISTRATION_EXTERNAL_ONLY', 'external-only'],
      ['Resricted', 'REGISTRATION_EXTERNAL_ONLY', 'external-only'],
      ['Closed', 'REGISTRATION_CLOSED', 'closed'],
    ])('refuses email registration in mode %s with %s', async (mode, code, registration) => {
      await save('security:registrationMode', mode);
      await save('security:registrationMethods', 'external-only');

      const res = await register('aps-mail');
      expect([res.status, res.body.error.code]).toEqual([403, code]);
      expect(await User().countDocuments({ username: 'aps-mail' })).toBe(0);
      expect((await request(app).get('/api/app/info')).body).toMatchObject({ canSelfRegister: false, registration });
    });

    it.each([
      ['Open', 'active'],
      ['Resricted', 'approval_required'],
    ])('still registers through the external account in mode %s', async (mode, status) => {
      await save('security:registrationMode', mode);
      await save('security:registrationMethods', 'external-only');
      subject = `aps-ext-${status.replace('_', '-')}`;

      const { res } = await startSignIn();
      const { state, cookie } = followStart(res);
      const location = new URL((await callback(state, cookie)).headers.location as string);
      const token = location.pathname.split('/').pop() ?? '';
      const grant = location.searchParams.get('token') ?? token;
      const submitted = await request(app).post(`/api/auth/federated-registration/${grant}`).send({ username: subject });
      expect(submitted.body.status).toBe(status);
    });

    it('creates no registration through an external account in the invite-only mode', async () => {
      await save('security:registrationMode', 'Closed');
      await save('security:registrationMethods', 'external-only');
      subject = 'aps-ext-closed';

      const { res } = await startSignIn();
      const { state, cookie } = followStart(res);
      expect((await callback(state, cookie)).headers.location).toContain('/login?error=');
      expect(await User().countDocuments({ email: 'aps-ext-closed@example.com' })).toBe(0);
    });

    it('leaves accepting an invitation as it was', async () => {
      await save('security:registrationMethods', 'external-only');
      const invited = await User().create({ email: 'aps-invited@example.com', name: 'Invited', username: 'aps-invited-temp', status: User().STATUS_INVITED });
      const { token } = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: invited._id.toString(), email: invited.email });

      const res = await request(app).post('/api/invite/accept').send({ token, username: 'aps-invited', name: 'Invited', password: PASSWORD });
      expect(res.status).toBe(200);
    });
  });

  describe('AC-5: a save that leaves external-only with no usable provider', () => {
    it('refuses both kinds of save and stores nothing', async () => {
      await setEnabled(false);
      const refused = await putSecurity({ registrationMethods: 'external-only', registrationMode: 'Closed' });
      expect([refused.status, refused.body.error.code]).toEqual([409, 'NO_USABLE_PROVIDER']);
      expect([configValue('security:registrationMethods'), configValue('security:registrationMode')]).toEqual(['all', 'Open']);

      await setEnabled(true);
      expect((await putSecurity({ registrationMethods: 'external-only' })).body.registrationMethods).toBe('external-only');
      const last = await setEnabled(false);
      expect([last.status, last.body.error.code]).toEqual([409, 'NO_USABLE_PROVIDER']);
      expect(configValue('auth:disabledProviders')).toEqual([]);
    });

    it('lets the setup be repaired once nothing is usable', async () => {
      await save('security:registrationMethods', 'external-only');
      crowi.federatedAuthPublicUrls = null;

      expect((await putSecurity({ registrationMode: 'Resricted' })).status).toBe(200);
      expect((await setEnabled(false, 'broken')).status).toBe(200);
      expect((await setEnabled(false)).status).toBe(200);
      expect((await putSecurity({ registrationMethods: 'all' })).body.registrationMethods).toBe('all');
    });
  });
});
