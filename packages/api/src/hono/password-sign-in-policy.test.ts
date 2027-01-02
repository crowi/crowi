process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import type { Types } from 'mongoose';
import request from 'supertest';

import type { UserDocument } from 'src/models/user';
import { saveTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { PASSKEY_ORIGIN, registerPasskey, usePublicWebUrl } from 'src/test/passkey-http';
import {
  clearPasswordSignInSettings,
  createSignInUser,
  linkIdentity,
  setPasswordSignInScope,
  SIGN_IN_PASSWORD,
  useUsableProviders,
} from 'src/test/password-sign-in';
import { concrete, DUMMY_ID, PUBLIC_ROUTES, registeredRoutes } from 'src/test/route-inventory';
import { app, crowi } from 'src/test/setup';
import { authHeaders, cookieAuthHeaders } from 'src/test/test-helpers';
import { claimsOf, preauthCookie, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createJwtUtil } from 'src/util/jwt';

/** What a session that has no sign-in method yet may still call. */
const SETUP_SESSION_ROUTES = [
  'GET /auth/me',
  'POST /auth/logout',
  'GET /me',
  'GET /me/passkeys',
  'POST /me/passkeys/registration/start',
  'POST /me/passkeys/registration/authorize',
  'POST /me/passkeys/registration/finish',
  'POST /me/passkeys/registration/cancel',
  'GET /auth/providers/identities',
  'POST /auth/providers/:name/link-start',
  'GET /auth/providers/:name/link-completions/:code',
  'POST /auth/providers/:name/link-completions/:code',
];

describe('password sign-in limited to administrators', () => {
  let configSnapshot: ConfigRow[];
  let previousUrls: typeof crowi.federatedAuthPublicUrls;

  beforeAll(async () => {
    previousUrls = crowi.federatedAuthPublicUrls;
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
  });

  beforeEach(async () => {
    usePublicWebUrl(PASSKEY_ORIGIN);
    useUsableProviders('zeta');
    await clearPasswordSignInSettings();
    await setPasswordSignInScope('admins-only');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await saveTwoFactorRequirement(crowi, false);
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  const login = (email: string, password = SIGN_IN_PASSWORD) => withOrigin(request(app).post('/api/auth/login')).send({ email, password });
  const userDocument = async (id: Types.ObjectId) => (await crowi.model('User').findById(id)) as UserDocument;
  const sessionFor = async (id: Types.ObjectId, amr: string[]) =>
    createJwtUtil(crowi).generateTokens(await userDocument(id), { amr, authTime: Math.floor(Date.now() / 1000) });
  const me = (token: string) => request(app).get('/api/auth/me').set(authHeaders(token));
  const call = (route: string, token: string) => {
    const [method, path] = route.split(' ');
    const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    const agent = request(app);
    return agent[verb](`/api${concrete(path)}`).set(authHeaders(token));
  };

  describe('POST /auth/login', () => {
    it('gives a non-administrator without another way in a setup session, keeping the password', async () => {
      const user = await createSignInUser();
      const before = (await crowi.model('User').collection.findOne({ _id: user.id }))!;

      const res = await login(user.email);

      expect(res.status).toBe(200);
      expect(res.body.signInSetupRequired).toBe(true);
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd', 'password_setup'] });
      expect((await me(res.body.accessToken)).body.signInSetupRequired).toBe(true);
      const after = (await crowi.model('User').collection.findOne({ _id: user.id }))!;
      expect([after.password, after.authVersion]).toEqual([before.password, before.authVersion]);
    });

    it('keeps the marker through the second factor and through refresh, and keeps it after the scope opens again', async () => {
      const user = await createSignInUser();
      const { secret } = await enrollTotpForTest(crowi, user.id);

      const pending = await login(user.email);
      expect(pending.status).toBe(202);
      const verified = await verifySecondFactor({
        challengeToken: pending.body.challengeToken,
        cookie: preauthCookie(pending).value,
        code: await totpCodeForTest(secret, new Date()),
      });
      expect(verified.status).toBe(200);
      expect(verified.body.signInSetupRequired).toBe(true);
      expect(claimsOf(verified.body.accessToken)).toMatchObject({ amr: ['pwd', 'password_setup', 'otp'] });

      await setPasswordSignInScope('all');
      const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: verified.body.refreshToken });
      expect(refreshed.body.signInSetupRequired).toBe(true);
      expect(claimsOf(refreshed.body.accessToken)).toMatchObject({ amr: ['pwd', 'password_setup', 'otp'] });
    });

    it('asks nothing of anyone while the scope is all', async () => {
      await setPasswordSignInScope('all');
      const user = await createSignInUser();
      await linkIdentity(user.id, 'zeta');
      const res = await login(user.email);
      expect(res.status).toBe(200);
      expect(res.body.signInSetupRequired).toBeUndefined();
      expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['pwd'] });
    });
  });

  describe('a setup session', () => {
    it('may call only the setup routes, even while two-step verification is required', async () => {
      const user = await createSignInUser();
      // Its own account: logging out ends the sessions of the one that does it.
      const leaving = await sessionFor((await createSignInUser()).id, ['pwd', 'password_setup']);
      const { accessToken } = await sessionFor(user.id, ['pwd', 'password_setup']);
      await saveTwoFactorRequirement(crowi, true);
      const routes = registeredRoutes(crowi);
      expect([...SETUP_SESSION_ROUTES, ...PUBLIC_ROUTES].filter((route) => !routes.includes(route))).toEqual([]);

      const wrong: string[] = [];
      for (const route of routes) {
        const res = await call(route, route === 'POST /auth/logout' ? leaving.accessToken : accessToken);
        const code = res.body?.error?.code;
        const open = SETUP_SESSION_ROUTES.includes(route) || PUBLIC_ROUTES.includes(route);
        const blocked = res.status === 403 && code === 'SIGN_IN_METHOD_SETUP_REQUIRED';
        if (blocked === open || code === 'TWO_FACTOR_SETUP_REQUIRED') wrong.push(`${route} -> ${res.status} ${code}`);
      }
      expect(wrong).toEqual([]);
    });

    it('is held at the cookie delivery of attachments, and does not apply to a PAT', async () => {
      const user = await createSignInUser();
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const pat = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash: pat.tokenHash, userId: user.id, name: 'cli', scopes: ['profile:read'] });
      const { accessToken } = await sessionFor(user.id, ['pwd', 'password_setup']);

      const delivered = await request(app).get(`/api/attachments/${DUMMY_ID}`).set(cookieAuthHeaders(accessToken));
      expect([delivered.status, delivered.body.error?.code]).toEqual([403, 'SIGN_IN_METHOD_SETUP_REQUIRED']);
      expect((await call('GET /me', pat.token)).status).toBe(200);
    });

    it('can finish a passkey registration under both requirements, and then reaches ordinary routes', async () => {
      const user = await createSignInUser();
      await saveTwoFactorRequirement(crowi, true);
      const signedIn = await login(user.email);
      expect(signedIn.body.signInSetupRequired).toBe(true);
      // The helper proves with `PASSKEY_PASSWORD`, the same password as here.
      const registered = await registerPasskey(signedIn.body.accessToken);
      expect(claimsOf(registered.accessToken)).toMatchObject({ amr: ['webauthn'] });
      expect((await call('GET /me/two-factor', registered.accessToken)).status).toBe(200);
      expect((await me(registered.accessToken)).body.signInSetupRequired).toBeUndefined();
    });

    it('is not what an administrator gets: the two-step requirement still holds them', async () => {
      const admin = await createSignInUser({ admin: true });
      await saveTwoFactorRequirement(crowi, true);
      const res = await login(admin.email);
      expect(res.body.signInSetupRequired).toBeUndefined();
      expect((await call('GET /me', res.body.accessToken)).body.error?.code).toBe('TWO_FACTOR_SETUP_REQUIRED');
    });
  });

  it('leaves existing sessions, personal access tokens and OAuth tokens working when the scope is saved', async () => {
    await setPasswordSignInScope('all');
    const user = await createSignInUser();
    await linkIdentity(user.id, 'zeta');
    const session = await sessionFor(user.id, ['pwd']);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const pat = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash: pat.tokenHash, userId: user.id, name: 'cli', scopes: ['pages:read', 'profile:read'] });
    const document = await userDocument(user.id);
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      user: document,
      scopes: ['pages:read', 'profile:read'],
      clientId: 'crowi-cli',
      apiCredentialVersion: document.apiCredentialVersion ?? 0,
    });

    await setPasswordSignInScope('admins-only');

    for (const token of [session.accessToken, pat.token, oauth]) {
      expect((await me(token)).status).toBe(200);
      expect((await request(app).get('/api/pages/list').query({ path: '/' }).set(authHeaders(token))).status).toBe(200);
    }
    // The connection tokens of the realtime sockets are still issued to the session.
    expect((await request(app).get('/api/notifications/token').set(authHeaders(session.accessToken))).status).toBe(200);
    expect((await request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken })).status).toBe(200);
  });

  describe('role and scope changes', () => {
    const outcome = async (email: string) => {
      const res = await login(email);
      return res.body.error?.code ?? (res.body.signInSetupRequired ? 'setup' : 'session');
    };

    it('judges a demoted administrator by their methods, and lets everyone in again once the scope is all', async () => {
      const admin = await createSignInUser({ admin: true });
      await linkIdentity(admin.id, 'zeta');
      expect(await outcome(admin.email)).toBe('session');

      await crowi.model('User').collection.updateOne({ _id: admin.id }, { $set: { admin: false } });
      expect(await outcome(admin.email)).toBe('PASSWORD_SIGN_IN_NOT_ALLOWED');
      await crowi.model('UserIdentity').deleteMany({ userId: admin.id });
      expect(await outcome(admin.email)).toBe('setup');

      await setPasswordSignInScope('all');
      expect(await outcome(admin.email)).toBe('session');
      expect((await crowi.model('User').findById(admin.id).select('+password'))?.isPasswordValid(SIGN_IN_PASSWORD)).toBe(true);
    });
  });
});
