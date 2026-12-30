import crypto from 'node:crypto';

import { MUSE_CLIENT_ID } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { EXTERNAL_OAUTH_POLICY_KEY, type ExternalOAuthPolicy, saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import * as cimdFetch from 'src/service/oauth-cimd/fetch';
import { clearClientMetadataCache } from 'src/service/oauth-cimd/metadata-cache';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { authorizeThroughContext, denyThroughContext } from 'src/test/oauth-authorize-helpers';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import request from 'supertest';

const ISSUER = 'https://wiki.example.com';
const MCP = `${ISSUER}/api/mcp`;
const EXTERNAL = 'https://chatgpt.com/oauth/client.json';
const EXTERNAL_REDIRECT = 'https://chatgpt.com/oauth/callback';
const CLI_REDIRECT = 'http://127.0.0.1:51234/callback';
const EMAIL = 'oauth-external-user@example.com';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const OPEN: ExternalOAuthPolicy = { enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read_write' };
const INELIGIBLE = { error: 'invalid_grant', error_description: 'The client is not eligible' };
const UNKNOWN = { error: 'invalid_client', error_description: 'Unknown client' };

const metadata = (extra: Record<string, unknown> = {}) => ({
  kind: 'ok' as const,
  headers: {},
  document: {
    client_id: EXTERNAL,
    client_name: 'ChatGPT',
    redirect_uris: [EXTERNAL_REDIRECT],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: 'none',
    ...extra,
  },
});

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

describe('External OAuth clients (/api/oauth)', () => {
  const Client = () => crowi.model('OAuthClient');
  const Code = () => crowi.model('OAuthAuthorizationCode');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const Device = () => crowi.model('OAuthDeviceCode');
  const admin = new Types.ObjectId();

  let env: { CLIENT_URL?: string };
  let originalClientUrl: string | undefined;
  let user: UserDocument;
  let webToken: string;

  const savePolicy = (patch: Partial<ExternalOAuthPolicy> = {}) => saveExternalOAuthPolicy(crowi, { ...OPEN, ...patch });
  const clearPolicy = () => crowi.model('Config').deleteMany({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY });
  const setStatus = (status: 'pending' | 'active' | 'revoked') => Client().updateOne({ clientId: EXTERNAL }, { $set: { status } });

  /** The only way to a write-only grant: every other external request also gets `pages:read`. */
  const serveWriteOnlyDocument = () => {
    clearClientMetadataCache();
    jest.spyOn(cimdFetch, 'fetchClientMetadataDocument').mockResolvedValue(metadata({ scope: 'pages:write' }));
  };

  const createExternalClient = () =>
    Client().create({
      clientId: EXTERNAL,
      name: EXTERNAL,
      type: 'public',
      allowedScopes: ['pages:read', 'pages:write'],
      source: 'cimd',
      status: 'active',
      approvedName: 'ChatGPT',
      approvedRedirectUris: [EXTERNAL_REDIRECT],
    });

  const cleanup = async () => {
    await Code().deleteMany({ userId: user._id });
    await Refresh().deleteMany({ userId: user._id });
    await Device().deleteMany({ clientId: { $in: ['crowi-cli', EXTERNAL] } });
    await Client().deleteMany({ clientId: { $in: [EXTERNAL, MUSE_CLIENT_ID] } });
  };

  beforeAll(async () => {
    env = crowi.getEnv() as { CLIENT_URL?: string };
    originalClientUrl = env.CLIENT_URL;
    env.CLIENT_URL = ISSUER;
    const created = await createTestUser({ name: 'OAuth External', username: 'oauth-external', email: EMAIL });
    user = created.user;
    webToken = created.accessToken;
  });

  beforeEach(async () => {
    clearClientMetadataCache();
    jest.spyOn(cimdFetch, 'fetchClientMetadataDocument').mockResolvedValue(metadata());
    await cleanup();
    await runOAuthClientSeed(crowi);
    await createExternalClient();
    await savePolicy();
  });

  afterAll(async () => {
    env.CLIENT_URL = originalClientUrl;
    await cleanup();
    await clearPolicy();
    await crowi.model('User').deleteMany({ email: EMAIL });
  });

  const web = (path: string) => request(app).post(path).set('Authorization', `Bearer ${webToken}`);
  const token = (body: Record<string, unknown>) => request(app).post('/api/oauth/token').send(body);

  const authorize = (params: Record<string, unknown>) => authorizeThroughContext(app, webToken, params);

  const authorizeBody = (challenge: string, extra: Record<string, unknown> = {}) => ({
    client_id: EXTERNAL,
    redirect_uri: EXTERNAL_REDIRECT,
    scope: 'pages:read pages:write',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: MCP,
    ...extra,
  });

  const authorizeCode = async (clientId = EXTERNAL, redirectUri = EXTERNAL_REDIRECT, extra: Record<string, unknown> = {}) => {
    const { verifier, challenge } = pkce();
    const res = await authorize(authorizeBody(challenge, { client_id: clientId, redirect_uri: redirectUri, ...extra }));
    expect(res.status).toBe(200);
    const code = new URL(res.body.redirectUri).searchParams.get('code') as string;
    return { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId };
  };
  const refreshBody = (refreshToken: string, clientId = EXTERNAL) => ({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
  const connect = async (extra: Record<string, unknown> = {}) => {
    const res = await token(await authorizeCode(EXTERNAL, EXTERNAL_REDIRECT, extra));
    expect(res.status).toBe(200);
    return res.body as { refresh_token: string; scope: string };
  };

  /** The three ways table A-1 refuses an otherwise valid external client. */
  const AUTHORIZE_REFUSALS: Array<[string, () => Promise<unknown>]> = [
    ['revoked', () => setStatus('revoked')],
    ['switched off', () => savePolicy({ enabled: false })],
    ['host not listed', () => savePolicy({ allowedHosts: ['example.com'] })],
  ];
  /** Ways an already authorized client stops being eligible. */
  const GRANT_REFUSALS: Array<[string, () => Promise<unknown>]> = [
    ['revoked', () => Client().revokeCimdClient(EXTERNAL, admin)],
    ['switched off', () => savePolicy({ enabled: false })],
    ['host not listed', () => savePolicy({ allowedHosts: [] })],
  ];

  const restore = async () => {
    await setStatus('active');
    await savePolicy();
  };

  describe('Muse, which connects with a client ID the user types', () => {
    const CALLBACKS = ['https://agent.meta.ai/api/hatch/oauth/callback', 'https://muse.ai/api/hatch/oauth/callback'];
    const museBody = (extra: Record<string, unknown> = {}) =>
      authorizeBody(pkce().challenge, { client_id: MUSE_CLIENT_ID, redirect_uri: CALLBACKS[0], ...extra });
    const context = (extra: Record<string, unknown> = {}) => web('/api/oauth/authorize/context').send(museBody(extra));

    it('asks for consent, then issues MCP-bound tokens, on either callback and without fetching a document', async () => {
      await savePolicy({ allowedHosts: ['muse.ai'] });
      for (const callback of CALLBACKS) {
        const consent = await context({ redirect_uri: callback });
        expect(consent.status).toBe(200);
        expect(consent.body).toMatchObject({
          client: { name: 'Muse', metadataHost: 'muse.ai', external: true, trusted: false },
          redirectTarget: new URL(callback).origin,
          resource: MCP,
          scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
        });
        const res = await token(await authorizeCode(MUSE_CLIENT_ID, callback, { resource: undefined }));
        expect(res.status).toBe(200);
        const refreshed = await token(refreshBody(res.body.refresh_token, MUSE_CLIENT_ID));
        expect(refreshed.status).toBe(200);
      }
      expect((await Refresh().findOne({ clientId: MUSE_CLIENT_ID }))?.resource).toBe(MCP);
      expect(cimdFetch.fetchClientMetadataDocument).not.toHaveBeenCalled();
    });

    it('is refused while its host is not allowed or the switch is off, and after a revocation', async () => {
      for (const patch of [{ allowedHosts: ['agent.meta.ai'] }, { allowedHosts: ['muse.ai'], enabled: false }]) {
        await savePolicy(patch);
        const res = await context();
        expect([res.status, res.body]).toEqual([400, UNKNOWN]);
      }
      expect(await Client().findByClientId(MUSE_CLIENT_ID)).toBeNull();

      await savePolicy({ allowedHosts: ['muse.ai'] });
      const issued = await token(await authorizeCode(MUSE_CLIENT_ID, CALLBACKS[0]));
      await savePolicy({ allowedHosts: [] });
      expect((await token(refreshBody(issued.body.refresh_token, MUSE_CLIENT_ID))).body).toEqual(INELIGIBLE);

      await savePolicy({ allowedHosts: ['muse.ai'] });
      expect((await Client().revokeCimdClient(MUSE_CLIENT_ID, admin)).ok).toBe(true);
      expect((await context()).body).toEqual(UNKNOWN);
      expect((await token(refreshBody(issued.body.refresh_token, MUSE_CLIENT_ID))).body).toEqual(INELIGIBLE);
    });

    it('returns only to its two callbacks, whatever its row says', async () => {
      await savePolicy({ allowedHosts: ['muse.ai'] });
      expect((await context()).status).toBe(200);
      await Client().updateOne({ clientId: MUSE_CLIENT_ID }, { $set: { approvedRedirectUris: ['https://evil.example/cb'] } });
      for (const redirect_uri of ['https://evil.example/cb', 'https://agent.meta.ai/other', `${CALLBACKS[0]}?x=1`, 'http://127.0.0.1:5000/cb']) {
        const res = await context({ redirect_uri });
        expect([redirect_uri, res.status, res.body.error]).toEqual([redirect_uri, 400, 'invalid_request']);
      }
      expect((await context()).status).toBe(200);
    });
  });

  it('authorize admits only an active external client under the policy', async () => {
    const { challenge } = pkce();
    for (const [label, refuse] of AUTHORIZE_REFUSALS) {
      await restore();
      await refuse();
      const res = await authorize(authorizeBody(challenge));
      expect([label, res.status, res.body]).toEqual([label, 400, UNKNOWN]);
    }
    // A pending row an earlier build left, and a client never seen, are admitted on their next authorization.
    for (const [label, prepare] of [
      ['pending', () => setStatus('pending')],
      ['no row', () => Client().deleteMany({ clientId: EXTERNAL })],
    ] as const) {
      await cleanup();
      await createExternalClient();
      await savePolicy();
      await prepare();
      const res = await authorize(authorizeBody(challenge));
      expect([label, res.status]).toEqual([label, 200]);
      expect([label, (await Client().findByClientId(EXTERNAL))?.status]).toEqual([label, 'active']);
    }
    await cleanup();
    await createExternalClient();
    await savePolicy();

    for (const redirect_uri of ['https://chatgpt.com/other', 'http://127.0.0.1:5000/cb']) {
      const res = await authorize(authorizeBody(challenge, { redirect_uri }));
      expect([res.status, res.body.error]).toEqual([400, 'invalid_request']);
    }
    expect(await Code().countDocuments({ userId: user._id })).toBe(0);
    expect((await Client().findByClientId(EXTERNAL))?.lastAuthorizedAt).toBeNull();

    const noResource = await authorize(authorizeBody(challenge, { resource: undefined }));
    expect(noResource.status).toBe(200);
    expect((await Code().findOne({ userId: user._id }))?.resource).toBe(MCP);
    await Code().deleteMany({ userId: user._id });

    await authorizeCode();
    expect((await Client().findByClientId(EXTERNAL))?.lastAuthorizedAt).toBeInstanceOf(Date);
    expect((await Code().findOne({ userId: user._id }))?.resource).toBe(MCP);
  });

  it('deny admits only an active external client under the policy', async () => {
    const deny = () => denyThroughContext(app, webToken, { client_id: EXTERNAL, redirect_uri: EXTERNAL_REDIRECT, state: 's1' });
    for (const [label, refuse] of AUTHORIZE_REFUSALS) {
      await restore();
      await refuse();
      const res = await deny();
      expect([label, res.status, res.body]).toEqual([label, 400, UNKNOWN]);
    }
    await restore();
    const res = await deny();
    expect(res.status).toBe(200);
    const redirect = new URL(res.body.redirectUri);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(EXTERNAL_REDIRECT);
    expect(redirect.searchParams.get('error')).toBe('access_denied');
  });

  it('code exchange checks the external client after consuming the code', async () => {
    for (const [label, refuse] of GRANT_REFUSALS) {
      await restore();
      const body = await authorizeCode();
      await refuse();
      const res = await token(body);
      expect([label, res.status, res.body]).toEqual([label, 400, INELIGIBLE]);
      const replay = await token(body);
      expect(replay.body.error_description).toBe('Authorization code is invalid, expired, or already used');
    }
    expect(await Refresh().countDocuments({ userId: user._id })).toBe(0);

    await restore();
    const body = await authorizeCode();
    // A row still pending keeps its existing connections: exchange and refresh go on.
    await setStatus('pending');
    expect((await Client().findByClientId(EXTERNAL))?.lastUsedAt).toBeNull();
    const exchanged = await token(body);
    expect(exchanged.status).toBe(200);
    expect((await Client().findByClientId(EXTERNAL))?.lastUsedAt).toBeInstanceOf(Date);
    expect((await token(refreshBody(exchanged.body.refresh_token))).status).toBe(200);

    // A code that was never bound to the MCP resource yields nothing.
    await restore();
    const unbound = await authorizeCode();
    await Code().updateOne({ codeHash: Code().hashCode(unbound.code) }, { $unset: { resource: 1 } });
    expect((await token(unbound)).body).toEqual(INELIGIBLE);
  });

  it('refresh refuses an ineligible external client without touching the row', async () => {
    const { refresh_token } = await connect();
    const row = () => Refresh().findOne({ tokenHash: Refresh().hashToken(refresh_token) });
    const reversible = [GRANT_REFUSALS[1], GRANT_REFUSALS[2]];
    for (const [label, refuse] of reversible) {
      await refuse();
      const res = await token(refreshBody(refresh_token));
      expect([label, res.status, res.body]).toEqual([label, 400, INELIGIBLE]);
      expect((await row())?.revokedAt ?? null).toBeNull();
      await savePolicy();
    }

    const refusedUntouched = async (refreshToken: string) => {
      const res = await token(refreshBody(refreshToken));
      expect([res.status, res.body]).toEqual([400, INELIGIBLE]);
      expect((await Refresh().findOne({ tokenHash: Refresh().hashToken(refreshToken) }))?.revokedAt ?? null).toBeNull();
    };
    const unbound = (await connect()).refresh_token;
    await Refresh().updateOne({ tokenHash: Refresh().hashToken(unbound), userId: user._id }, { $unset: { resource: 1 } });
    await refusedUntouched(unbound);
    serveWriteOnlyDocument();
    const writeOnly = (await connect({ scope: 'pages:write' })).refresh_token;
    await savePolicy({ scopeCap: 'read' });
    await refusedUntouched(writeOnly);
    await savePolicy();

    await Client().updateOne({ clientId: EXTERNAL }, { $set: { lastUsedAt: null } });
    const ok = await token(refreshBody(refresh_token));
    expect(ok.status).toBe(200);
    expect((await Client().findByClientId(EXTERNAL))?.lastUsedAt).toBeInstanceOf(Date);

    await Client().revokeCimdClient(EXTERNAL, admin);
    const revoked = await token(refreshBody(ok.body.refresh_token));
    expect(revoked.body).toEqual(INELIGIBLE);
    expect((await Refresh().findOne({ tokenHash: Refresh().hashToken(ok.body.refresh_token) }))?.revokedAt ?? null).toBeNull();
  });

  it('a connection approved before files were part of writing keeps its scopes on refresh', async () => {
    const pair = await connect();
    await Refresh().updateOne({ tokenHash: Refresh().hashToken(pair.refresh_token) }, { $set: { scopes: ['pages:read', 'pages:write'] } });
    const refreshed = await token(refreshBody(pair.refresh_token));
    expect([refreshed.status, refreshed.body.scope]).toEqual([200, 'pages:read pages:write']);
  });

  it('the scope cap narrows external exchange and refresh and never widens', async () => {
    const pair = await connect();
    expect(pair.scope).toBe('pages:read pages:write attachments:write feeds:read');
    const cli = await token(await authorizeCode('crowi-cli', CLI_REDIRECT));

    const capped = await authorizeCode();
    await savePolicy({ scopeCap: 'read' });
    const exchanged = await token(capped);
    expect(exchanged.body.scope).toBe('pages:read feeds:read');
    const refreshed = await token(refreshBody(pair.refresh_token));
    expect(refreshed.body.scope).toBe('pages:read feeds:read');
    expect((await token(refreshBody(cli.body.refresh_token, 'crowi-cli'))).body.scope).toBe('pages:read pages:write');

    await savePolicy({ scopeCap: 'read_write' });
    expect((await token(refreshBody(refreshed.body.refresh_token))).body.scope).toBe('pages:read feeds:read');

    // Nothing left under the cap: refused.
    serveWriteOnlyDocument();
    const writeOnly = await authorizeCode(EXTERNAL, EXTERNAL_REDIRECT, { scope: 'pages:write' });
    await savePolicy({ scopeCap: 'read' });
    expect((await token(writeOnly)).body).toEqual(INELIGIBLE);
  });

  it('external clients cannot use device', async () => {
    for (const status of ['pending', 'active', 'revoked'] as const) {
      await setStatus(status);
      const device = await request(app).post('/api/oauth/device/authorize').send({ client_id: EXTERNAL, scope: 'pages:read' });
      expect([status, device.status, device.body]).toEqual([status, 400, UNKNOWN]);
    }

    // An approved device row naming an external client yields no token either.
    await restore();
    const { doc, deviceCode } = await Device().createPending({
      clientId: EXTERNAL,
      requestedScopes: ['pages:read'],
      expiresAt: new Date(Date.now() + 60_000),
      interval: 5,
    });
    doc.set({ status: 'approved', userId: user._id, grantedScopes: ['pages:read'] });
    await doc.save();
    expect((await token({ grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: EXTERNAL })).body).toEqual(INELIGIBLE);

    expect((await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:read' })).status).toBe(200);
  });

  it('seeded clients ignore the external policy', async () => {
    await savePolicy({ enabled: false, allowedHosts: [], scopeCap: 'read' });
    const exchanged = await token(await authorizeCode('crowi-cli', CLI_REDIRECT, { resource: undefined }));
    expect([exchanged.status, exchanged.body.scope]).toEqual([200, 'pages:read pages:write']);
    const refreshed = await token(refreshBody(exchanged.body.refresh_token, 'crowi-cli'));
    expect([refreshed.status, refreshed.body.scope]).toEqual([200, 'pages:read pages:write']);

    const device = await request(app).post('/api/oauth/device/authorize').send({ client_id: 'crowi-cli', scope: 'pages:write' });
    expect(device.status).toBe(200);
    expect((await web('/api/oauth/device/verify').send({ user_code: device.body.user_code, action: 'approve' })).status).toBe(200);
    const deviceToken = await token({ grant_type: DEVICE_GRANT, device_code: device.body.device_code, client_id: 'crowi-cli' });
    expect([deviceToken.status, deviceToken.body.scope]).toEqual([200, 'pages:write']);
    expect((await Client().findByClientId('crowi-cli'))?.lastUsedAt).toBeNull();

    const pendingCode = await authorizeCode('crowi-cli', CLI_REDIRECT, { resource: undefined });
    await Client().deleteMany({ clientId: 'crowi-cli' });
    expect((await token(pendingCode)).body).toEqual(INELIGIBLE);
    expect((await token(refreshBody(refreshed.body.refresh_token, 'crowi-cli'))).body).toEqual(INELIGIBLE);
  });

  it('metadata and challenge advertise the permitted scope set', async () => {
    const paths = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp'];
    const advertised = async () => {
      const documents = await Promise.all(paths.map((path) => request(app).get(path)));
      const challenge = await request(app).post('/api/mcp').set('Content-Type', 'application/json').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(challenge.status).toBe(401);
      return {
        metadata: documents.map((res) => res.body.scopes_supported),
        challenge: /scope="([^"]*)"/.exec(challenge.headers['www-authenticate'])?.[1],
      };
    };
    const server = async () => (await request(app).get('/.well-known/oauth-authorization-server')).body.scopes_supported;
    const readWriteScopes = ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'];
    const readWrite = { metadata: [readWriteScopes, readWriteScopes], challenge: readWriteScopes.join(' ') };

    await clearPolicy();
    expect(await advertised()).toEqual(readWrite);
    const serverScopes = await server();

    await savePolicy();
    expect(await advertised()).toEqual(readWrite);

    await savePolicy({ scopeCap: 'read' });
    const readScopes = ['pages:read', 'feeds:read'];
    expect(await advertised()).toEqual({ metadata: [readScopes, readScopes], challenge: readScopes.join(' ') });
    expect(await server()).toEqual(serverScopes);
  });
});
