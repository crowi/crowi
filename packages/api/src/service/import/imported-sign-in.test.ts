/**
 * A person the data import created is suspended and holds no credential. Every way to sign in is tried against such an
 * account, including with credentials planted straight into the store.
 */
import crypto from 'node:crypto';
import request from 'supertest';
import { createHonoApp } from 'src/hono/app';
import { registerFederatedAuthRoutes } from 'src/hono/handlers/federated-auth';
import type { UserDocument } from 'src/models/user';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { TestImportRun } from 'src/test/import-fixtures';
import { challengeFixture, enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { authenticator, createPasskeyUser, PASSKEY_ORIGIN, passkeyRows, registerPasskey, signInWithPasskey, usePublicWebUrl } from 'src/test/passkey-http';
import { app, crowi } from 'src/test/setup';
import { verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createFederatedHandoffStore } from 'src/service/federated-handoff';
import { buildHandoffCanonicalMessage, computeJwkThumbprint } from 'src/util/federated-auth-state';
import { createJwtUtil } from 'src/util/jwt';
import { createMailTokenUtil } from 'src/util/mail-token';
import { checkWsCredential } from 'src/util/ws-credential';
import { createAuthRegistrationTerminal } from 'src/services/auth-registration';

const PASSWORD = 'Password!1';

describe('an imported person cannot sign in', () => {
  let configSnapshot: ConfigRow[];
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  let imported: UserDocument;
  const users = () => crowi.model('User').collection;

  const reload = async () => (await crowi.model('User').findById(imported._id)) as UserDocument;

  beforeAll(async () => {
    previousUrls = crowi.federatedAuthPublicUrls;
    usePublicWebUrl(PASSKEY_ORIGIN);
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
    jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);

    const run = new TestImportRun(crowi);
    const step = run.person();
    await run.run(step);
    imported = (await crowi.model('User').findById(step.userId)) as UserDocument;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  /** A password planted on the row, as if the account had one. */
  const plantPassword = async () => {
    const doc = await reload();
    doc.setPassword(PASSWORD);
    await users().updateOne({ _id: imported._id }, { $set: { password: doc.password } });
  };

  const expectNoTokens = (res: request.Response, statuses: number[]) => {
    expect(statuses).toContain(res.status);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.access_token).toBeUndefined();
  };

  /**
   * The positive control of a refusal: the same credential works once the account is active, so the refusal above was
   * about the account's status and not about a malformed request.
   */
  async function whileActive<T>(run: () => Promise<T>): Promise<T> {
    await users().updateOne({ _id: imported._id }, { $set: { status: 2 } });
    try {
      return await run();
    } finally {
      await users().updateOne({ _id: imported._id }, { $set: { status: 3 } });
    }
  }

  const oauthToken = (body: Record<string, string>) => request(app).post('/api/oauth/token').type('form').send(body);

  it('with a password, even one planted on the row, or by registering its address', async () => {
    const login = () => withOrigin(request(app).post('/api/auth/login')).send({ email: imported.email, password: PASSWORD });
    expectNoTokens(await login(), [401]);
    await plantPassword();
    expectNoTokens(await login(), [401, 403]);
    expect((await whileActive(login)).status).toBe(200);

    const register = await request(app)
      .post('/api/auth/register')
      .send({ name: 'x', username: 'register-imported', email: imported.email, password: PASSWORD });
    expect(register.status).toBe(403);
    await users().updateOne({ _id: imported._id }, { $unset: { password: '' } });
  });

  it('with a web session, a personal access token or an OAuth access token, over http or a socket', async () => {
    const jwtUtil = createJwtUtil(crowi);
    const session = jwtUtil.generateTokens(await reload(), { amr: ['pwd'], authTime: Math.floor(Date.now() / 1000) });
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const pat = await PersonalAccessToken.create({ tokenHash, userId: imported._id, name: 'planted', scopes: ['profile:read', 'pages:read'] });
    const oauth = jwtUtil.signOauthAccessToken({
      apiCredentialVersion: 1,
      user: imported as never,
      clientId: 'crowi-cli',
      scopes: ['profile:read', 'pages:read'],
    });

    const credentials = [session.accessToken, token, oauth];
    const me = (credential: string) =>
      request(app)
        .get('/api/me')
        .set({ Authorization: `Bearer ${credential}` });
    for (const credential of credentials) expect([401, 403]).toContain((await me(credential)).status);
    const refresh = () => request(app).post('/api/auth/refresh').send({ refreshToken: session.refreshToken });
    expectNoTokens(await refresh(), [401, 403]);

    const now = Math.floor(Date.now() / 1000);
    const userId = imported._id.toString();
    const sockets = [
      { kind: 'web' as const, authVersion: 0 },
      { kind: 'pat' as const, tokenId: pat._id.toString() },
      { kind: 'oauth' as const, clientId: 'crowi-cli', expiresAt: now + 60, apiCredentialVersion: 1 },
    ];
    const check = () => Promise.all(sockets.map((credential) => checkWsCredential(crowi, userId, credential, 'pages:read')));
    for (const result of await check()) expect(result).not.toBe('live');

    await whileActive(async () => {
      for (const credential of credentials) expect((await me(credential)).status).toBe(200);
      expect((await refresh()).status).toBe(200);
      expect(await check()).toEqual(['live', 'live', 'live']);
    });
  });

  it('by refreshing an OAuth grant', async () => {
    const OAuthRefreshToken = crowi.model('OAuthRefreshToken');
    const { token, tokenHash } = OAuthRefreshToken.generateToken();
    await OAuthRefreshToken.create({
      tokenHash,
      userId: imported._id,
      clientId: 'crowi-cli',
      scopes: ['pages:read'],
      familyId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
      authorizedAt: new Date(),
      apiCredentialVersion: 1,
    });
    const exchange = () => oauthToken({ grant_type: 'refresh_token', refresh_token: token, client_id: 'crowi-cli' });
    const res = await exchange();
    expectNoTokens(res, [400]);
    expect(res.body.error).toBe('invalid_grant');
    expect((await whileActive(exchange)).status).toBe(200);
  });

  it('by exchanging an OAuth authorization code or an approved device code', async () => {
    const OAuthAuthorizationCode = crowi.model('OAuthAuthorizationCode');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const redirectUri = 'http://127.0.0.1:51234/callback';
    const byCode = async () => {
      const { code, codeHash } = OAuthAuthorizationCode.generateCode();
      await OAuthAuthorizationCode.create({
        codeHash,
        clientId: 'crowi-cli',
        userId: imported._id,
        scopes: ['pages:read'],
        codeChallenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        codeChallengeMethod: 'S256',
        redirectUri,
        apiCredentialVersion: 1,
        expiresAt: new Date(Date.now() + 60_000),
      });
      return oauthToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: 'crowi-cli' });
    };
    const OAuthDeviceCode = crowi.model('OAuthDeviceCode');
    const byDevice = async () => {
      const { deviceCode, deviceCodeHash } = OAuthDeviceCode.generateDeviceCode();
      await OAuthDeviceCode.create({
        deviceCodeHash,
        userCode: `IMPT-${crypto.randomInt(1000, 9999)}`,
        clientId: 'crowi-cli',
        requestedScopes: ['pages:read'],
        grantedScopes: ['pages:read'],
        status: 'approved',
        userId: imported._id,
        apiCredentialVersion: 1,
        interval: 5,
        expiresAt: new Date(Date.now() + 60_000),
      });
      return oauthToken({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: 'crowi-cli' });
    };

    for (const exchange of [byCode, byDevice]) {
      const res = await exchange();
      expectNoTokens(res, [400]);
      expect(res.body.error).toBe('invalid_grant');
      expect((await whileActive(exchange)).status).toBe(200);
    }
  });

  it('with a second-factor challenge put on the row', async () => {
    const { secret } = await enrollTotpForTest(crowi, imported._id);
    const verify = async () => {
      // A well-formed binding value, so the refusal is not about the cookie.
      const bindingSecret = crypto.randomBytes(32).toString('base64url');
      const challenge = await challengeFixture(crowi, imported._id, { bindingSecret });
      return verifySecondFactor({ challengeToken: challenge.token, cookie: bindingSecret, code: await totpCodeForTest(secret, new Date()) });
    };
    expectNoTokens(await verify(), [401]);
    const active = await whileActive(verify);
    expect([active.status, typeof active.body.accessToken]).toEqual([200, 'string']);
    await users().updateOne({ _id: imported._id }, { $unset: { mfa: '', mfaChallenges: '', mfaAttempts: '', lastUsedTotpStep: '' } });
  });

  it('with a passkey put on the row', async () => {
    const donor = await createPasskeyUser('donor');
    const { key } = await registerPasskey(donor.accessToken, authenticator());
    const before = (await users().findOne({ _id: donor.id }))!;
    const stored = (await passkeyRows(donor.id)).passkeys;
    await users().updateOne({ _id: donor.id }, { $unset: { 'mfa.passkeys': '', 'mfa.passkeyUserHandle': '' } });
    await users().updateOne({ _id: imported._id }, { $set: { 'mfa.passkeys': stored, 'mfa.passkeyUserHandle': before.mfa.passkeyUserHandle } });

    // A passkey signs in only an account that also has a password.
    await plantPassword();

    const res = await signInWithPasskey(key, { counter: 1 });
    expectNoTokens(res, [401]);
    expect((await whileActive(() => signInWithPasskey(key, { counter: 2 }))).status).toBe(200);
    await users().updateOne({ _id: imported._id }, { $unset: { mfa: '', password: '' } });
  });

  it('through an external provider, whether the identity is linked or the address is claimed', async () => {
    const terminal = createAuthRegistrationTerminal(crowi);
    const resolve = (providerUserId: string, email: string) =>
      terminal.resolve({
        provider: 'fed-oauth2',
        providerLabel: 'Test',
        profile: { providerUserId, email, name: 'x' },
        handoffJkt: 'jkt',
      } as never);

    // A provider account reporting the placeholder address starts no registration.
    await expect(resolve('claims-the-address', imported.email)).resolves.toEqual({ kind: 'redirect_error', code: 'email_not_allowed' });
    // A linked identity of a suspended imported person resolves to no user either.
    await crowi.model('UserIdentity').create({ userId: imported._id, provider: 'fed-oauth2', providerUserId: 'linked' });
    await expect(resolve('linked', 'other@example.com')).resolves.toEqual({ kind: 'redirect_error', code: 'email_not_allowed' });
    expect(await crowi.model('PendingAuthRegistration').countDocuments()).toBe(0);
    await expect(whileActive(() => resolve('linked', 'other@example.com'))).resolves.toMatchObject({ kind: 'resolved' });
    await crowi.model('UserIdentity').deleteMany({ userId: imported._id });
  });

  it('by exchanging a sign-in handoff code issued for the account', async () => {
    const handoffStore = createFederatedHandoffStore({ redisClient: null, keyspace: null });
    const handoffApp = registerFederatedAuthRoutes(createHonoApp(), crowi, { handoffStore });
    const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicJwk = (await crypto.webcrypto.subtle.exportKey('jwk', publicKey)) as JsonWebKey;
    await crowi.model('UserIdentity').create({ userId: imported._id, provider: 'fed-oauth2', providerUserId: 'handoff' });
    const exchange = async () => {
      const code = await handoffStore.issue({
        userId: imported._id.toString(),
        handoffJkt: computeJwkThumbprint(publicJwk),
        identityFence: { userId: imported._id.toString(), provider: 'fed-oauth2', providerUserId: 'handoff' },
        authVersion: 0,
      });
      const message = new TextEncoder().encode(buildHandoffCanonicalMessage(PASSKEY_ORIGIN, code));
      const signature = Buffer.from(await crypto.webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, message)).toString('base64url');
      const res = await handoffApp.request('/auth/handoff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, proof: { publicJwk, signature } }),
      });
      return { status: res.status, body: (await res.json()) as { accessToken?: string } };
    };

    const refused = await exchange();
    expect([refused.status, refused.body.accessToken]).toEqual([401, undefined]);
    const active = await whileActive(exchange);
    expect([active.status, typeof active.body.accessToken]).toEqual([200, 'string']);
    await crowi.model('UserIdentity').deleteMany({ userId: imported._id });
  });

  it('with a password reset link, a forgotten-password request or an old activation or invite link', async () => {
    const send = jest.spyOn(crowi.getMailer(), 'send').mockResolvedValue(undefined);
    const forgot = await request(app).post('/api/auth/forgot-password').send({ email: imported.email });
    expect([forgot.status, forgot.body]).toEqual([200, { ok: true }]);
    expect(send).not.toHaveBeenCalled();

    const mail = createMailTokenUtil();
    const userId = imported._id.toString();
    const reset = mail.signMailToken({ purpose: 'reset', userId, email: imported.email, resetGeneration: 0 }).token;
    expect((await request(app).get('/api/auth/reset-password').query({ token: reset })).status).toBe(401);
    const consumed = await withOrigin(request(app).post('/api/auth/reset-password')).send({ token: reset, password: 'brand-new-pw' });
    expectNoTokens(consumed, [401]);
    expect(await users().findOne({ _id: imported._id })).not.toHaveProperty('password');

    const activate = mail.signMailToken({ purpose: 'activate', userId, email: imported.email, activationGeneration: 0 }).token;
    expect((await request(app).get('/api/auth/activate').query({ token: activate })).status).toBe(401);
    expectNoTokens(await withOrigin(request(app).post('/api/auth/activate')).send({ token: activate }), [401]);
    const invite = mail.signMailToken({ purpose: 'invite', userId, email: imported.email }).token;
    expect((await request(app).get('/api/invite/accept').query({ token: invite })).status).toBe(401);
    const accepted = await withOrigin(request(app).post('/api/invite/accept')).send({
      token: invite,
      username: 'imported-takeover',
      name: 'x',
      password: PASSWORD,
    });
    expectNoTokens(accepted, [401]);
    expect(await users().findOne({ _id: imported._id })).toMatchObject({ status: 3 });
  });

  it('still refuses a password reset for a suspended imported person who has been given a real address', async () => {
    await users().updateOne({ _id: imported._id }, { $set: { email: 'real-person@example.com' } });
    const doc = await reload();
    const token = createMailTokenUtil().signMailToken({
      purpose: 'reset',
      userId: imported._id.toString(),
      email: doc.email,
      resetGeneration: 0,
    }).token;
    const consume = () => withOrigin(request(app).post('/api/auth/reset-password')).send({ token, password: 'brand-new-pw' });
    expectNoTokens(await consume(), [401]);
    expect((await whileActive(consume)).status).toBe(200);
    await users().updateOne({ _id: imported._id }, { $set: { email: imported.email }, $unset: { password: '' } });
  });
});
