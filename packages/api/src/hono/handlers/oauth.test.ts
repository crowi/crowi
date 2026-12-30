import crypto from 'node:crypto';

import Debug from 'debug';
import jwt from 'jsonwebtoken';
import type { UserDocument } from 'src/models/user';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { app, crowi } from 'src/test/setup';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { suspendTtlIndex } from 'src/test/ttl-index';
import { createJwtUtil } from 'src/util/jwt';
import { buildMcpResource } from 'src/util/oauth-resource';
import { authorizeThroughContext, createAuthorizeContext, denyThroughContext } from 'src/test/oauth-authorize-helpers';
import request from 'supertest';

/**
 * RFC-0010 Phase 3 — OAuth authorization-server endpoint integration tests.
 *
 * Covers (AC-aligned):
 *  - authorize → token (authorization_code + PKCE) → scoped API access
 *  - PKCE S256 success / wrong-verifier failure
 *  - single-use authorization code (second exchange 400)
 *  - expired authorization code (400) — via direct model seed
 *  - refresh_token rotation + reuse detection (family revocation)
 *  - refresh_token reuse grace window (spec §D-2): reuse within the window is
 *    suppressed (family survives, identical response, no token returned,
 *    debug log carries no secret); reuse outside the grace window and an
 *    explicit revoke both still revoke the whole chain unconditionally
 *  - redirect_uri: unregistered rejected, loopback any-port allowed
 *  - authorize is web-session only (PAT/oauth bearer → 403)
 *  - scope outside the client's allowed set rejected
 *  - revoke: refresh + PAT revoked (then 401 / invalid_grant), unknown → 200
 *  - discovery shape
 *  - RFC-0016 Phase 0: crowi-ios trusted first-party custom-scheme
 *    authorize → token end-to-end
 */

const seedActiveUser = async (info: { name: string; username: string; email: string; password: string }) => {
  const User = crowi.model('User');
  await User.deleteMany({ $or: [{ email: info.email }, { username: info.username }] });
  return new Promise<{ user: UserDocument; accessToken: string }>((resolve, reject) => {
    User.createUserByEmailAndPassword(info.name, info.username, info.email, info.password, 'en', async (err, user) => {
      if (err) return reject(err);
      user.status = User.STATUS_ACTIVE;
      await user.save();
      const accessToken = createJwtUtil(crowi).generateTokens(user).accessToken;
      resolve({ user, accessToken });
    });
  });
};

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

describe('Routes /api/oauth (Hono)', () => {
  const Config = () => crowi.model('Config');
  const User = () => crowi.model('User');
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const PAT = () => crowi.model('PersonalAccessToken');
  const Device = () => crowi.model('OAuthDeviceCode');

  const EMAIL = 'oauth-user@example.com';
  const REDIRECT = 'http://127.0.0.1:51234/callback';
  let user: UserDocument;
  let webToken: string;
  let configSnapshot: ConfigRow[];

  beforeAll(async () => {
    // Snapshot the shared crowi config before wiping it (afterAll restores it
    // to the as-discovered installed state rather than leaving it empty).
    configSnapshot = await snapshotCrowiConfig(crowi);
    await Config().deleteMany({ ns: 'crowi' });
    await Config().applicationInstall();
    await crowi.getConfigService().load();
    const seeded = await seedActiveUser({ name: 'OAuth User', username: 'oauth-user', email: EMAIL, password: 'Password!1' });
    user = seeded.user;
    webToken = seeded.accessToken;
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
    await User().deleteMany({ email: EMAIL });
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await PAT().deleteMany({ userId: user._id });
    await Device().deleteMany({ clientId: 'crowi-cli' });
  });

  beforeEach(async () => {
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await PAT().deleteMany({ userId: user._id });
    await Device().deleteMany({ clientId: 'crowi-cli' });
  });

  const authorize = (params: Record<string, unknown>) => authorizeThroughContext(app, webToken, params);

  const authorizeOk = async (scope = 'pages:read pages:write') => {
    const { verifier, challenge } = pkce();
    const res = await authorize({
      client_id: 'crowi-cli',
      redirect_uri: REDIRECT,
      scope,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
    });
    expect(res.status).toBe(200);
    const url = new URL(res.body.redirectUri);
    const code = url.searchParams.get('code');
    expect(code).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('xyz');
    return { code: code as string, verifier };
  };

  const deny = (params: Record<string, unknown>) => denyThroughContext(app, webToken, params);

  describe('POST /oauth/authorize/deny', () => {
    it('returns the registered redirect_uri with error=access_denied and state, and no code', async () => {
      const res = await deny({ client_id: 'crowi-cli', redirect_uri: REDIRECT, state: 'xyz' });
      expect(res.status).toBe(200);
      const url = new URL(res.body.redirectUri);
      expect(url.origin + url.pathname).toBe(REDIRECT);
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(url.searchParams.get('state')).toBe('xyz');
      expect(url.searchParams.has('code')).toBe(false);
    });

    it('rejects an unknown client (400 invalid_client)', async () => {
      const res = await deny({ client_id: 'no-such-client', redirect_uri: REDIRECT });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_client');
    });

    it('rejects an unregistered redirect_uri without echoing it (400 invalid_request)', async () => {
      const res = await deny({ client_id: 'crowi-cli', redirect_uri: 'https://evil.example/cb' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
      expect(JSON.stringify(res.body)).not.toContain('evil.example');
    });

    it('round-trips a state containing reserved characters, and omits state when not sent', async () => {
      const state = 'a&b=c d#e/ü';
      const res = await deny({ client_id: 'crowi-cli', redirect_uri: REDIRECT, state });
      expect(res.status).toBe(200);
      expect(new URL(res.body.redirectUri).searchParams.get('state')).toBe(state);

      const noState = await deny({ client_id: 'crowi-cli', redirect_uri: REDIRECT });
      expect(noState.status).toBe(200);
      expect(new URL(noState.body.redirectUri).searchParams.has('state')).toBe(false);
    });

    it('is web-session only (403 for an OAuth bearer, 401 without a bearer)', async () => {
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
      const forbidden = await request(app).post('/api/oauth/authorize/deny').set('Authorization', `Bearer ${oauthToken}`).send({ context: 'any' });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');

      const anon = await request(app).post('/api/oauth/authorize/deny').send({ context: 'any' });
      expect(anon.status).toBe(401);
    });

    it('creates no authorization code', async () => {
      const res = await deny({ client_id: 'crowi-cli', redirect_uri: REDIRECT });
      expect(res.status).toBe(200);
      expect(await Code().countDocuments({ userId: user._id })).toBe(0);
    });
  });

  describe('POST /oauth/authorize', () => {
    it('issues an authorization code with state echoed onto the redirect', async () => {
      await authorizeOk();
    });

    it('rejects an unregistered redirect_uri (400 invalid_request)', async () => {
      const { challenge } = pkce();
      const res = await authorize({
        client_id: 'crowi-cli',
        redirect_uri: 'https://evil.example/cb',
        scope: 'pages:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    });

    it('allows any loopback port (registered loopback host)', async () => {
      const { challenge } = pkce();
      const res = await authorize({
        client_id: 'crowi-cli',
        redirect_uri: 'http://localhost:9999/done',
        scope: 'pages:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(res.status).toBe(200);
    });

    it('rejects a scope outside the client allowed set (400 invalid_scope)', async () => {
      const { challenge } = pkce();
      const res = await authorize({
        client_id: 'crowi-cli',
        redirect_uri: REDIRECT,
        scope: 'admin:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_scope');
    });

    it('rejects an unknown client (400 invalid_client)', async () => {
      const { challenge } = pkce();
      const res = await authorize({
        client_id: 'no-such-client',
        redirect_uri: REDIRECT,
        scope: 'pages:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_client');
    });

    it('is web-session only — an OAuth bearer cannot mint codes (403)', async () => {
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
      const res = await request(app).post('/api/oauth/authorize').set('Authorization', `Bearer ${oauthToken}`).send({ context: 'any' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('requires authentication (401 without bearer)', async () => {
      const res = await request(app).post('/api/oauth/authorize').send({ context: 'any' });
      expect(res.status).toBe(401);
    });
  });

  describe('POST /oauth/token (authorization_code)', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

    it('exchanges a code (+ correct verifier) for an access + refresh token', async () => {
      const { code, verifier } = await authorizeOk();
      const res = await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        client_id: 'crowi-cli',
      });
      expect(res.status).toBe(200);
      expect(res.body.token_type).toBe('Bearer');
      expect(res.body.access_token).toEqual(expect.any(String));
      expect(res.body.refresh_token.startsWith('crowi_rt_')).toBe(true);
      expect(res.body.scope).toBe('pages:read pages:write');
      expect(res.body.expires_in).toBeGreaterThan(0);
    });

    it('accepts an application/x-www-form-urlencoded body', async () => {
      const { code, verifier } = await authorizeOk('pages:read');
      const res = await request(app)
        .post('/api/oauth/token')
        .type('form')
        .send({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(res.status).toBe(200);
      expect(res.body.access_token).toEqual(expect.any(String));
    });

    it('lets the issued access token reach a scoped API (profile:read)', async () => {
      const { code, verifier } = await authorizeOk('profile:read');
      const tokenRes = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      const accessToken = tokenRes.body.access_token;
      // /me requires profile:read; the OAuth token holds it.
      const apiRes = await request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);
      expect(apiRes.status).toBe(200);
      // A token lacking the scope is rejected with 403 INSUFFICIENT_SCOPE.
      const denied = await authorizeOk('pages:read');
      const deniedTokenRes = await token({
        grant_type: 'authorization_code',
        code: denied.code,
        code_verifier: denied.verifier,
        redirect_uri: REDIRECT,
        client_id: 'crowi-cli',
      });
      const deniedApi = await request(app).get('/api/me').set('Authorization', `Bearer ${deniedTokenRes.body.access_token}`);
      expect(deniedApi.status).toBe(403);
    });

    it('rejects a wrong PKCE verifier (400 invalid_grant)', async () => {
      const { code } = await authorizeOk();
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: 'totally-wrong', redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    });

    it('rejects a second exchange of the same code (single-use)', async () => {
      const { code, verifier } = await authorizeOk();
      const first = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(first.status).toBe(200);
      const second = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(second.status).toBe(400);
      expect(second.body.error).toBe('invalid_grant');
    });

    it('rejects an expired code (400 invalid_grant)', async () => {
      const { verifier, challenge } = pkce();
      const { code, codeHash } = Code().generateCode();
      await Code().create({
        codeHash,
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        redirectUri: REDIRECT,
        expiresAt: new Date(Date.now() - 1000),
      });
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    });

    it('rejects a redirect_uri mismatch (400 invalid_grant)', async () => {
      const { code, verifier } = await authorizeOk();
      const res = await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'http://127.0.0.1:1/other',
        client_id: 'crowi-cli',
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
    });
  });

  describe('sign-ins authorized before a password reset', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);
    const exchange = ({ code, verifier }: { code: string; verifier: string }) =>
      token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
    const approveDevice = async () => {
      const started = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      const verified = await request(app)
        .post('/api/oauth/device/verify')
        .set('Authorization', `Bearer ${webToken}`)
        .send({ user_code: started.body.user_code, action: 'approve' });
      expect(verified.status).toBe(200);
      return started.body.device_code as string;
    };
    const poll = (deviceCode: string) => token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: 'crowi-cli' });
    const setAuthVersion = (authVersion: number) => User().updateOne({ _id: user._id }, { $set: { authVersion } });
    const clearAuthVersion = () => User().updateOne({ _id: user._id }, { $unset: { authVersion: '' } });

    afterEach(clearAuthVersion);

    it('refuses an authorization code issued before the reset, and keeps it refused', async () => {
      const issued = await authorizeOk();
      await setAuthVersion(1);

      const res = await exchange(issued);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');

      // The refused code is spent: it stays refused even when the version matches again.
      await clearAuthVersion();
      expect((await exchange(issued)).body.error).toBe('invalid_grant');
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    });

    it('refuses a device code approved before the reset, and keeps it refused', async () => {
      const deviceCode = await approveDevice();
      await setAuthVersion(1);

      const res = await poll(deviceCode);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');

      await clearAuthVersion();
      expect((await poll(deviceCode)).body.error).toBe('expired_token');
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    });

    it('accepts codes authorized after the reset', async () => {
      await setAuthVersion(2);
      const original = webToken;
      const current = await User().findById(user._id);
      webToken = createJwtUtil(crowi).generateTokens(current as UserDocument).accessToken;
      try {
        expect((await exchange(await authorizeOk())).status).toBe(200);
        expect((await poll(await approveDevice())).status).toBe(200);
      } finally {
        webToken = original;
      }
    });

    it('treats a code stored without a version as version 0', async () => {
      const issued = await authorizeOk();
      const deviceCode = await approveDevice();
      await Code().updateMany({ userId: user._id }, { $unset: { authVersion: '' } });
      await Device().updateMany({ userId: user._id }, { $unset: { authVersion: '' } });

      expect((await exchange(issued)).status).toBe(200);
      expect((await poll(deviceCode)).status).toBe(200);
    });
  });

  describe('response caching', () => {
    it.each([
      ['post', '/api/oauth/authorize'],
      ['post', '/api/oauth/authorize/deny'],
      ['post', '/api/oauth/token'],
      ['post', '/api/oauth/device/authorize'],
      ['get', '/api/oauth/device?user_code=ZZZZ-9999'],
      ['post', '/api/oauth/device/verify'],
    ] as const)('marks an error from %s %s as not cacheable', async (method, path) => {
      const res = await request(app)[method](path);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('marks an issued code and an issued token as not cacheable', async () => {
      const { verifier, challenge } = pkce();
      const authorized = await authorize({
        client_id: 'crowi-cli',
        redirect_uri: REDIRECT,
        scope: 'pages:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      expect(authorized.status).toBe(200);
      expect(authorized.headers['cache-control']).toBe('no-store');

      const issued = await request(app)
        .post('/api/oauth/token')
        .send({
          grant_type: 'authorization_code',
          code: new URL(authorized.body.redirectUri).searchParams.get('code'),
          code_verifier: verifier,
          redirect_uri: REDIRECT,
          client_id: 'crowi-cli',
        });
      expect(issued.status).toBe(200);
      expect(issued.headers['cache-control']).toBe('no-store');
    });
  });

  describe('POST /oauth/token (refresh_token)', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

    const getInitialPair = async () => {
      const { code, verifier } = await authorizeOk();
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      return res.body as { access_token: string; refresh_token: string };
    };

    const pairFor = async (scope: string) => {
      const { code, verifier } = await authorizeOk(scope);
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(res.status).toBe(200);
      return res.body as { access_token: string; refresh_token: string; scope: string };
    };

    it('issues an explicit permission scope when it is asked for by name', async () => {
      const pair = await pairFor('pages:read roles:read');
      expect(pair.scope).toBe('pages:read roles:read');
    });

    it('refuses to add an explicit scope on refresh to a token holding only umbrella scopes', async () => {
      const pair = await pairFor('read write');
      const res = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli', scope: 'roles:read' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_scope');
    });

    it('lets a refresh narrow a token to an explicit scope it already holds', async () => {
      const pair = await pairFor('pages:read roles:read');
      const res = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli', scope: 'roles:read' });
      expect(res.status).toBe(200);
      expect(res.body.scope).toBe('roles:read');
    });

    it('rotates the refresh token and revokes the old one', async () => {
      const pair = await getInitialPair();
      const refreshed = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.refresh_token).not.toBe(pair.refresh_token);

      // The old refresh token is now revoked — reusing it fails.
      const reuse = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(reuse.status).toBe(400);
      expect(reuse.body.error).toBe('invalid_grant');
    });

    it('carries the chain-origin authorizedAt unchanged through 2 rotations, and legacy predecessors fall back to createdAt (AC-1)', async () => {
      const pair = await getInitialPair();
      const originHash = Refresh().hashToken(pair.refresh_token);
      const origin = await Refresh().findOne({ tokenHash: originHash });
      expect(origin?.authorizedAt).toBeInstanceOf(Date);

      const r1 = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(r1.status).toBe(200);
      const successor1Hash = Refresh().hashToken(r1.body.refresh_token);
      const successor1 = await Refresh().findOne({ tokenHash: successor1Hash });
      expect(successor1?.authorizedAt?.getTime()).toBe(origin?.authorizedAt?.getTime());

      const r2 = await token({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: 'crowi-cli' });
      expect(r2.status).toBe(200);
      const successor2Hash = Refresh().hashToken(r2.body.refresh_token);
      const successor2 = await Refresh().findOne({ tokenHash: successor2Hash });
      expect(successor2?.authorizedAt?.getTime()).toBe(origin?.authorizedAt?.getTime());

      // Legacy predecessor with no authorizedAt (pre-migration row): the
      // successor must fall back to the predecessor's createdAt.
      await Refresh().updateOne({ tokenHash: successor2Hash }, { $unset: { authorizedAt: '' } });
      const legacyPredecessor = await Refresh().findOne({ tokenHash: successor2Hash });
      expect(legacyPredecessor?.authorizedAt).toBeUndefined();

      const r3 = await token({ grant_type: 'refresh_token', refresh_token: r2.body.refresh_token, client_id: 'crowi-cli' });
      expect(r3.status).toBe(200);
      const successor3Hash = Refresh().hashToken(r3.body.refresh_token);
      const successor3 = await Refresh().findOne({ tokenHash: successor3Hash });
      expect(successor3?.authorizedAt?.getTime()).toBe(legacyPredecessor?.createdAt.getTime());
    });

    it('detects reuse outside the grace window and revokes the whole chain (AC-2)', async () => {
      const pair = await getInitialPair();
      const r1 = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      const newRefresh = r1.body.refresh_token as string;

      // Backdate the rotated-away token's revokedAt past the grace window
      // so the replay below is reuse-detection's normal path, not the §D-2
      // grace suppression.
      const presentedHash = Refresh().hashToken(pair.refresh_token);
      await Refresh().updateOne({ tokenHash: presentedHash }, { revokedAt: new Date(Date.now() - 120_000) });

      // Replay the already-rotated original — reuse detection should fire
      // and revoke the successor too.
      const replay = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(replay.status).toBe(400);

      const successorNowDead = await token({ grant_type: 'refresh_token', refresh_token: newRefresh, client_id: 'crowi-cli' });
      expect(successorNowDead.status).toBe(400);
      expect(successorNowDead.body.error).toBe('invalid_grant');
    });

    it('rejects an unknown grant_type (400)', async () => {
      const res = await token({ grant_type: 'password', username: 'x', password: 'y' });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /oauth/token (refresh_token reuse — grace window, spec §D-2)', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

    const getInitialPair = async () => {
      const { code, verifier } = await authorizeOk();
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      return res.body as { access_token: string; refresh_token: string };
    };

    it('does not revoke the chain when the reuse falls within the grace window — the successor still rotates (AC-1, AC-12)', async () => {
      const pair = await getInitialPair();
      const rotated = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(rotated.status).toBe(200);
      const successor = rotated.body.refresh_token as string;

      // Immediate replay of the just-rotated-away token — well within the
      // default 60s grace window (§D-2).
      const replay = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(replay.status).toBe(400);
      expect(replay.body.error).toBe('invalid_grant');

      // The chain survived the suppressed replay: the successor the winner
      // already holds still rotates successfully. (The CLI-side half of
      // AC-12 — the loser recovering the winner's token — is covered by
      // packages/cli/src/lib/refresh.test.ts.)
      const successorRotate = await token({ grant_type: 'refresh_token', refresh_token: successor, client_id: 'crowi-cli' });
      expect(successorRotate.status).toBe(200);
      expect(successorRotate.body.access_token).toEqual(expect.any(String));
    });

    it('never returns a token body for a suppressed reuse (AC-4)', async () => {
      const pair = await getInitialPair();
      await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });

      const replay = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
      expect(replay.status).toBe(400);
      expect(replay.body.access_token).toBeUndefined();
      expect(replay.body.refresh_token).toBeUndefined();
      expect(replay.body.error).toBe('invalid_grant');
    });

    it('returns an identical response body whether the reuse falls inside or outside the grace window (AC-3)', async () => {
      const insidePair = await getInitialPair();
      const insideRotated = await token({ grant_type: 'refresh_token', refresh_token: insidePair.refresh_token, client_id: 'crowi-cli' });
      expect(insideRotated.status).toBe(200);
      const insideReplay = await token({ grant_type: 'refresh_token', refresh_token: insidePair.refresh_token, client_id: 'crowi-cli' });

      const outsidePair = await getInitialPair();
      const outsideRotated = await token({ grant_type: 'refresh_token', refresh_token: outsidePair.refresh_token, client_id: 'crowi-cli' });
      expect(outsideRotated.status).toBe(200);
      const outsideHash = Refresh().hashToken(outsidePair.refresh_token);
      await Refresh().updateOne({ tokenHash: outsideHash }, { revokedAt: new Date(Date.now() - 120_000) });
      const outsideReplay = await token({ grant_type: 'refresh_token', refresh_token: outsidePair.refresh_token, client_id: 'crowi-cli' });

      expect(insideReplay.status).toBe(outsideReplay.status);
      expect(insideReplay.body).toEqual(outsideReplay.body);
    });

    it('suppresses the chain revocation quietly — the debug log carries only clientId + elapsedMs, never the token / hash / userId (AC-7)', async () => {
      const pair = await getInitialPair();
      await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });

      const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      // `Debug()` instances resolve `.enabled` from a live getter that
      // re-checks `namespaces` on every access, so enabling here — AFTER
      // oauth.ts's own module-scoped debug instance was already created at
      // import time — still takes effect (see util/redis-opts.test.ts for
      // the same pattern).
      const previousNamespaces = Debug.disable();
      Debug.enable(previousNamespaces ? `${previousNamespaces},crowi:hono:handlers:oauth` : 'crowi:hono:handlers:oauth');

      try {
        const replay = await token({ grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: 'crowi-cli' });
        expect(replay.status).toBe(400);

        const lines = stderrSpy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('crowi:hono:handlers:oauth'));
        const suppressionLines = lines.filter((line) => line.includes('suppressed'));
        expect(suppressionLines.length).toBeGreaterThan(0);

        const presentedHash = Refresh().hashToken(pair.refresh_token);
        // Tie the assertion to the complete sanitized shape (clientId +
        // elapsedMs, nothing else) rather than just excluding today's known
        // secrets — a future field added to the log line (IP, a token
        // fragment, ...) fails this even if it happens not to collide with
        // the specific values excluded below.
        const CORE_MESSAGE = /refresh reuse suppressed within grace window: clientId=(\S+) elapsedMs=(\d+)/;
        for (const line of suppressionLines) {
          expect(line).not.toContain(pair.refresh_token);
          expect(line).not.toContain(presentedHash);
          expect(line).not.toContain(String(user._id));

          const match = line.match(CORE_MESSAGE);
          expect(match).not.toBeNull();
          expect(match?.[1]).toBe('crowi-cli');
          // Nothing follows the core message except debug's own "+Nms"
          // timing suffix.
          const rest = line.slice((match?.index ?? 0) + (match?.[0].length ?? 0));
          expect(rest).toMatch(/^(\s+\+\d+(ms|s|m|h|d))?\s*$/);
        }
      } finally {
        Debug.enable(previousNamespaces);
      }
    });

    it('POST /oauth/revoke always revokes the whole chain regardless of the grace window (AC-11)', async () => {
      // Chain of three: A (already revoked, rotated) -> B (already revoked,
      // rotated) -> C (active, never touched before this test). Revoking
      // the *oldest* ancestor (A) and then asserting the *active descendant*
      // (C, which was never itself revoked) becomes unusable is the only
      // way to prove revokeChain actually walked forward through the chain
      // — checking a token that was already revoked by its own rotation
      // would pass even if chain traversal were broken.
      const pairA = await getInitialPair();
      const rotatedToB = await token({ grant_type: 'refresh_token', refresh_token: pairA.refresh_token, client_id: 'crowi-cli' });
      expect(rotatedToB.status).toBe(200);
      const tokenB = rotatedToB.body.refresh_token as string;

      const rotatedToC = await token({ grant_type: 'refresh_token', refresh_token: tokenB, client_id: 'crowi-cli' });
      expect(rotatedToC.status).toBe(200);
      const tokenC = rotatedToC.body.refresh_token as string;

      // §D-2's grace window only applies to the *reuse-detection* branch in
      // /oauth/token, never to the explicit revoke route — revoking the
      // already-rotated ancestor A must still kill the live descendant C.
      const revoke = await request(app).post('/api/oauth/revoke').send({ token: pairA.refresh_token });
      expect(revoke.status).toBe(200);

      const activeDescendantReused = await token({ grant_type: 'refresh_token', refresh_token: tokenC, client_id: 'crowi-cli' });
      expect(activeDescendantReused.status).toBe(400);
      expect(activeDescendantReused.body.error).toBe('invalid_grant');
      expect(activeDescendantReused.body.access_token).toBeUndefined();
    });
  });

  describe('POST /oauth/revoke', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

    it('revokes a refresh token (then it cannot be used)', async () => {
      const { code, verifier } = await authorizeOk();
      const issued = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      const refresh = issued.body.refresh_token;

      const revoke = await request(app).post('/api/oauth/revoke').send({ token: refresh });
      expect(revoke.status).toBe(200);

      const afterRevoke = await token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'crowi-cli' });
      expect(afterRevoke.status).toBe(400);
    });

    it('revokes a PAT (then it 401s at the auth boundary)', async () => {
      const { token: plain, tokenHash } = PAT().generateToken();
      await PAT().create({ tokenHash, userId: user._id, name: 'cli', scopes: ['profile:read'] });
      // PAT authenticates first.
      const before = await request(app).get('/api/me').set('Authorization', `Bearer ${plain}`);
      expect(before.status).toBe(200);

      const revoke = await request(app).post('/api/oauth/revoke').send({ token: plain });
      expect(revoke.status).toBe(200);

      const after = await request(app).get('/api/me').set('Authorization', `Bearer ${plain}`);
      expect(after.status).toBe(401);
    });

    it('returns 200 for an unknown token (RFC 7009)', async () => {
      const res = await request(app).post('/api/oauth/revoke').send({ token: 'crowi_rt_unknown' });
      expect(res.status).toBe(200);
      const noToken = await request(app).post('/api/oauth/revoke').send({});
      expect(noToken.status).toBe(200);
    });
  });

  describe('refresh-token families', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);
    const refreshWith = (refresh_token: string) => token({ grant_type: 'refresh_token', refresh_token, client_id: 'crowi-cli' });
    const rowOf = (plain: string) => Refresh().findOne({ tokenHash: Refresh().hashToken(plain) });

    const getInitialPair = async () => {
      const { code, verifier } = await authorizeOk();
      const res = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(res.status).toBe(200);
      return res.body as { access_token: string; refresh_token: string };
    };

    const rawLegacy = async (extra: Record<string, unknown> = {}) => {
      const { token: plain, tokenHash } = Refresh().generateToken();
      await Refresh().collection.insertOne({
        tokenHash,
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(),
        revokedAt: null,
        rotatedTo: null,
        ...extra,
      });
      return { plain, tokenHash };
    };

    it('mints a UUID family on authorization_code and inherits it through rotation and forks', async () => {
      const pair = await getInitialPair();
      const origin = await rowOf(pair.refresh_token);
      expect(origin?.familyId).toMatch(/^[0-9a-f-]{36}$/);

      const r1 = await refreshWith(pair.refresh_token);
      expect(r1.status).toBe(200);
      expect((await rowOf(r1.body.refresh_token))?.familyId).toBe(origin?.familyId);
      const r2 = await refreshWith(r1.body.refresh_token);
      expect((await rowOf(r2.body.refresh_token))?.familyId).toBe(origin?.familyId);

      const second = await getInitialPair();
      expect((await rowOf(second.refresh_token))?.familyId).not.toBe(origin?.familyId);
    });

    it('mints a UUID family on the device_code grant', async () => {
      const start = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      expect(start.status).toBe(200);
      await request(app)
        .post('/api/oauth/device/verify')
        .set('Authorization', `Bearer ${webToken}`)
        .send({ user_code: start.body.user_code, action: 'approve' });
      await Device().updateOne({ clientId: 'crowi-cli' }, { $set: { lastPolledAt: null } });
      const res = await token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: start.body.device_code, client_id: 'crowi-cli' });
      expect(res.status).toBe(200);
      expect((await rowOf(res.body.refresh_token))?.familyId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('keeps rotatedTo only on rows that are also revoked', async () => {
      const pair = await getInitialPair();
      const r1 = await refreshWith(pair.refresh_token);
      const origin = await rowOf(pair.refresh_token);
      expect(origin?.rotatedTo).toBe(Refresh().hashToken(r1.body.refresh_token));
      expect(origin?.revokedAt).not.toBeNull();
      const tip = await rowOf(r1.body.refresh_token);
      expect(tip?.rotatedTo).toBeNull();
      expect(tip?.revokedAt).toBeNull();
    });

    it('revokes an unlinked fork when reuse is detected', async () => {
      const pair = await getInitialPair();
      const origin = await rowOf(pair.refresh_token);
      const r1 = await refreshWith(pair.refresh_token);
      // A fork that never got linked into rotatedTo.
      const fork = await Refresh().create({
        tokenHash: Refresh().hashToken('crowi_rt_fork'),
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: origin?.familyId,
      });
      await Refresh().updateOne({ _id: origin?._id }, { revokedAt: new Date(Date.now() - 120_000) });

      const replay = await refreshWith(pair.refresh_token);
      expect(replay.status).toBe(400);
      expect((await Refresh().findById(fork._id))?.revokedAt).not.toBeNull();
      expect((await refreshWith(r1.body.refresh_token)).status).toBe(400);
    });

    it('POST /oauth/revoke revokes the family, including an unlinked fork, and unknown/family-less tokens still 200', async () => {
      const pair = await getInitialPair();
      const origin = await rowOf(pair.refresh_token);
      const r1 = await refreshWith(pair.refresh_token);
      const fork = await Refresh().create({
        tokenHash: Refresh().hashToken('crowi_rt_fork2'),
        clientId: 'crowi-cli',
        userId: user._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: origin?.familyId,
      });

      const revoke = await request(app).post('/api/oauth/revoke').send({ token: r1.body.refresh_token });
      expect(revoke.status).toBe(200);
      expect((await Refresh().findById(fork._id))?.revokedAt).not.toBeNull();
      expect((await refreshWith(r1.body.refresh_token)).status).toBe(400);

      const legacy = await rawLegacy();
      const legacyRevoke = await request(app).post('/api/oauth/revoke').send({ token: legacy.plain });
      expect(legacyRevoke.status).toBe(200);
      expect(legacyRevoke.body).toEqual({});
      expect((await Refresh().collection.findOne({ tokenHash: legacy.tokenHash }))?.revokedAt).toBeNull();
    });

    it('a reuse inside the grace window does not unlock a revoked family', async () => {
      const pair = await getInitialPair();
      const r1 = await refreshWith(pair.refresh_token);
      const origin = await rowOf(pair.refresh_token);
      await crowi.model('OAuthTokenFamilyRevocation').markRevoked(origin?.familyId as string, user._id, new Date());

      const replay = await refreshWith(pair.refresh_token);
      expect(replay.status).toBe(400);
      expect(replay.body.error).toBe('invalid_grant');
      const successor = await refreshWith(r1.body.refresh_token);
      expect(successor.status).toBe(400);
      expect(successor.body.error).toBe('invalid_grant');
    });

    describe('family-less rows (AC-7)', () => {
      suspendTtlIndex('OAuthRefreshToken');

      it.each([
        ['missing', {}],
        ['null', { familyId: null }],
        ['empty', { familyId: '' }],
      ])('rejects a %s-family refresh, revokes the row, creates no successor, invents no family', async (_label, extra) => {
        const legacy = await rawLegacy(extra);
        const before = await Refresh().countDocuments({ userId: user._id });

        const res = await refreshWith(legacy.plain);
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(res.body.refresh_token).toBeUndefined();
        const after = await Refresh().collection.findOne({ tokenHash: legacy.tokenHash });
        expect(after?.revokedAt).toBeInstanceOf(Date);
        expect(after?.familyId ?? null).toBe('familyId' in extra ? (extra as { familyId: string | null }).familyId : null);
        expect(await Refresh().countDocuments({ userId: user._id })).toBe(before);
      });

      it('revokes an expired unrevoked legacy row seen through the known-row branch, and keeps an already revoked date', async () => {
        const expired = await rawLegacy({ expiresAt: new Date(Date.now() - 1000) });
        const res = await refreshWith(expired.plain);
        expect(res.status).toBe(400);
        expect((await Refresh().collection.findOne({ tokenHash: expired.tokenHash }))?.revokedAt).toBeInstanceOf(Date);

        const earlier = new Date('2026-01-01T00:00:00Z');
        const revoked = await rawLegacy({ revokedAt: earlier });
        const again = await refreshWith(revoked.plain);
        expect(again.status).toBe(400);
        expect(again.body.error).toBe('invalid_grant');
        expect(((await Refresh().collection.findOne({ tokenHash: revoked.tokenHash }))?.revokedAt as Date).getTime()).toBe(earlier.getTime());
      });
    });

    describe('post-insert family check (F-3)', () => {
      it('rejects with invalid_grant and no token when the family was revoked after the entry check', async () => {
        const pair = await getInitialPair();
        const origin = await rowOf(pair.refresh_token);
        const Rev = crowi.model('OAuthTokenFamilyRevocation');
        const original = Rev.isRevoked.bind(Rev);
        let calls = 0;
        const spy = jest.spyOn(Rev, 'isRevoked').mockImplementation(async (familyId, userId) => {
          calls += 1;
          if (calls === 2) await Rev.markRevoked(familyId, userId, new Date());
          return original(familyId, userId);
        });
        let res: request.Response;
        try {
          res = await refreshWith(pair.refresh_token);
        } finally {
          spy.mockRestore();
        }
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(res.body.refresh_token).toBeUndefined();
        expect(res.body.access_token).toBeUndefined();
        const rows = await Refresh().find({ userId: user._id, familyId: origin?.familyId });
        expect(rows.filter((r) => r.revokedAt == null)).toHaveLength(1);
        expect(rows.find((r) => r.revokedAt == null)?.tokenHash).toBe(origin?.tokenHash);
      });

      it('returns no pair when the post-insert record read fails', async () => {
        const pair = await getInitialPair();
        const Rev = crowi.model('OAuthTokenFamilyRevocation');
        const original = Rev.isRevoked.bind(Rev);
        let calls = 0;
        const spy = jest.spyOn(Rev, 'isRevoked').mockImplementation(async (familyId, userId) => {
          calls += 1;
          if (calls === 2) throw new Error('injected read failure');
          return original(familyId, userId);
        });
        let res: request.Response;
        try {
          res = await refreshWith(pair.refresh_token);
        } finally {
          spy.mockRestore();
        }
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_request');
        expect(res.body.refresh_token).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain('injected');
      });

      it('returns no pair when the cleanup of a revoked-family successor fails, and F-2 still refuses that row', async () => {
        const pair = await getInitialPair();
        const origin = await rowOf(pair.refresh_token);
        const Rev = crowi.model('OAuthTokenFamilyRevocation');
        const original = Rev.isRevoked.bind(Rev);
        let calls = 0;
        const revSpy = jest.spyOn(Rev, 'isRevoked').mockImplementation(async (familyId, userId) => {
          calls += 1;
          if (calls === 2) await Rev.markRevoked(familyId, userId, new Date());
          return original(familyId, userId);
        });
        const updateSpy = jest.spyOn(Refresh(), 'updateOne').mockRejectedValueOnce(new Error('injected cleanup') as never);
        let res: request.Response;
        try {
          res = await refreshWith(pair.refresh_token);
        } finally {
          revSpy.mockRestore();
          updateSpy.mockRestore();
        }
        expect(res.status).toBe(400);
        expect(res.body.refresh_token).toBeUndefined();
        const orphan = await Refresh().findOne({ userId: user._id, familyId: origin?.familyId, revokedAt: null, tokenHash: { $ne: origin?.tokenHash } });
        expect(orphan).not.toBeNull();
        expect(await Refresh().findActiveByHash(orphan?.tokenHash as string)).toBeNull();
      });
    });

    it('does not put tokens, hashes or raw error messages in the debug log of a failing token request', async () => {
      const pair = await getInitialPair();
      const lines: string[] = [];
      const Rev = crowi.model('OAuthTokenFamilyRevocation');
      const spy = jest.spyOn(Rev, 'isRevoked').mockRejectedValue(new Error(`secret-${pair.refresh_token}`));
      const log = Debug.log;
      Debug.log = (...args: unknown[]) => {
        lines.push(args.join(' '));
      };
      Debug.enable('crowi:hono:handlers:oauth');
      try {
        await refreshWith(pair.refresh_token);
      } finally {
        Debug.disable();
        Debug.log = log;
        spy.mockRestore();
      }
      expect(lines.some((l) => l.includes('token failed'))).toBe(true);
      expect(lines.join('\n')).not.toContain(pair.refresh_token);
      expect(lines.join('\n')).not.toContain('secret-');
    });
  });

  const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

  describe('Device Authorization Grant (RFC 8628)', () => {
    const deviceAuthorize = (body: Record<string, unknown>) => request(app).post('/api/oauth/device/authorize').send(body);
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);
    const deviceVerify = (body: Record<string, unknown>, bearer = webToken) =>
      request(app).post('/api/oauth/device/verify').set('Authorization', `Bearer ${bearer}`).send(body);

    const startDevice = async (scope = 'pages:read pages:write') => {
      const res = await deviceAuthorize({ client_id: 'crowi-cli', scope });
      expect(res.status).toBe(200);
      return res.body as {
        device_code: string;
        user_code: string;
        verification_uri: string;
        verification_uri_complete: string;
        expires_in: number;
        interval: number;
      };
    };

    it('issues a device_code + user_code with verification URIs', async () => {
      const body = await startDevice();
      expect(body.device_code).toEqual(expect.any(String));
      expect(body.user_code).toMatch(/^[BCDFGHJKMNPQRSTVWXZ]{4}-[0-9]{4}$/);
      expect(body.verification_uri).toContain('/oauth/device');
      expect(body.verification_uri_complete).toContain(`user_code=${encodeURIComponent(body.user_code)}`);
      expect(body.interval).toBe(5);
      expect(body.expires_in).toBeGreaterThan(0);
    });

    it('accepts an application/x-www-form-urlencoded body', async () => {
      const res = await request(app).post('/api/oauth/device/authorize').type('form').send({ client_id: 'crowi-cli', scope: 'pages:read pages:write' });
      expect(res.status).toBe(200);
      expect(res.body.device_code).toEqual(expect.any(String));

      const pending = await request(app)
        .post('/api/oauth/token')
        .type('form')
        .send({ grant_type: DEVICE_GRANT, device_code: res.body.device_code, client_id: 'crowi-cli' });
      expect(pending.body.error).toBe('authorization_pending');
    });

    it('answers invalid_request when a form body lacks a required parameter', async () => {
      const res = await request(app).post('/api/oauth/device/authorize').type('form').send({ client_id: 'crowi-cli' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    });

    it('rejects a scope outside the client allowed set (400 invalid_scope)', async () => {
      const res = await deviceAuthorize({ client_id: 'crowi-cli', scope: 'admin:read' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_scope');
    });

    it('rejects an unknown client (400 invalid_client)', async () => {
      const res = await deviceAuthorize({ client_id: 'no-such', scope: 'pages:read' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_client');
    });

    it('end-to-end: pending → authorization_pending, approve → tokens → scoped API works', async () => {
      const dev = await startDevice('profile:read');

      // Before approval the poll returns authorization_pending.
      const pending = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(pending.status).toBe(400);
      expect(pending.body.error).toBe('authorization_pending');

      // GET /oauth/device surfaces the requesting client + scopes.
      const info = await request(app).get('/api/oauth/device').query({ user_code: dev.user_code });
      expect(info.status).toBe(200);
      expect(info.body.client_id).toBe('crowi-cli');
      expect(info.body.scopes).toEqual(['profile:read']);

      // Approve from the web session.
      const verify = await deviceVerify({ user_code: dev.user_code, action: 'approve' });
      expect(verify.status).toBe(200);
      expect(verify.body.status).toBe('approved');

      // Force lastPolledAt back so the next poll is not slow_down-throttled.
      await Device().updateOne({ userCode: dev.user_code }, { lastPolledAt: new Date(Date.now() - 10_000) });

      const issued = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(issued.status).toBe(200);
      expect(issued.body.token_type).toBe('Bearer');
      expect(issued.body.refresh_token.startsWith('crowi_rt_')).toBe(true);
      expect(issued.body.scope).toBe('profile:read');

      // The issued access token reaches a profile:read-scoped API.
      const api = await request(app).get('/api/me').set('Authorization', `Bearer ${issued.body.access_token}`);
      expect(api.status).toBe(200);

      // Single-use: a second exchange of the same (now consumed) device_code fails.
      const second = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(second.status).toBe(400);
    });

    it('returns slow_down when polled faster than the interval', async () => {
      const dev = await startDevice('pages:read');
      const first = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(first.body.error).toBe('authorization_pending');
      // Immediate re-poll (< interval) → slow_down.
      const second = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(second.status).toBe(400);
      expect(second.body.error).toBe('slow_down');
    });

    it('returns access_denied after the user denies', async () => {
      const dev = await startDevice('pages:read');
      const verify = await deviceVerify({ user_code: dev.user_code, action: 'deny' });
      expect(verify.status).toBe(200);
      expect(verify.body.status).toBe('denied');

      const res = await token({ grant_type: DEVICE_GRANT, device_code: dev.device_code, client_id: 'crowi-cli' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('access_denied');
    });

    it('returns expired_token for an expired device_code', async () => {
      const { deviceCode, deviceCodeHash } = Device().generateDeviceCode();
      await Device().create({
        deviceCodeHash,
        userCode: 'ZZZZ-0000',
        clientId: 'crowi-cli',
        requestedScopes: ['pages:read'],
        status: 'approved',
        userId: user._id,
        grantedScopes: ['pages:read'],
        expiresAt: new Date(Date.now() - 1000),
        interval: 5,
      });
      const res = await token({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: 'crowi-cli' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('expired_token');
    });

    it('matches a normalized user_code (lower-case, no dash)', async () => {
      const dev = await startDevice('pages:read');
      const verify = await deviceVerify({ user_code: dev.user_code.replace('-', '').toLowerCase(), action: 'approve' });
      expect(verify.status).toBe(200);
      expect(verify.body.status).toBe('approved');
    });

    it('GET /oauth/device 404s for an unknown user_code', async () => {
      const res = await request(app).get('/api/oauth/device').query({ user_code: 'ZZZZ-9999' });
      expect(res.status).toBe(404);
    });

    it('device/verify is web-session only — an OAuth bearer is rejected (403)', async () => {
      const dev = await startDevice('pages:read');
      const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user, scopes: ['pages:read'], clientId: 'crowi-cli' });
      const res = await deviceVerify({ user_code: dev.user_code, action: 'approve' }, oauthToken);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('device/verify requires authentication (401 without bearer)', async () => {
      const dev = await startDevice('pages:read');
      const res = await request(app).post('/api/oauth/device/verify').send({ user_code: dev.user_code, action: 'approve' });
      expect(res.status).toBe(401);
    });
  });

  describe('API credential version', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);
    const setVersion = (version: number) => User().updateOne({ _id: user._id }, { $set: { apiCredentialVersion: version } });
    const acvOf = (accessToken: string) => (jwt.decode(accessToken) as jwt.JwtPayload).acv;
    const rowOf = (plain: string) => Refresh().findOne({ tokenHash: Refresh().hashToken(plain) });
    const exchange = ({ code, verifier }: { code: string; verifier: string }) =>
      token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
    const refreshWith = (refresh_token: string) => token({ grant_type: 'refresh_token', refresh_token, client_id: 'crowi-cli' });
    const approvedDevice = async () => {
      const started = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      const verified = await request(app)
        .post('/api/oauth/device/verify')
        .set('Authorization', `Bearer ${webToken}`)
        .send({ user_code: started.body.user_code, action: 'approve' });
      expect(verified.status).toBe(200);
      return started.body as { device_code: string; user_code: string };
    };
    const poll = (device_code: string) => token({ grant_type: DEVICE_GRANT, device_code, client_id: 'crowi-cli' });

    afterEach(async () => {
      await setVersion(1);
    });

    it('carries the version from the authorization code into the access token, the refresh row and its successor', async () => {
      await setVersion(3);
      const code = await authorizeOk();
      expect((await Code().findOne({ userId: user._id }))?.apiCredentialVersion).toBe(3);

      const issued = await exchange(code);
      expect(issued.status).toBe(200);
      expect(acvOf(issued.body.access_token)).toBe(3);
      expect((await rowOf(issued.body.refresh_token))?.apiCredentialVersion).toBe(3);

      const rotated = await refreshWith(issued.body.refresh_token);
      expect(rotated.status).toBe(200);
      expect(acvOf(rotated.body.access_token)).toBe(3);
      expect((await rowOf(rotated.body.refresh_token))?.apiCredentialVersion).toBe(3);
    });

    it('keeps a refresh row without the field working while the user is at version 1', async () => {
      const issued = await exchange(await authorizeOk());
      await Refresh().collection.updateMany({ userId: user._id }, { $unset: { apiCredentialVersion: '' } });

      const res = await refreshWith(issued.body.refresh_token);
      expect(res.status).toBe(200);
      expect(acvOf(res.body.access_token)).toBe(1);
    });

    it('refuses to exchange a code issued before the version was raised', async () => {
      const code = await authorizeOk();
      await setVersion(2);

      const res = await exchange(code);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    });

    it('refuses a refresh after the version was raised, without rotating the presented row', async () => {
      const issued = await exchange(await authorizeOk());
      await setVersion(2);

      const res = await refreshWith(issued.body.refresh_token);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
      const row = await rowOf(issued.body.refresh_token);
      expect([row?.revokedAt ?? null, row?.rotatedTo ?? null]).toEqual([null, null]);
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(1);
    });

    it('stamps the version on approval and carries it into the tokens', async () => {
      await setVersion(4);
      const device = await approvedDevice();
      expect((await Device().findOne({ userCode: device.user_code }))?.apiCredentialVersion).toBe(4);

      const issued = await poll(device.device_code);
      expect(issued.status).toBe(200);
      expect(acvOf(issued.body.access_token)).toBe(4);
      expect((await rowOf(issued.body.refresh_token))?.apiCredentialVersion).toBe(4);
    });

    it('refuses the poll when the version was raised after approval', async () => {
      const device = await approvedDevice();
      await setVersion(2);

      const res = await poll(device.device_code);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    });
  });

  describe('GET /.well-known/oauth-authorization-server', () => {
    it('returns RFC 8414 discovery metadata (incl. device grant)', async () => {
      const res = await request(app).get('/api/.well-known/oauth-authorization-server');
      expect(res.status).toBe(200);
      expect(res.body.issuer).toEqual(expect.any(String));
      expect(res.body.token_endpoint).toContain('/api/oauth/token');
      expect(res.body.revocation_endpoint).toContain('/api/oauth/revoke');
      expect(res.body.authorization_endpoint).toContain('/oauth/authorize');
      expect(res.body.device_authorization_endpoint).toContain('/api/oauth/device/authorize');
      expect(res.body.code_challenge_methods_supported).toEqual(['S256']);
      expect(res.body.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token', DEVICE_GRANT]));
      expect(res.body.response_types_supported).toEqual(['code']);
      expect(res.body.scopes_supported).toEqual(expect.arrayContaining(['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write']));
      expect(res.body.scopes_supported).not.toContain('admin:read');
      expect(res.body.token_endpoint_auth_methods_supported).toContain('none');
      expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
      expect(res.body).not.toHaveProperty('client_id_metadata_document_supported');
      expect(res.body).not.toHaveProperty('registration_endpoint');
    });

    it('pins every URL to CLIENT_URL and ignores a forged Host header', async () => {
      // RFC-0010: the discovery / device URLs must come from the trusted
      // CLIENT_URL origin (crowi.getBaseUrl()), never the request Host. A
      // forged Host must not leak into issuer / endpoints, otherwise a client
      // could be steered to an attacker origin.
      const env = crowi.getEnv() as { CLIENT_URL?: string };
      const prev = env.CLIENT_URL;
      env.CLIENT_URL = 'https://wiki.example.com/';
      try {
        const res = await request(app)
          .get('/api/.well-known/oauth-authorization-server')
          .set('Host', 'evil.example.com')
          .set('X-Forwarded-Host', 'evil.example.com')
          .set('X-Forwarded-Proto', 'https');
        expect(res.status).toBe(200);
        // Trailing slash trimmed; built from CLIENT_URL, not the Host header.
        expect(res.body.issuer).toBe('https://wiki.example.com');
        expect(res.body.authorization_endpoint).toBe('https://wiki.example.com/oauth/authorize');
        expect(res.body.token_endpoint).toBe('https://wiki.example.com/api/oauth/token');
        expect(res.body.device_authorization_endpoint).toBe('https://wiki.example.com/api/oauth/device/authorize');
        expect(JSON.stringify(res.body)).not.toContain('evil.example.com');
      } finally {
        env.CLIENT_URL = prev;
      }
    });
  });

  describe('GET /.well-known/oauth-protected-resource', () => {
    const ROOT = '/api/.well-known/oauth-protected-resource';
    // `/api/.well-known/...` is stripped to the origin-root path the front proxy forwards.
    const SUFFIXED = `${ROOT}/api/mcp`;
    const get = (path: string) => request(app).get(path).set('Host', 'evil.example.com').set('X-Forwarded-Host', 'evil.example.com');

    it('serves the same protected resource metadata at the root and the MCP path', async () => {
      const issuer = (await request(app).get('/api/.well-known/oauth-authorization-server')).body.issuer;
      const root = await get(ROOT);
      const suffixed = await get(SUFFIXED);
      expect(root.status).toBe(200);
      expect(suffixed.status).toBe(200);
      expect(root.body).toEqual({
        resource: buildMcpResource(crowi),
        authorization_servers: [issuer],
        scopes_supported: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'],
        bearer_methods_supported: ['header'],
        resource_name: 'Crowi MCP',
      });
      expect(suffixed.body).toEqual(root.body);
      expect(root.body.resource.endsWith('/')).toBe(false);
      expect(JSON.stringify([root.body, suffixed.body])).not.toContain('evil.example.com');
      expect((await get(`${ROOT}/api/other`)).status).toBe(404);
      expect((await get(`${ROOT}/`)).status).toBe(404);
    });

    it('hides the protected resource metadata when the MCP resource cannot be built', async () => {
      const env = crowi.getEnv() as { CLIENT_URL?: string };
      const previousUrl = env.CLIENT_URL;
      const previousNodeEnv = crowi.node_env;
      const { token: pat, tokenHash } = PAT().generateToken();
      await PAT().create({ tokenHash, userId: user._id, name: 'no-client-url', scopes: ['pages:read'] });
      const mcp = () => request(app).post('/api/mcp').set('Accept', 'application/json, text/event-stream');
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      delete env.CLIENT_URL;
      crowi.node_env = 'production';
      try {
        expect((await request(app).get(ROOT)).status).toBe(404);
        expect((await request(app).get(SUFFIXED)).status).toBe(404);
        const anonymous = await mcp().send(rpc);
        expect(anonymous.status).toBe(401);
        expect(anonymous.headers['www-authenticate']).toBe('Bearer scope="pages:read pages:write attachments:write feeds:read feeds:write"');
        const rejected = await mcp().set('Authorization', 'Bearer nope').send(rpc);
        expect(rejected.headers['www-authenticate']).toBe(
          'Bearer scope="pages:read pages:write attachments:write feeds:read feeds:write", error="invalid_token", error_description="The access token is invalid"',
        );
        expect((await mcp().set('Authorization', `Bearer ${pat}`).send(rpc)).status).toBe(200);
      } finally {
        env.CLIENT_URL = previousUrl;
        crowi.node_env = previousNodeEnv;
      }
    });
  });

  describe('authorization response issuer (RFC 9207)', () => {
    it('adds iss to the success and denial redirects', async () => {
      const issuer = (await request(app).get('/api/.well-known/oauth-authorization-server')).body.issuer;
      const { challenge } = pkce();
      const body = { client_id: 'crowi-cli', redirect_uri: REDIRECT, scope: 'pages:read', code_challenge: challenge, code_challenge_method: 'S256' };
      const granted = await authorize(body);
      expect(new URL(granted.body.redirectUri).searchParams.get('iss')).toBe(issuer);
      const denied = await deny({ client_id: 'crowi-cli', redirect_uri: REDIRECT, state: 'xyz' });
      expect(new URL(denied.body.redirectUri).searchParams.get('iss')).toBe(issuer);

      const unregistered = await authorize({ ...body, redirect_uri: 'https://evil.example/cb' });
      expect(unregistered.status).toBe(400);
      expect(unregistered.body).not.toHaveProperty('redirectUri');
    });
  });

  describe('crowi-ios trusted first-party client (RFC-0016 Phase 0)', () => {
    const IOS_REDIRECT = 'crowi-ios://callback';

    const authorizeIos = (overrides: Record<string, unknown> = {}) =>
      authorize({
        client_id: 'crowi-ios',
        redirect_uri: IOS_REDIRECT,
        scope: 'pages:read pages:write',
        ...overrides,
      });

    it('issues an authorization code for the exact-match custom-scheme redirect_uri, with state round-tripped', async () => {
      const { challenge } = pkce();
      const res = await authorizeIos({ code_challenge: challenge, code_challenge_method: 'S256', state: 'ios-state' });
      expect(res.status).toBe(200);
      const url = new URL(res.body.redirectUri);
      expect(url.protocol).toBe('crowi-ios:');
      expect(url.searchParams.get('code')).toBeTruthy();
      expect(url.searchParams.get('state')).toBe('ios-state');
    });

    it('is reported as trusted by the authorization context', async () => {
      const { res } = await createAuthorizeContext(app, webToken, {
        client_id: 'crowi-ios',
        redirect_uri: IOS_REDIRECT,
        scope: 'pages:read pages:write',
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256',
      });
      expect(res.body.client).toMatchObject({ trusted: true, external: false });
      expect(res.body.redirectTarget).toBe('crowi-ios:');
    });

    it('rejects a redirect_uri that only partially matches the registered custom scheme (400 invalid_request)', async () => {
      const { challenge } = pkce();
      const res = await authorizeIos({ redirect_uri: `${IOS_REDIRECT}/extra`, code_challenge: challenge, code_challenge_method: 'S256' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_request');
    });

    it('end-to-end: authorize -> token exchange succeeds with PKCE S256 for the crowi-ios custom scheme', async () => {
      const { verifier, challenge } = pkce();
      const auth = await authorizeIos({ code_challenge: challenge, code_challenge_method: 'S256', state: 'roundtrip' });
      expect(auth.status).toBe(200);
      const url = new URL(auth.body.redirectUri);
      expect(url.searchParams.get('state')).toBe('roundtrip');
      const code = url.searchParams.get('code') as string;
      expect(code).toBeTruthy();

      const tokenRes = await request(app)
        .post('/api/oauth/token')
        .send({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: IOS_REDIRECT, client_id: 'crowi-ios' });
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.body.token_type).toBe('Bearer');
      expect(tokenRes.body.access_token).toEqual(expect.any(String));
      expect(tokenRes.body.refresh_token.startsWith('crowi_rt_')).toBe(true);
      expect(tokenRes.body.scope).toBe('pages:read pages:write');
    });

    it('rejects a wrong PKCE verifier for the crowi-ios exchange (400 invalid_grant) — scheme ownership is not the code defense', async () => {
      const { challenge } = pkce();
      const auth = await authorizeIos({ code_challenge: challenge, code_challenge_method: 'S256' });
      const url = new URL(auth.body.redirectUri);
      const code = url.searchParams.get('code') as string;

      const tokenRes = await request(app)
        .post('/api/oauth/token')
        .send({ grant_type: 'authorization_code', code, code_verifier: 'totally-wrong', redirect_uri: IOS_REDIRECT, client_id: 'crowi-ios' });
      expect(tokenRes.status).toBe(400);
      expect(tokenRes.body.error).toBe('invalid_grant');
    });
  });

  describe('with two-factor enabled', () => {
    const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

    beforeEach(async () => {
      await enrollTotpForTest(crowi, user._id);
    });

    afterAll(async () => {
      await User().collection.updateOne({ _id: user._id }, { $unset: { mfa: '' } });
    });

    it('exchanges an authorization code and refreshes without a second-factor prompt', async () => {
      const { code, verifier } = await authorizeOk('pages:read');
      const issued = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'crowi-cli' });
      expect(issued.status).toBe(200);
      expect(issued.body.access_token).toEqual(expect.any(String));

      const refreshed = await token({ grant_type: 'refresh_token', refresh_token: issued.body.refresh_token, client_id: 'crowi-cli' });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.access_token).toEqual(expect.any(String));
    });

    it('issues tokens to an approved device poll without a second-factor prompt', async () => {
      const dev = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      await request(app).post('/api/oauth/device/verify').set('Authorization', `Bearer ${webToken}`).send({ user_code: dev.body.user_code, action: 'approve' });

      const issued = await token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: dev.body.device_code, client_id: 'crowi-cli' });
      expect(issued.status).toBe(200);
      expect(issued.body.access_token).toEqual(expect.any(String));
    });
  });
});
