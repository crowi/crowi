import crypto from 'node:crypto';

import { CROWI_MCP_CLIENT_ID, ISSUABLE_SCOPES } from '@crowi/api-contract';
import type { UserDocument } from 'src/models/user';
import { EXTERNAL_OAUTH_POLICY_KEY, saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import { authorizeThroughContext, createAuthorizeContext } from 'src/test/oauth-authorize-helpers';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import request from 'supertest';

/**
 * `crowi-mcp`, the client local MCP tools (Claude Code, Codex) name: it works
 * with external clients switched off, and its tokens only ever work for MCP.
 */

const ISSUER = 'https://wiki.example.com';
const MCP = `${ISSUER}/api/mcp`;
const EMAIL = 'oauth-mcp-client@example.com';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const BOTH = 'pages:read pages:write attachments:write';
const LOCALHOST_REDIRECT = 'http://localhost:51234/callback';
const LOOPBACK_REDIRECT = 'http://127.0.0.1:61000/callback/3f9c2a';
const INELIGIBLE = { error: 'invalid_grant', error_description: 'The client is not eligible' };
const UNKNOWN = { error: 'invalid_client', error_description: 'Unknown client' };

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

describe('crowi-mcp OAuth client', () => {
  const Client = () => crowi.model('OAuthClient');
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const Device = () => crowi.model('OAuthDeviceCode');

  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let user: UserDocument;
  let webToken: string;

  const reseed = async () => {
    await Client().deleteMany({ clientId: CROWI_MCP_CLIENT_ID });
    await runOAuthClientSeed(crowi);
  };

  beforeAll(async () => {
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    env.CLIENT_URL = ISSUER;
    ({ user, accessToken: webToken } = await createTestUser({ name: 'OAuth MCP', username: 'oauth-mcp-client', email: EMAIL }));
    // External clients are off: crowi-mcp does not depend on them.
    await crowi.model('Config').deleteMany({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY });
    await reseed();
  });

  afterAll(async () => {
    env.CLIENT_URL = originalClientUrl;
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await Device().deleteMany({ clientId: { $in: [CROWI_MCP_CLIENT_ID, 'crowi-cli'] } });
    await crowi.model('User').deleteMany({ email: EMAIL });
  });

  const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);
  const refresh = (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CROWI_MCP_CLIENT_ID });
  const listTools = (accessToken: string) =>
    request(app)
      .post('/api/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const generalApi = (accessToken: string) => request(app).get('/api/me').set('Authorization', `Bearer ${accessToken}`);

  const params = (challenge: string, extra: Record<string, unknown> = {}) => ({
    client_id: CROWI_MCP_CLIENT_ID,
    redirect_uri: LOCALHOST_REDIRECT,
    scope: BOTH,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extra,
  });

  /** Approves on the consent screen and returns the token request for the code. */
  const authorizeCode = async (extra: Record<string, unknown> = {}, choice?: string) => {
    const { verifier, challenge } = pkce();
    const authorization = params(challenge, extra);
    const res = await authorizeThroughContext(app, webToken, authorization, choice === undefined ? {} : { scope: choice });
    expect(res.status).toBe(200);
    const code = new URL(res.body.redirectUri).searchParams.get('code') as string;
    return { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: authorization.redirect_uri, client_id: CROWI_MCP_CLIENT_ID };
  };
  const connect = async (extra: Record<string, unknown> = {}, choice?: string) => {
    const res = await token(await authorizeCode(extra, choice));
    expect(res.status).toBe(200);
    return res.body as { access_token: string; refresh_token: string; scope: string };
  };

  it('offers and grants only reading under a read-only cap, also to a tool that asks for no scope, and keeps earlier connections', async () => {
    const earlier = await connect();
    await saveExternalOAuthPolicy(crowi, { enabled: false, allowedHosts: [], scopeCap: 'read' });
    try {
      for (const scope of [undefined, BOTH, 'pages:write']) {
        const { res } = await createAuthorizeContext(app, webToken, params(pkce().challenge, { scope }));
        expect([scope, res.status, res.body.scopes, res.body.scopeChoice?.options]).toEqual([scope, 200, ['pages:read'], ['read']]);
        expect((await connect({ scope })).scope).toBe('pages:read');
      }
      expect((await refresh(earlier.refresh_token)).body.scope).toBe(BOTH);
    } finally {
      await crowi.model('Config').deleteMany({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY });
    }
  });

  it('authorizes loopback redirects on any port and path with external clients off, through MCP use and refresh', async () => {
    for (const redirect_uri of [LOCALHOST_REDIRECT, LOOPBACK_REDIRECT, 'http://127.0.0.1:5/callback']) {
      const { challenge } = pkce();
      const { res } = await createAuthorizeContext(app, webToken, params(challenge, { redirect_uri }));
      expect([redirect_uri, res.status]).toEqual([redirect_uri, 200]);
      expect(res.body).toMatchObject({
        client: { clientId: CROWI_MCP_CLIENT_ID, name: 'MCP client (Claude Code, Codex, etc.)', metadataHost: null, external: false, trusted: false },
        resource: MCP,
        scopes: ['pages:read', 'pages:write', 'attachments:write'],
        scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
      });

      const pair = await connect({ redirect_uri });
      expect(pair.scope).toBe(BOTH);
      expect((await listTools(pair.access_token)).status).toBe(200);
      const refreshed = await refresh(pair.refresh_token);
      expect([refreshed.status, refreshed.body.scope]).toEqual([200, BOTH]);
      expect((await listTools(refreshed.body.access_token)).status).toBe(200);
    }
  });

  it('binds to MCP without `resource`, is refused by the general API, and refuses unbound codes and refresh tokens', async () => {
    const pair = await connect();
    expect((await Refresh().findOne({ tokenHash: Refresh().hashToken(pair.refresh_token) }))?.resource).toBe(MCP);
    expect((await listTools(pair.access_token)).status).toBe(200);
    expect((await generalApi(pair.access_token)).status).toBe(401);

    const unboundCode = await authorizeCode();
    await Code().updateOne({ codeHash: Code().hashCode(unboundCode.code) }, { $unset: { resource: 1 } });
    expect((await token(unboundCode)).body).toEqual(INELIGIBLE);

    const unboundRefresh = (await connect()).refresh_token;
    await Refresh().updateOne({ tokenHash: Refresh().hashToken(unboundRefresh), userId: user._id }, { $unset: { resource: 1 } });
    expect((await refresh(unboundRefresh)).body).toEqual(INELIGIBLE);

    const nodeEnv = crowi.node_env;
    try {
      env.CLIENT_URL = undefined;
      crowi.node_env = 'production';
      const { challenge } = pkce();
      const { res } = await createAuthorizeContext(app, webToken, params(challenge));
      expect([res.status, res.body.error]).toEqual([400, 'invalid_target']);
    } finally {
      env.CLIENT_URL = ISSUER;
      crowi.node_env = nodeEnv;
    }
  });

  it('cannot use the device flow, even with an approved device code stored', async () => {
    const start = await request(app).post('/api/oauth/device/authorize').send({ client_id: CROWI_MCP_CLIENT_ID, scope: 'pages:read' });
    expect([start.status, start.body]).toEqual([400, UNKNOWN]);

    const { doc, deviceCode } = await Device().createPending({
      clientId: CROWI_MCP_CLIENT_ID,
      requestedScopes: ['pages:read'],
      expiresAt: new Date(Date.now() + 60_000),
      interval: 5,
    });
    doc.set({ status: 'approved', userId: user._id, grantedScopes: ['pages:read'] });
    await doc.save();
    expect((await token({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: CROWI_MCP_CLIENT_ID })).body).toEqual(INELIGIBLE);

    expect((await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' })).status).toBe(200);
  });

  it('narrows to the chosen and permitted scopes, including stored codes and refresh tokens', async () => {
    expect((await connect({}, 'pages:read')).scope).toBe('pages:read');

    const { challenge } = pkce();
    const { res } = await createAuthorizeContext(app, webToken, params(challenge, { scope: 'pages:read comments:write write' }));
    expect(res.status).toBe(200);
    expect(res.body.scopes).toEqual(['pages:read']);
    expect(res.body.scopeChoice).toEqual({ options: ['read'], preselect: 'read' });
    expect((await connect({ scope: 'pages:read comments:write write' })).scope).toBe('pages:read');

    const wide = ['pages:read', 'pages:write', 'attachments:write', 'comments:write', 'write'];
    const storedCode = await authorizeCode();
    await Code().updateOne({ codeHash: Code().hashCode(storedCode.code) }, { $set: { scopes: wide } });
    const exchanged = await token(storedCode);
    expect([exchanged.status, exchanged.body.scope]).toEqual([200, BOTH]);

    await Refresh().updateOne({ tokenHash: Refresh().hashToken(exchanged.body.refresh_token), userId: user._id }, { $set: { scopes: wide } });
    const refreshed = await refresh(exchanged.body.refresh_token);
    expect([refreshed.status, refreshed.body.scope]).toEqual([200, BOTH]);

    const outOfRange = ['write'];
    const outOfRangeCode = await authorizeCode();
    await Code().updateOne({ codeHash: Code().hashCode(outOfRangeCode.code) }, { $set: { scopes: outOfRange } });
    expect((await token(outOfRangeCode)).body).toEqual(INELIGIBLE);

    const outOfRangeRefresh = (await connect()).refresh_token;
    await Refresh().updateOne({ tokenHash: Refresh().hashToken(outOfRangeRefresh), userId: user._id }, { $set: { scopes: outOfRange } });
    expect((await refresh(outOfRangeRefresh)).body).toEqual(INELIGIBLE);
  });

  it('refuses non-loopback redirects and ignores edits to the row', async () => {
    const evil = 'https://evil.example/callback';
    const refused = async () => {
      const { challenge } = pkce();
      for (const redirect_uri of [evil, 'http://evil.example:5000/callback']) {
        const { res } = await createAuthorizeContext(app, webToken, params(challenge, { redirect_uri }));
        expect([redirect_uri, res.status, res.body.error]).toEqual([redirect_uri, 400, 'invalid_request']);
      }
    };
    await refused();

    try {
      await Client().updateOne(
        { clientId: CROWI_MCP_CLIENT_ID },
        { $set: { trusted: true, firstParty: false, redirectUris: [evil], allowedScopes: [...ISSUABLE_SCOPES] } },
      );
      await refused();
      const { challenge } = pkce();
      const { res } = await createAuthorizeContext(app, webToken, params(challenge, { scope: `${BOTH} comments:write` }));
      expect(res.status).toBe(200);
      expect(res.body.client.trusted).toBe(false);
      expect(res.body.scopes).toEqual(['pages:read', 'pages:write', 'attachments:write']);
      expect((await connect({ scope: `${BOTH} comments:write` })).scope).toBe(BOTH);
    } finally {
      await reseed();
    }
  });

  it('a connection revoked from the user sessions stops MCP calls and refresh', async () => {
    const pair = await connect();
    const sessions = await request(app).get('/api/me/oauth-sessions').set('Authorization', `Bearer ${webToken}`);
    const tipId = String((await Refresh().findOne({ tokenHash: Refresh().hashToken(pair.refresh_token) }))?._id);
    const session = (sessions.body.oauthSessions as Array<Record<string, unknown>>).find((s) => s.id === tipId);
    expect(session).toMatchObject({ clientId: CROWI_MCP_CLIENT_ID, clientName: 'MCP client (Claude Code, Codex, etc.)', resource: MCP, external: false });

    const revoked = await request(app).delete(`/api/me/oauth-sessions/${session?.id}`).set('Authorization', `Bearer ${webToken}`);
    expect(revoked.status).toBe(200);
    expect((await listTools(pair.access_token)).status).toBe(401);
    expect((await refresh(pair.refresh_token)).body.error).toBe('invalid_grant');
  });
});
