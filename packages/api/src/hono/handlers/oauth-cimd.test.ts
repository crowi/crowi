import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import * as policyModule from 'src/service/external-oauth-policy';
import chatgpt from 'src/service/oauth-cimd/__fixtures__/chatgpt-client-metadata.json';
import claudeAi from 'src/service/oauth-cimd/__fixtures__/claude-ai-client-metadata.json';
import * as cimdFetch from 'src/service/oauth-cimd/fetch';
import { clearClientMetadataCache } from 'src/service/oauth-cimd/metadata-cache';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { authorizeThroughContext, createAuthorizeContext, postAsBrowser } from 'src/test/oauth-authorize-helpers';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import request from 'supertest';

const ISSUER = 'https://wiki.example.com';
const MCP = `${ISSUER}/api/mcp`;
const EMAIL = 'oauth-cimd-user@example.com';
const CHATGPT = chatgpt.client_id;
const CHATGPT_REDIRECT = chatgpt.redirect_uris[0];
const CLAUDE = claudeAi.client_id;
const CLAUDE_REDIRECT = claudeAi.redirect_uris[0];
const CLAUDE_OTHER = 'https://claude.ai/oauth/another-client-metadata';
const CLI_REDIRECT = 'http://127.0.0.1:51234/callback';
const BOTH = ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'];
const OPEN: policyModule.ExternalOAuthPolicy = { enabled: true, allowedHosts: ['chatgpt.com', 'claude.ai'], scopeCap: 'read_write' };
const UNKNOWN = { error: 'invalid_client', error_description: 'Unknown client' };
const UNAVAILABLE = { error: 'temporarily_unavailable', error_description: 'Client metadata is temporarily unavailable' };
const INELIGIBLE = { error: 'invalid_grant', error_description: 'The client is not eligible' };

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

describe('External client metadata documents (/api/oauth)', () => {
  const Client = () => crowi.model('OAuthClient');
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const admin = new Types.ObjectId();

  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let config: ConfigRow[];
  let user: UserDocument;
  let webToken: string;
  let documents: Record<string, Record<string, unknown>>;
  let fetch: jest.SpyInstance;

  const savePolicy = (patch: Partial<policyModule.ExternalOAuthPolicy> = {}) => policyModule.saveExternalOAuthPolicy(crowi, { ...OPEN, ...patch });
  const record = (clientId: string) => Client().findByClientId(clientId);
  const cleanup = async () => {
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await Client().deleteMany({ source: 'cimd' });
  };

  beforeAll(async () => {
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    env.CLIENT_URL = ISSUER;
    config = await snapshotCrowiConfig(crowi);
    await runOAuthClientSeed(crowi);
    const created = await createTestUser({ name: 'OAuth CIMD', username: 'oauth-cimd', email: EMAIL });
    user = created.user;
    webToken = created.accessToken;
  });

  beforeEach(async () => {
    clearClientMetadataCache();
    documents = { [CHATGPT]: { ...chatgpt }, [CLAUDE]: { ...claudeAi }, [CLAUDE_OTHER]: { ...claudeAi, client_id: CLAUDE_OTHER, client_name: 'Claude Other' } };
    fetch = jest
      .spyOn(cimdFetch, 'fetchClientMetadataDocument')
      .mockImplementation(async ({ clientId }) => ({ kind: 'ok', document: documents[clientId], headers: {} }));
    await cleanup();
    await savePolicy();
  });

  afterAll(async () => {
    env.CLIENT_URL = originalClientUrl;
    await cleanup();
    await restoreCrowiConfig(crowi, config);
    await crowi.model('User').deleteMany({ email: EMAIL });
  });

  const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

  const authorizeBody = (clientId: string, redirectUri: string, extra: Record<string, unknown> = {}) => ({
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256',
    ...extra,
  });
  const authorize = (clientId = CHATGPT, redirectUri = CHATGPT_REDIRECT, extra: Record<string, unknown> = {}) =>
    authorizeThroughContext(app, webToken, authorizeBody(clientId, redirectUri, extra));

  /** First sight records the client; the host allow-list is the only admission. */
  const connect = async (clientId = CHATGPT, redirectUri = CHATGPT_REDIRECT) => {
    expect((await authorize(clientId, redirectUri)).status).toBe(200);
    fetch.mockClear();
  };

  const authorizeCode = async (clientId = CHATGPT, redirectUri = CHATGPT_REDIRECT, extra: Record<string, unknown> = {}) => {
    const { verifier, challenge } = pkce();
    const res = await authorize(clientId, redirectUri, { ...extra, code_challenge: challenge });
    expect(res.status).toBe(200);
    const code = new URL(res.body.redirectUri).searchParams.get('code') as string;
    return { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId };
  };
  const grantedScopes = async (extra: Record<string, unknown>) => {
    const { code } = await authorizeCode(CHATGPT, CHATGPT_REDIRECT, extra);
    return [...((await Code().findOne({ codeHash: Code().hashCode(code) }))?.scopes ?? [])];
  };
  const refreshBody = (refreshToken: string, clientId = CHATGPT) => ({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });

  it('a first-seen client on an allowed host connects for a non-admin user and is recorded as active', async () => {
    const body = await authorizeCode(CLAUDE, CLAUDE_REDIRECT);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await Client().countDocuments({ clientId: CLAUDE })).toBe(1);
    expect((await record(CLAUDE))?.toObject()).toMatchObject({
      source: 'cimd',
      status: 'active',
      type: 'public',
      secretHash: null,
      name: CLAUDE,
      requestedBy: user._id,
      metadataHost: 'claude.ai',
      approvedName: claudeAi.client_name,
      approvedRedirectUris: claudeAi.redirect_uris,
      lastMetadata: { clientName: claudeAi.client_name, redirectUris: claudeAi.redirect_uris },
      firstParty: false,
      trusted: false,
      grantTypes: ['authorization_code', 'refresh_token'],
    });

    const res = await token(body);
    expect(res.status).toBe(200);
    expect(jwt.decode(res.body.access_token)).toMatchObject({ aud: MCP });
  });

  it('another client URL on the same allowed host connects the same way', async () => {
    await connect(CLAUDE, CLAUDE_REDIRECT);
    expect((await token(await authorizeCode(CLAUDE_OTHER, CLAUDE_REDIRECT))).status).toBe(200);
    expect((await record(CLAUDE_OTHER))?.toObject()).toMatchObject({ status: 'active', approvedName: 'Claude Other' });
    expect(await Client().countDocuments({ source: 'cimd' })).toBe(2);
  });

  it('an unauthenticated authorize fetches nothing and records nothing', async () => {
    const res = await request(app).post('/api/oauth/authorize/context').send(authorizeBody(CLAUDE, CLAUDE_REDIRECT));

    expect(res.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    expect(await record(CLAUDE)).toBeNull();
  });

  it('disabled policy, unlisted host, subdomain, revoked record and malformed client_id fetch nothing and answer the same invalid_client', async () => {
    await connect(CLAUDE, CLAUDE_REDIRECT);
    const answer = async (label: string, clientId = CLAUDE) => {
      const res = await authorize(clientId, CLAUDE_REDIRECT);
      expect([label, res.status, res.body]).toEqual([label, 400, UNKNOWN]);
    };

    await savePolicy({ enabled: false });
    await answer('disabled');
    await savePolicy({ allowedHosts: ['example.com'] });
    await answer('unlisted host');
    await savePolicy({ allowedHosts: ['claude.ai'] });
    await answer('subdomain', 'https://api.claude.ai/oauth/client.json');
    await answer('malformed', 'https://claude.ai/oauth/client.json?x=1');
    await answer('over the length limit', `https://claude.ai/${'a'.repeat(600)}`);
    await Client().revokeCimdClient(CLAUDE, admin);
    await answer('revoked');

    expect(fetch).not.toHaveBeenCalled();
    expect(await Client().countDocuments({ source: 'cimd' })).toBe(1);
    expect((await record(CLAUDE))?.toObject()).toMatchObject({ status: 'revoked', approvedName: 'Claude', approvedRedirectUris: [CLAUDE_REDIRECT] });
  });

  it('a connected client authorizes without resource or scope and exchanges for an MCP-bound token', async () => {
    await connect();

    const body = await authorizeCode();
    const row = await Code().findOne({ codeHash: Code().hashCode(body.code) });
    expect([row?.resource, [...(row?.scopes ?? [])]]).toEqual([MCP, BOTH]);

    const res = await token(body);
    expect(res.status).toBe(200);
    expect(res.body.refresh_token).toEqual(expect.any(String));
    expect(jwt.decode(res.body.access_token)).toMatchObject({ aud: MCP });
    // Only the metadata document itself was requested, never `jwks_uri` / `logo_uri`.
    expect(fetch.mock.calls.map(([target]) => target.clientId)).toEqual([CHATGPT]);

    const unlisted = await authorize(CHATGPT, 'https://chatgpt.com/other');
    expect([unlisted.status, unlisted.body.error]).toEqual([400, 'invalid_request']);
  });

  it('external scope narrowing under each cap while seeded clients stay strict', async () => {
    await connect();
    expect(await grantedScopes({ scope: 'pages:read admin:read unknown' })).toEqual(['pages:read']);
    expect(await grantedScopes({ scope: 'unknown' })).toEqual(BOTH);
    expect(await grantedScopes({ scope: '   ' })).toEqual(BOTH);
    expect(await grantedScopes({ scope: '' })).toEqual(BOTH);

    await savePolicy({ scopeCap: 'read' });
    expect(await grantedScopes({ scope: 'pages:read pages:write' })).toEqual(['pages:read']);

    await savePolicy();
    documents[CHATGPT] = { ...chatgpt, scope: 'pages:read' };
    expect(await grantedScopes({ scope: 'pages:read pages:write' })).toEqual(['pages:read']);

    documents[CHATGPT] = { ...chatgpt, scope: 'pages:write' };
    await savePolicy({ scopeCap: 'read' });
    const nothing = await authorize();
    expect([nothing.status, nothing.body.error]).toEqual([400, 'invalid_scope']);

    for (const extra of [{ scope: 'pages:read admin:read' }, {}, { scope: '  ' }]) {
      const res = await authorize('crowi-cli', CLI_REDIRECT, extra);
      expect([extra, res.status, res.body.error]).toEqual([extra, 400, 'invalid_scope']);
    }
  });

  it('a renamed client or a changed redirect set takes effect on the next fetch without waiting for anyone', async () => {
    const first = 'https://chatgpt.com/a';
    const second = 'https://chatgpt.com/b';
    documents[CHATGPT] = { ...chatgpt, redirect_uris: [first] };
    await connect(CHATGPT, first);

    documents[CHATGPT] = { ...chatgpt, redirect_uris: [first, second], client_name: 'Renamed' };
    expect((await authorize(CHATGPT, second)).status).toBe(200);
    expect((await record(CHATGPT))?.toObject()).toMatchObject({ status: 'active', approvedName: 'Renamed', approvedRedirectUris: [first, second] });

    documents[CHATGPT] = { ...chatgpt, redirect_uris: [second], client_name: 'Renamed' };
    const removed = await authorize(CHATGPT, first);
    expect([removed.status, removed.body.error]).toEqual([400, 'invalid_request']);
    expect((await authorize(CHATGPT, second)).status).toBe(200);
    expect((await record(CHATGPT))?.toObject()).toMatchObject({ status: 'active', approvedRedirectUris: [second] });
  });

  it('a temporary fetch failure answers temporarily_unavailable and an invalid document answers invalid_client, recording nothing', async () => {
    const temporary: Array<{ code: string; httpStatus?: number }> = [
      { code: 'timeout' },
      { code: 'network' },
      { code: 'http-error', httpStatus: 502 },
      { code: 'http-error', httpStatus: 429 },
    ];
    for (const failure of temporary) {
      fetch.mockResolvedValueOnce({ kind: 'error', ...failure });
      const res = await authorize();
      expect([failure, res.status, res.body]).toEqual([failure, 503, UNAVAILABLE]);
    }

    documents[CHATGPT] = { ...chatgpt, client_name: '' };
    const invalid = await authorize();
    expect([invalid.status, invalid.body]).toEqual([400, UNKNOWN]);
    expect(await record(CHATGPT)).toBeNull();
  });

  it('a metadata-document client cannot start the device grant and nothing is fetched', async () => {
    await connect();

    const res = await request(app).post('/api/oauth/device/authorize').send({ client_id: CHATGPT, scope: 'pages:read' });

    expect([res.status, res.body]).toEqual([400, UNKNOWN]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a client without the refresh_token grant gets no refresh token', async () => {
    documents[CHATGPT] = { ...chatgpt, grant_types: ['authorization_code'] };
    await connect();

    const res = await token(await authorizeCode());
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('refresh_token');
    expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);
    const tools = await request(app)
      .post('/api/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${res.body.access_token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(tools.status).toBe(200);

    // The family id is minted during the exchange, so its revocation can only be simulated.
    const revoked = await authorizeCode();
    jest.spyOn(crowi.model('OAuthTokenFamilyRevocation'), 'isRevoked').mockResolvedValueOnce(true);
    const refused = await token(revoked);
    expect([refused.status, refused.body.error]).toEqual([400, 'invalid_grant']);
    expect(refused.body).not.toHaveProperty('access_token');

    const cli = await token(await authorizeCode('crowi-cli', CLI_REDIRECT, { scope: 'pages:read' }));
    expect(cli.body.refresh_token).toEqual(expect.any(String));

    documents[CHATGPT] = { ...chatgpt };
    const connected = await token(await authorizeCode());
    expect(connected.body.refresh_token).toEqual(expect.any(String));
    documents[CHATGPT] = { ...chatgpt, grant_types: ['authorization_code'] };
    await authorizeCode();
    const refresh = await token(refreshBody(connected.body.refresh_token));
    expect([refresh.status, refresh.body]).toEqual([400, INELIGIBLE]);
    expect((await Refresh().findOne({ tokenHash: Refresh().hashToken(connected.body.refresh_token) }))?.revokedAt).toBeNull();
  });

  it('advertises client_id_metadata_document_supported only while enabled with an MCP resource', async () => {
    const discovery = async () => {
      const res = await request(app).get('/api/.well-known/oauth-authorization-server');
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('registration_endpoint');
      return res.body.client_id_metadata_document_supported;
    };
    expect(await discovery()).toBe(true);

    jest.spyOn(policyModule, 'readExternalOAuthPolicy').mockRejectedValueOnce(new Error('db down'));
    expect(await discovery()).toBeUndefined();

    const nodeEnv = crowi.node_env;
    try {
      env.CLIENT_URL = undefined;
      crowi.node_env = 'production';
      expect(await discovery()).toBeUndefined();
    } finally {
      env.CLIENT_URL = ISSUER;
      crowi.node_env = nodeEnv;
    }

    await savePolicy({ enabled: false });
    expect(await discovery()).toBeUndefined();
  });

  it('exchange, refresh and deny never fetch metadata', async () => {
    await connect();
    const body = await authorizeCode();
    // Creating the context fetches; denying it afterwards must not.
    const pendingDenial = await createAuthorizeContext(app, webToken, authorizeBody(CHATGPT, CHATGPT_REDIRECT));
    clearClientMetadataCache();
    fetch.mockClear();
    fetch.mockResolvedValue({ kind: 'error', code: 'network' });

    const exchanged = await token(body);
    expect(exchanged.status).toBe(200);
    expect((await token(refreshBody(exchanged.body.refresh_token))).status).toBe(200);
    const denied = await postAsBrowser(app, webToken, '/api/oauth/authorize/deny', { context: pendingDenial.res.body.context }, pendingDenial.cookie);
    expect(denied.status).toBe(200);
    expect(fetch).not.toHaveBeenCalled();
  });
});
