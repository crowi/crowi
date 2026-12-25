process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import type { Types } from 'mongoose';
import request from 'supertest';

import { buildHonoApp } from 'src/hono';
import type { UserDocument } from 'src/models/user';
import { isTwoFactorExemptAmr, isTwoFactorSetupRequired, saveTwoFactorRequirement, turnOffTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { app, crowi, Fixture } from 'src/test/setup';
import { authHeaders, cookieAuthHeaders, createTestUser } from 'src/test/test-helpers';
import { preauthCookie, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createJwtUtil } from 'src/util/jwt';
import { createMailTokenUtil } from 'src/util/mail-token';

const PASSWORD = 'correct horse 1!';
const PROBE = 'crowi.preauth-check=1';
const DUMMY_ID = '0123456789abcdef01234567';

/** What a session that has not set two-step verification up may still call. */
const SETUP_ROUTES = ['GET /auth/me', 'POST /auth/logout', 'GET /me/two-factor', 'POST /me/two-factor/setup', 'POST /me/two-factor/setup/confirm'];

/** The routes that need no authentication. */
const PUBLIC_ROUTES = [
  'GET /healthz',
  'GET /readyz',
  'GET /app/info',
  'GET /openapi.json',
  'GET /docs',
  'GET /installer',
  'POST /installer/createAdmin',
  'POST /auth/login',
  'POST /auth/register',
  'POST /auth/refresh',
  'POST /auth/two-factor/verify',
  'POST /auth/handoff',
  'POST /auth/forgot-password',
  'GET /auth/providers',
  'GET /auth/providers/:name/start',
  'GET /auth/providers/:name/callback',
  'GET /auth/federated-registration/:token',
  'POST /auth/federated-registration/:token',
  'POST /auth/federated-registration/:token/logout',
  'GET /invite/accept',
  'POST /invite/accept',
  'GET /auth/reset-password',
  'POST /auth/reset-password',
  'GET /auth/activate',
  'POST /auth/activate',
  'GET /auth/confirm-email-change',
  'POST /auth/confirm-email-change',
  'POST /oauth/token',
  'POST /oauth/revoke',
  'POST /oauth/device/authorize',
  'GET /oauth/device',
  'GET /.well-known/oauth-authorization-server',
  'GET /.well-known/oauth-protected-resource',
  'GET /.well-known/oauth-protected-resource/*',
  'PUT /attachment-uploads/:token',
  'GET /artifact/:pageId/:revisionId',
  'GET /artifact/:pageId/attachments/:attachmentId',
  'GET /files/:id',
  'GET /auth/passkeys/capability',
  'POST /auth/passkeys/options',
  'POST /auth/passkeys/verify',
];

/** `:id{[0-9a-f]{24}}` → `:id`. */
const withoutConstraints = (path: string): string => path.replace(/\{(?:[^{}]|\{[^{}]*\})*\}/g, '');
const concrete = (path: string): string =>
  path
    .replace(/:(token|key)/g, 'x')
    .replace(/:\w+/g, DUMMY_ID)
    .replace(/\*/g, 'x');

describe('two-factor required', () => {
  const User = () => crowi.model('User');
  let configSnapshot: ConfigRow[];
  let sequence = 0;

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    // `/auth/login` answers 503 until the application is installed.
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  afterEach(async () => {
    await saveTwoFactorRequirement(crowi, false);
  });

  const required = () => saveTwoFactorRequirement(crowi, true);

  async function newUser(options: { admin?: boolean; enrolled?: boolean; password?: boolean } = {}) {
    sequence += 1;
    const name = `mfa-required-${sequence}`;
    const { user } = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: options.admin });
    if (options.password === false) await User().collection.updateOne({ _id: user._id }, { $unset: { password: '' } });
    else {
      user.setPassword(PASSWORD);
      await user.save();
    }
    const enrollment = options.enrolled ? await enrollTotpForTest(crowi, user._id) : undefined;
    return { id: user._id, email: user.email, secret: enrollment?.secret ?? '' };
  }

  const userDocument = async (userId: Types.ObjectId) => (await User().findById(userId)) as UserDocument;

  const sessionFor = async (userId: Types.ObjectId, amr?: string[]) =>
    createJwtUtil(crowi).generateTokens(await userDocument(userId), amr ? { amr, authTime: Math.floor(Date.now() / 1000) } : undefined);

  const me = (token: string) => request(app).get('/api/me').set(authHeaders(token));

  const expectBlocked = async (token: string) => {
    const res = await me(token);
    expect([res.status, res.body.error?.code]).toEqual([403, 'TWO_FACTOR_SETUP_REQUIRED']);
  };
  const expectAllowed = async (token: string) => expect((await me(token)).status).toBe(200);

  describe('the rule', () => {
    const enrolled = { mfa: { totp: { enabledAt: new Date() } } } as unknown as Pick<UserDocument, 'mfa'>;
    const fresh = { mfa: undefined } as unknown as Pick<UserDocument, 'mfa'>;
    const judged = (user: Pick<UserDocument, 'mfa'>, amr: string[] | undefined) => isTwoFactorSetupRequired(crowi, user, isTwoFactorExemptAmr(amr));

    it('holds an account without two-factor unless the sign-in is exempt', async () => {
      await required();
      for (const amr of [['pwd'], ['recovery'], ['activation'], ['invite'], [], undefined]) {
        expect([amr, judged(fresh, amr)]).toEqual([amr, true]);
        expect(judged(enrolled, amr)).toBe(false);
      }
      for (const amr of [['ext'], ['webauthn']]) expect([amr, judged(fresh, amr)]).toEqual([amr, false]);
    });

    it('holds nobody while the switch is unsaved, off or not a boolean', async () => {
      await crowi.model('Config').deleteMany({ ns: 'crowi', key: 'security:twoFactorRequired' });
      await crowi.getConfigService().load();
      expect(judged(fresh, ['pwd'])).toBe(false);
      await saveTwoFactorRequirement(crowi, false);
      expect(judged(fresh, ['pwd'])).toBe(false);
      await crowi.getConfigService().saveConfigValue('crowi', 'security:twoFactorRequired', 'true');
      expect(judged(fresh, ['pwd'])).toBe(false);
    });

    it("stores 'false' when the operator turns the requirement off", async () => {
      await required();
      await turnOffTwoFactorRequirement(crowi);
      const row = await crowi.model('Config').findOne({ ns: 'crowi', key: 'security:twoFactorRequired' }).lean().exec();
      expect(row?.value).toBe('false');
    });
  });

  describe('every registered route', () => {
    it('answers TWO_FACTOR_SETUP_REQUIRED unless it is a setup route or needs no authentication', async () => {
      const routes = [
        ...new Set(
          buildHonoApp(crowi)
            .routes.filter((route) => route.method !== 'ALL')
            .map((route) => `${route.method} ${withoutConstraints(route.path)}`),
        ),
      ];
      expect(routes.length).toBeGreaterThan(200);
      expect([...SETUP_ROUTES, ...PUBLIC_ROUTES].filter((route) => !routes.includes(route))).toEqual([]);

      const admin = await newUser({ admin: true });
      const { accessToken } = await sessionFor(admin.id, ['pwd']);
      // Its own account: logging out ends the sessions of the one that does it.
      const leaving = await sessionFor((await newUser()).id, ['pwd']);
      await required();

      const wrong: string[] = [];
      for (const route of routes) {
        const [method, path] = route.split(' ');
        const token = route === 'POST /auth/logout' ? leaving.accessToken : accessToken;
        const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
        const agent = request(app);
        const res = await agent[verb](`/api${concrete(path)}`).set(authHeaders(token));
        const blocked = res.status === 403 && res.body?.error?.code === 'TWO_FACTOR_SETUP_REQUIRED';
        const open = SETUP_ROUTES.includes(route) || PUBLIC_ROUTES.includes(route);
        if (blocked === open) wrong.push(`${route} -> ${res.status} ${res.body?.error?.code}`);
      }
      expect(wrong).toEqual([]);
    });

    it('holds the cookie delivery of attachments, and /mcp takes no web session at all', async () => {
      const user = await newUser();
      const { accessToken } = await sessionFor(user.id, ['pwd']);
      await required();

      const delivered = await request(app).get(`/api/attachments/${DUMMY_ID}`).set(cookieAuthHeaders(accessToken));
      expect([delivered.status, delivered.body.error?.code]).toEqual([403, 'TWO_FACTOR_SETUP_REQUIRED']);
      const mcp = await request(app).post('/api/mcp').set(authHeaders(accessToken)).send({});
      expect(mcp.status).toBe(401);
    });
  });

  describe('sessions from each sign-in path', () => {
    const post = (path: string, body: object) => withOrigin(request(app).post(`/api${path}`)).send(body);

    /** The session as issued, and as refreshed. */
    const bothOf = async (tokens: { accessToken: string; refreshToken: string }) => {
      const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: tokens.refreshToken });
      expect(refreshed.status).toBe(200);
      return [tokens.accessToken, refreshed.body.accessToken as string];
    };

    it('holds password, activation, invitation and password-reset sessions, before and after a refresh', async () => {
      await required();
      const signedIn = await newUser();
      const login = await post('/auth/login', { email: signedIn.email, password: PASSWORD });

      const pending = await newUser();
      await User().collection.updateOne({ _id: pending.id }, { $set: { status: User().STATUS_REGISTERED, emailConfirmedAt: null } });
      const { token: activateToken } = createMailTokenUtil().signMailToken({
        purpose: 'activate',
        userId: pending.id.toString(),
        email: pending.email,
        activationGeneration: 0,
      });
      const activated = await post('/auth/activate', { token: activateToken });

      const [invited] = (await Fixture.generate('User', [{ name: '', email: 'mfa-required-invited@example.com' }])) as UserDocument[];
      invited.status = User().STATUS_INVITED;
      await invited.save();
      const { token: inviteToken } = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: invited._id.toString(), email: invited.email });
      const accepted = await post('/invite/accept', { token: inviteToken, username: 'mfa_invited', name: 'Invited', password: PASSWORD });

      const forgetful = await newUser();
      const { token: resetToken } = createMailTokenUtil().signMailToken({
        purpose: 'reset',
        userId: forgetful.id.toString(),
        email: forgetful.email,
        resetGeneration: 0,
      });
      const reset = await post('/auth/reset-password', { token: resetToken, password: 'another horse 2!' });

      for (const res of [login, activated, accepted, reset]) {
        expect(res.status).toBe(200);
        for (const accessToken of await bothOf(res.body)) await expectBlocked(accessToken);
      }
    });

    it('lets a session through that passed a code, a passkey or an external service, also after a refresh', async () => {
      await required();
      const enrolled = await newUser({ enrolled: true });
      const challenged = await post('/auth/login', { email: enrolled.email, password: PASSWORD });
      expect(challenged.status).toBe(202);
      const verified = await verifySecondFactor({
        challengeToken: challenged.body.challengeToken,
        cookie: preauthCookie(challenged).value,
        code: await totpCodeForTest(enrolled.secret, new Date()),
      });
      expect([verified.status, verified.body.error?.code]).toEqual([200, undefined]);

      const other = await newUser();
      const exempt = [await sessionFor(other.id, ['webauthn']), await sessionFor(other.id, ['ext'])];
      for (const tokens of [verified.body, ...exempt]) {
        for (const accessToken of await bothOf(tokens)) await expectAllowed(accessToken);
      }
    });

    it('leaves personal access tokens and OAuth tokens alone', async () => {
      const user = await newUser();
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const { token, tokenHash } = PersonalAccessToken.generateToken();
      const document = await userDocument(user.id);
      await PersonalAccessToken.create({
        tokenHash,
        userId: user.id,
        name: 'pat',
        scopes: ['profile:read'],
        apiCredentialVersion: document.apiCredentialVersion ?? 0,
      });
      const oauth = createJwtUtil(crowi).signOauthAccessToken({
        user: document,
        scopes: ['profile:read'],
        clientId: 'crowi-cli',
        apiCredentialVersion: document.apiCredentialVersion ?? 0,
      });
      await required();

      await expectAllowed(token);
      await expectAllowed(oauth);
    });
  });

  describe('setting it up', () => {
    const setup = (token: string, path: string, body: object) =>
      withOrigin(request(app).post(`/api/me/two-factor${path}`))
        .set(authHeaders(token))
        .set('Cookie', PROBE)
        .send(body);

    it('finishes with the setup routes alone, and the returned tokens then work everywhere', async () => {
      const user = await newUser();
      const { accessToken } = await sessionFor(user.id, ['pwd']);
      await required();
      await expectBlocked(accessToken);

      const status = await request(app).get('/api/me/two-factor').set(authHeaders(accessToken));
      expect(status.body).toMatchObject({ enabled: false, required: true, setupRequired: true, hasPassword: true });
      const started = await setup(accessToken, '/setup', { password: PASSWORD });
      expect(started.status).toBe(200);
      const confirmed = await setup(accessToken, '/setup/confirm', { code: await totpCodeForTest(started.body.manualEntrySecret, new Date()) });
      expect([confirmed.status, confirmed.body]).toEqual([200, expect.anything()]);

      for (const token of [confirmed.body.accessToken as string]) {
        await expectAllowed(token);
        expect((await request(app).get('/api/pages/list').set(authHeaders(token))).status).toBe(200);
      }
    });

    it('tells an account without a password that it has none', async () => {
      const user = await newUser({ password: false });
      const { accessToken } = await sessionFor(user.id);
      await required();

      const status = await request(app).get('/api/me/two-factor').set(authHeaders(accessToken));
      expect(status.body).toMatchObject({ setupRequired: true, hasPassword: false });
    });
  });
});
