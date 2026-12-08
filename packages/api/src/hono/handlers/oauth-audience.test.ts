import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';
import type { UserDocument } from 'src/models/user';
import { app, crowi } from 'src/test/setup';
import { createJwtUtil } from 'src/util/jwt';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import { authorizeThroughContext } from 'src/test/oauth-authorize-helpers';
import request from 'supertest';

/**
 * RFC-0022 §15.1 (issuance half) — `resource` binding across authorize, code
 * exchange, refresh and device, plus replay detection of consumed codes.
 * Kept apart from `oauth.test.ts` so neither file grows past a balanced jest
 * shard unit.
 */

const ISSUER = 'https://wiki.example.com';
const MCP = `${ISSUER}/api/mcp`;
const REDIRECT = 'http://127.0.0.1:51234/callback';
const EMAIL = 'oauth-audience-user@example.com';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

describe('OAuth resource binding (/api/oauth)', () => {
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const Revocation = () => crowi.model('OAuthTokenFamilyRevocation');
  const Device = () => crowi.model('OAuthDeviceCode');

  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let user: UserDocument;
  let webToken: string;

  beforeAll(async () => {
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    env.CLIENT_URL = ISSUER;
    const User = crowi.model('User');
    await User.deleteMany({ $or: [{ email: EMAIL }, { username: 'oauth-audience' }] });
    user = await new Promise<UserDocument>((resolve, reject) => {
      User.createUserByEmailAndPassword('OAuth Audience', 'oauth-audience', EMAIL, 'Password!1', 'en', async (err, u) => {
        if (err) return reject(err);
        u.status = User.STATUS_ACTIVE;
        await u.save();
        resolve(u);
      });
    });
    webToken = createJwtUtil(crowi).generateTokens(user).accessToken;
  });

  afterAll(async () => {
    env.CLIENT_URL = originalClientUrl;
    await crowi.model('User').deleteMany({ email: EMAIL });
    await cleanup();
  });

  const cleanup = async () => {
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await Revocation().deleteMany({ userId: user._id });
    await Device().deleteMany({ clientId: 'crowi-cli' });
  };

  beforeEach(cleanup);

  const authorize = (params: Record<string, unknown>) => authorizeThroughContext(app, webToken, params);
  const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

  const authorizeCode = async (extra: Record<string, unknown> = {}, scope = 'pages:read pages:write') => {
    const { verifier, challenge } = pkce();
    const res = await authorize({
      client_id: 'crowi-cli',
      redirect_uri: REDIRECT,
      scope,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...extra,
    });
    expect(res.status).toBe(200);
    const code = new URL(res.body.redirectUri).searchParams.get('code') as string;
    return { code, verifier };
  };

  const exchangeBody = (c: { code: string; verifier: string }, extra: Record<string, unknown> = {}) => ({
    grant_type: 'authorization_code',
    code: c.code,
    code_verifier: c.verifier,
    redirect_uri: REDIRECT,
    client_id: 'crowi-cli',
    ...extra,
  });

  const refreshBody = (refreshToken: string, extra: Record<string, unknown> = {}) => ({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: 'crowi-cli',
    ...extra,
  });

  const claims = (accessToken: string) => jwt.verify(accessToken, resolveSignedTokenSecret(), { issuer: ISSUER, audience: MCP }) as jwt.JwtPayload;

  describe('authorize (AC-4)', () => {
    it('stores the canonical resource on the code row, and none when omitted; no family yet', async () => {
      const bound = await authorizeCode({ resource: 'HTTPS://Wiki.Example.COM/api/mcp' });
      const row = await Code().findOne({ codeHash: Code().hashCode(bound.code) });
      expect(row?.resource).toBe(MCP);
      expect(row?.familyId).toBeUndefined();

      const plain = await authorizeCode();
      const plainRow = await Code().findOne({ codeHash: Code().hashCode(plain.code) });
      expect(plainRow?.resource).toBeUndefined();
      expect(plainRow?.familyId).toBeUndefined();
    });

    it('rejects an invalid resource with invalid_target and creates no code; invalid_client / invalid_scope win', async () => {
      const { challenge } = pkce();
      const base = { redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' };
      const bad = await authorize({ ...base, client_id: 'crowi-cli', scope: 'pages:read', resource: 'https://evil.example.com/api/mcp' });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('invalid_target');
      expect(JSON.stringify(bad.body)).not.toContain('evil.example.com');
      expect(await Code().countDocuments({ userId: user._id })).toBe(0);

      const client = await authorize({ ...base, client_id: 'no-such-client', scope: 'pages:read', resource: 'https://evil.example.com/api/mcp' });
      expect(client.body.error).toBe('invalid_client');
      const scope = await authorize({ ...base, client_id: 'crowi-cli', scope: 'admin:read', resource: 'https://evil.example.com/api/mcp' });
      expect(scope.body.error).toBe('invalid_scope');
    });

    it('rejects a non-string resource at schema validation (400)', async () => {
      const { challenge } = pkce();
      const res = await authorize({
        client_id: 'crowi-cli',
        redirect_uri: REDIRECT,
        scope: 'pages:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: [MCP, MCP],
      });
      expect(res.status).toBe(400);
      expect(await Code().countDocuments({ userId: user._id })).toBe(0);
    });
  });

  describe('code exchange (AC-5, AC-6, AC-8)', () => {
    it.each([
      ['omitted', {}],
      ['explicit', { resource: MCP }],
    ])('a bound code with resource %s mints an audience-bound token, with family and resource on the refresh row', async (_label, extra) => {
      const c = await authorizeCode({ resource: MCP });
      const res = await token(exchangeBody(c, extra));
      expect(res.status).toBe(200);

      const payload = claims(res.body.access_token);
      expect(payload).toMatchObject({
        aud: MCP,
        iss: ISSUER,
        userId: user._id.toString(),
        client_id: 'crowi-cli',
        type: 'oauth_access',
        scope: 'pages:read pages:write',
      });
      expect(payload.email).toBeUndefined();

      const codeRow = await Code().findOne({ codeHash: Code().hashCode(c.code) });
      expect(codeRow?.familyId).toBe(payload.family_id);
      const refreshRow = await Refresh().findOne({ tokenHash: Refresh().hashToken(res.body.refresh_token) });
      expect(refreshRow?.resource).toBe(MCP);
      expect(refreshRow?.familyId).toBe(payload.family_id);
    });

    it('an unbound code still mints the generic token (issuer crowi, email, no aud)', async () => {
      const res = await token(exchangeBody(await authorizeCode()));
      expect(res.status).toBe(200);
      const payload = jwt.verify(res.body.access_token, resolveSignedTokenSecret(), { issuer: 'crowi' }) as jwt.JwtPayload;
      expect(payload.email).toBe(EMAIL);
      expect(payload.aud).toBeUndefined();
      expect(payload.family_id).toBeUndefined();
      const refreshRow = await Refresh().findOne({ tokenHash: Refresh().hashToken(res.body.refresh_token) });
      expect(refreshRow?.resource).toBeUndefined();
    });

    it('rejects resource on an unbound code (E-3) and creates no refresh row', async () => {
      const res = await token(exchangeBody(await authorizeCode(), { resource: MCP }));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_grant');
      expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    });

    it('an invalid resource (E-2, JSON array and repeated form value) does not consume the code', async () => {
      const c = await authorizeCode({ resource: MCP });
      const arr = await token(exchangeBody(c, { resource: [MCP, MCP] }));
      expect(arr.status).toBe(400);
      expect(arr.body.error).toBe('invalid_target');

      const repeated = await request(app)
        .post('/api/oauth/token')
        .type('form')
        .send(new URLSearchParams([...Object.entries(exchangeBody(c) as Record<string, string>), ['resource', MCP], ['resource', MCP]]).toString());
      expect(repeated.status).toBe(400);
      expect(repeated.body.error).toBe('invalid_target');

      const wrong = await token(exchangeBody(c, { resource: 'https://wiki.example.com/other' }));
      expect(wrong.body.error).toBe('invalid_target');

      expect((await token(exchangeBody(c))).status).toBe(200);
    });

    it('accepts a form-encoded exchange of a bound code', async () => {
      const c = await authorizeCode({ resource: MCP });
      const res = await request(app)
        .post('/api/oauth/token')
        .type('form')
        .send(new URLSearchParams({ ...(exchangeBody(c) as Record<string, string>), resource: MCP }).toString());
      expect(res.status).toBe(200);
      expect(claims(res.body.access_token).aud).toBe(MCP);
    });

    it('refuses to issue once CLIENT_URL changed since authorize (E-4) and never leaks a token', async () => {
      const c = await authorizeCode({ resource: MCP });
      env.CLIENT_URL = 'https://other.example.com';
      try {
        const res = await token(exchangeBody(c));
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('invalid_grant');
        expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
      } finally {
        env.CLIENT_URL = ISSUER;
      }
    });
  });

  describe('refresh (AC-7, AC-8)', () => {
    const issueBound = async () => {
      const res = await token(exchangeBody(await authorizeCode({ resource: MCP }, 'pages:read pages:write')));
      expect(res.status).toBe(200);
      return res.body as { access_token: string; refresh_token: string };
    };

    it.each([
      ['omitted', {}],
      ['explicit', { resource: MCP }],
    ])('a bound refresh with resource %s keeps audience, family and resource, and can narrow scope', async (_label, extra) => {
      const first = await issueBound();
      const res = await token(refreshBody(first.refresh_token, { ...extra, scope: 'pages:read' }));
      expect(res.status).toBe(200);
      const payload = claims(res.body.access_token);
      expect(payload.scope).toBe('pages:read');
      expect(payload.family_id).toBe(claims(first.access_token).family_id);
      const next = await Refresh().findOne({ tokenHash: Refresh().hashToken(res.body.refresh_token) });
      expect(next?.resource).toBe(MCP);
      expect(next?.familyId).toBe(payload.family_id);
    });

    it('rejects resource on an unbound refresh token (E-5) without rotating it', async () => {
      const plain = await token(exchangeBody(await authorizeCode()));
      const res = await token(refreshBody(plain.body.refresh_token, { resource: MCP }));
      expect(res.body.error).toBe('invalid_grant');
      const row = await Refresh().findOne({ tokenHash: Refresh().hashToken(plain.body.refresh_token) });
      expect(row?.revokedAt).toBeNull();
    });

    it('an invalid resource (E-2) does not rotate or revoke the presented token', async () => {
      const first = await issueBound();
      const res = await token(refreshBody(first.refresh_token, { resource: 'https://evil.example.com/api/mcp' }));
      expect(res.body.error).toBe('invalid_target');
      const row = await Refresh().findOne({ tokenHash: Refresh().hashToken(first.refresh_token) });
      expect(row?.revokedAt).toBeNull();
      expect(row?.rotatedTo).toBeNull();
    });

    it('refuses once CLIENT_URL changed (E-6) and leaves the row active', async () => {
      const first = await issueBound();
      env.CLIENT_URL = 'https://other.example.com';
      try {
        const res = await token(refreshBody(first.refresh_token));
        expect(res.body.error).toBe('invalid_grant');
      } finally {
        env.CLIENT_URL = ISSUER;
      }
      const row = await Refresh().findOne({ tokenHash: Refresh().hashToken(first.refresh_token) });
      expect(row?.revokedAt).toBeNull();
      expect(await Revocation().countDocuments({ userId: user._id })).toBe(0);
    });
  });

  describe('device (AC-9)', () => {
    it('rejects resource on /oauth/device/authorize and on the device_code grant (code not consumed)', async () => {
      const denied = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read', resource: MCP });
      expect(denied.status).toBe(400);
      expect(denied.body.error).toBe('invalid_target');
      expect(await Device().countDocuments({ clientId: 'crowi-cli' })).toBe(0);

      const start = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' });
      expect(start.status).toBe(200);
      const poll = await token({ grant_type: DEVICE_GRANT, device_code: start.body.device_code, client_id: 'crowi-cli', resource: MCP });
      expect(poll.status).toBe(400);
      expect(poll.body.error).toBe('invalid_target');

      // Same code, no resource: reaches the normal flow (still pending, not consumed).
      const pending = await token({ grant_type: DEVICE_GRANT, device_code: start.body.device_code, client_id: 'crowi-cli' });
      expect(pending.body.error).toBe('authorization_pending');
    });
  });

  describe('consumed-code replay (AC-10, AC-11)', () => {
    const replay = (c: { code: string; verifier: string }, clientId = 'crowi-cli') => token(exchangeBody(c, { client_id: clientId }));

    it('revokes the family the code produced and records it, answering invalid_grant', async () => {
      const c = await authorizeCode();
      const first = await token(exchangeBody(c));
      expect(first.status).toBe(200);

      const again = await replay(c);
      expect(again.status).toBe(400);
      expect(again.body.error).toBe('invalid_grant');

      const row = await Refresh().findOne({ tokenHash: Refresh().hashToken(first.body.refresh_token) });
      expect(row?.revokedAt).not.toBeNull();
      expect(await Revocation().countDocuments({ userId: user._id, familyId: row?.familyId })).toBe(1);
      expect((await token(refreshBody(first.body.refresh_token))).status).toBe(400);
    });

    it.each([
      ['a different client_id', async (c: { code: string; verifier: string }) => replay(c, 'crowi-ios')],
    ])('does not revoke for %s', async (_label, attempt) => {
      const c = await authorizeCode();
      const first = await token(exchangeBody(c));
      await attempt(c);
      const row = await Refresh().findOne({ tokenHash: Refresh().hashToken(first.body.refresh_token) });
      expect(row?.revokedAt).toBeNull();
    });

    it('does not revoke after the retention window, for a pre-family row, or for an expired unconsumed code', async () => {
      const lapsed = await authorizeCode();
      const lapsedFirst = await token(exchangeBody(lapsed));
      await Code().updateOne({ codeHash: Code().hashCode(lapsed.code) }, { expiresAt: new Date(Date.now() - 1000) });
      await replay(lapsed);
      const lapsedRow = await Refresh().findOne({ tokenHash: Refresh().hashToken(lapsedFirst.body.refresh_token) });
      expect(lapsedRow?.revokedAt).toBeNull();

      const legacy = await authorizeCode();
      const legacyFirst = await token(exchangeBody(legacy));
      await Code().updateOne({ codeHash: Code().hashCode(legacy.code) }, { $unset: { familyId: 1 } });
      await replay(legacy);
      const legacyRow = await Refresh().findOne({ tokenHash: Refresh().hashToken(legacyFirst.body.refresh_token) });
      expect(legacyRow?.revokedAt).toBeNull();

      const expired = await authorizeCode();
      await Code().updateOne({ codeHash: Code().hashCode(expired.code) }, { expiresAt: new Date(Date.now() - 1000) });
      const res = await replay(expired);
      expect(res.body.error).toBe('invalid_grant');
      expect(await Revocation().countDocuments({ userId: user._id })).toBe(0);
    });

    it('a concurrent double exchange ends with the family revoked and the winner token unusable', async () => {
      const c = await authorizeCode({ resource: MCP });
      const results = await Promise.all([replay(c), replay(c)]);
      const winner = results.find((r) => r.status === 200);
      // The loser always runs replay detection; the winner either lost its
      // insert to the revocation re-check or holds a token that now fails.
      if (winner) {
        const refreshed = await token(refreshBody(winner.body.refresh_token));
        expect(refreshed.status).toBe(400);
      }
      expect(await Refresh().countDocuments({ userId: user._id, revokedAt: null })).toBe(0);
    });
  });

  describe('discovery (AC-18)', () => {
    it('is unchanged by resource support', async () => {
      const res = await request(app).get('/api/.well-known/oauth-authorization-server');
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(
        [
          'authorization_endpoint',
          'authorization_response_iss_parameter_supported',
          'code_challenge_methods_supported',
          'device_authorization_endpoint',
          'grant_types_supported',
          'issuer',
          'response_types_supported',
          'revocation_endpoint',
          'scopes_supported',
          'token_endpoint',
          'token_endpoint_auth_methods_supported',
        ].sort(),
      );
      expect(res.body.issuer).toBe(ISSUER);
    });

    it('advertises issuer identification and one issuer everywhere', async () => {
      env.CLIENT_URL = 'https://Wiki.Example.com//';
      try {
        const as = (await request(app).get('/api/.well-known/oauth-authorization-server')).body;
        const resource = (await request(app).get('/api/.well-known/oauth-protected-resource')).body;
        const exchanged = await token(exchangeBody(await authorizeCode({ resource: MCP })));
        expect(as.authorization_response_iss_parameter_supported).toBe(true);
        expect(as.code_challenge_methods_supported).toEqual(['S256']);
        expect(as.token_endpoint_auth_methods_supported).toContain('none');
        expect(as).not.toHaveProperty('client_id_metadata_document_supported');
        expect(as).not.toHaveProperty('registration_endpoint');
        expect(as.issuer).toBe(ISSUER);
        expect(resource.authorization_servers).toEqual([ISSUER]);
        expect(claims(exchanged.body.access_token).iss).toBe(ISSUER);
      } finally {
        env.CLIENT_URL = ISSUER;
      }
    });
  });

  describe('REST rejection of an issued bound token (AC-12)', () => {
    it('401s on /api/pages while a generic token from the same flow is accepted', async () => {
      const bound = await token(exchangeBody(await authorizeCode({ resource: MCP })));
      const plain = await token(exchangeBody(await authorizeCode()));
      const q = { path: '/oauth-audience-nonexistent' };
      expect((await request(app).get('/api/pages').query(q).set('Authorization', `Bearer ${bound.body.access_token}`)).status).toBe(401);
      expect((await request(app).get('/api/pages').query(q).set('Authorization', `Bearer ${plain.body.access_token}`)).status).toBe(404);
    });
  });
});
