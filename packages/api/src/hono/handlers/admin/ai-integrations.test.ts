import crypto from 'node:crypto';

import { Types } from 'mongoose';
import request from 'supertest';

import type { UserDocument } from 'src/models/user';
import { EXTERNAL_OAUTH_POLICY_KEY } from 'src/service/external-oauth-policy';
import * as cimdResolve from 'src/service/oauth-cimd/resolve';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { buildMcpBinding, buildProtectedResourceMetadataUrl } from 'src/util/oauth-resource';

const BASE = '/api/admin/ai-integrations';
const CIMD = 'https://chatgpt.com/oauth/client.json';
const CALLBACK = 'https://chatgpt.com/connector/callback';
const HOSTILE_NAME = '<img src=x onerror=alert(1)>';

const CLIENT_KEYS = [
  'clientId',
  'source',
  'status',
  'displayName',
  'metadataHost',
  'currentMetadataName',
  'redirectUris',
  'publishedRedirectUris',
  'metadataFetchedAt',
  'allowedScopes',
  'requestedBy',
  'addedBy',
  'approvedBy',
  'revokedBy',
  'approvedAt',
  'revokedAt',
  'lastAuthorizedAt',
  'lastUsedAt',
  'createdAt',
  'connectionCount',
  'connectedUserCount',
].sort();

describe('Routes /api/admin/ai-integrations (Hono)', () => {
  const Client = () => crowi.model('OAuthClient');
  const Refresh = () => crowi.model('OAuthRefreshToken');
  const Config = () => crowi.model('Config');

  let admin: UserDocument;
  let adminToken: string;
  let member: UserDocument;
  let memberToken: string;
  let configSnapshot: ConfigRow[];
  let seededIds: string[];

  beforeAll(async () => {
    configSnapshot = await snapshotCrowiConfig(crowi);
    const adminSeed = await createTestUser({ name: 'AI Admin', username: 'aiAdmin', email: 'ai-admin@example.com', admin: true });
    admin = adminSeed.user;
    adminToken = adminSeed.accessToken;
    const memberSeed = await createTestUser({ name: 'AI Member', username: 'aiMember', email: 'ai-member@example.com' });
    member = memberSeed.user;
    memberToken = memberSeed.accessToken;
    seededIds = (await Client().find({ source: 'seeded' })).map((doc) => doc.clientId);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Client().deleteMany({ clientId: { $nin: seededIds } });
    await Refresh().deleteMany({});
    await crowi.model('PersonalAccessToken').deleteMany({ userId: admin._id });
    await Config().deleteMany({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY });
  });

  afterAll(async () => {
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  const get = (path = '') => request(app).get(`${BASE}${path}`).set(authHeaders(adminToken));
  const put = (body: object) => request(app).put(BASE).set(authHeaders(adminToken)).send(body);
  const post = (path: string, body: object) => request(app).post(`${BASE}${path}`).set(authHeaders(adminToken)).send(body);
  const policyRow = () => Config().findOne({ ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY }).lean().exec();

  /** Inserted raw so that rows the schema would refuse can be created too. */
  const clientRow = (extra: Record<string, unknown> = {}) => ({
    clientId: CIMD,
    name: CIMD,
    type: 'public',
    secretHash: null,
    redirectUris: [],
    allowedScopes: ['pages:read', 'pages:write'],
    grantTypes: ['authorization_code', 'refresh_token'],
    firstParty: false,
    trusted: false,
    source: 'cimd',
    status: 'pending',
    approvedName: null,
    approvedRedirectUris: [],
    lastMetadata: { clientName: 'ChatGPT', redirectUris: [CALLBACK], fetchedAt: new Date('2026-01-01T00:00:00Z') },
    metadataHost: 'chatgpt.com',
    requestedBy: null,
    addedBy: null,
    approvedBy: null,
    approvedAt: null,
    revokedBy: null,
    revokedAt: null,
    lastAuthorizedAt: null,
    lastUsedAt: null,
    createdAt: new Date(),
    ...extra,
  });
  const insertClient = (extra: Record<string, unknown> = {}) => Client().collection.insertOne(clientRow(extra));

  const insertTip = (extra: Record<string, unknown> = {}) =>
    Refresh().create({
      tokenHash: Refresh().hashToken(crypto.randomUUID()),
      clientId: CIMD,
      userId: member._id,
      scopes: ['pages:read'],
      expiresAt: new Date(Date.now() + 86_400_000),
      familyId: crypto.randomUUID(),
      ...extra,
    });

  it('every route refuses unauthenticated, non-admin and admin OAuth callers without writing', async () => {
    await insertClient();
    const oauthToken = createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: admin, scopes: ['read'], clientId: 'crowi-cli' });
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: admin._id, name: 'ai-integrations-boundary', scopes: ['read', 'write'] });
    const before = await Client().findOne({ clientId: CIMD }).lean().exec();

    const calls: Array<[method: 'get' | 'put' | 'post', path: string, body?: object]> = [
      ['get', ''],
      ['put', '', { enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read' }],
      ['get', '/clients'],
      ['post', '/clients', { clientId: CIMD }],
      ['post', '/clients/approve', { clientId: CIMD, publishedRedirectUris: [CALLBACK], metadataName: 'ChatGPT' }],
      ['post', '/clients/revoke', { clientId: CIMD }],
      ['get', `/connections?clientId=${encodeURIComponent(CIMD)}`],
    ];
    const add = jest.spyOn(cimdResolve, 'addOAuthClientByUrl');
    const callers: Array<[token: string | null, status: number, code: string]> = [
      [null, 401, 'AUTHENTICATION_REQUIRED'],
      [memberToken, 403, 'ADMIN_REQUIRED'],
      [pat, 403, 'ADMIN_REQUIRED'],
      [oauthToken, 403, 'ADMIN_REQUIRED'],
    ];
    for (const [method, path, body] of calls) {
      for (const [token, status, code] of callers) {
        const req = request(app)[method](`${BASE}${path}`);
        if (token) req.set('Authorization', `Bearer ${token}`);
        const res = await (body ? req.send(body) : req);
        expect([method, path, res.status, res.body.error?.code]).toEqual([method, path, status, code]);
      }
    }
    expect(add).not.toHaveBeenCalled();
    expect(await policyRow()).toBeNull();
    expect(await Client().findOne({ clientId: CIMD }).lean().exec()).toEqual(before);
  });

  it('reads the default policy and the configured endpoints', async () => {
    const binding = buildMcpBinding(crowi);
    const expected = {
      policy: { enabled: false, allowedHosts: [], scopeCap: 'read_write' },
      endpoints: { issuer: binding?.issuer, mcpUrl: binding?.resource, protectedResourceMetadataUrl: buildProtectedResourceMetadataUrl(crowi) },
    };
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expected);

    const spoofed = await get().set('Host', 'evil.example.com').set('X-Forwarded-Host', 'evil.example.com');
    expect(spoofed.body).toEqual(expected);

    jest.spyOn(crowi, 'getBaseUrl').mockReturnValue(null);
    jest.replaceProperty(crowi, 'node_env', 'production');
    const unconfigured = await get();
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.body.endpoints).toBeNull();
  });

  it('saves a whole normalized policy and maps validation errors to fieldErrors', async () => {
    const saved = await put({ enabled: true, allowedHosts: [' ChatGPT.com ', 'claude.ai', 'claude.ai'], scopeCap: 'read' });
    const policy = { enabled: true, allowedHosts: ['chatgpt.com', 'claude.ai'], scopeCap: 'read' };
    expect(saved.status).toBe(200);
    expect(saved.body.policy).toEqual(policy);
    expect((await get()).body.policy).toEqual(policy);

    const invalid = await put({ enabled: false, allowedHosts: ['*.example.com'], scopeCap: 'read_write' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { fieldErrors: { allowedHosts: ['invalid'] }, formErrors: [] } });
    expect(invalid.text).not.toContain('*.example.com');

    expect((await put({ enabled: true })).status).toBe(400);
    expect((await get()).body.policy).toEqual(policy);

    jest.spyOn(crowi.getConfigService(), 'saveConfigValue').mockRejectedValueOnce(new Error('db down'));
    const failed = await put({ enabled: false, allowedHosts: [], scopeCap: 'read' });
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('lists seeded and metadata-document clients with inventory fields as text', async () => {
    const gone = new Types.ObjectId();
    await insertClient({
      status: 'active',
      approvedName: HOSTILE_NAME,
      approvedRedirectUris: [CALLBACK],
      lastMetadata: { clientName: 'Renamed', redirectUris: [CALLBACK, 'https://chatgpt.com/new'], fetchedAt: new Date('2026-02-01T00:00:00Z') },
      requestedBy: member._id,
      addedBy: gone,
      approvedBy: admin._id,
      approvedAt: new Date('2026-01-02T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const unapproved = 'https://claude.ai/oauth/client.json';
    await insertClient({ clientId: unapproved, metadataHost: 'claude.ai', createdAt: new Date('2025-01-01T00:00:00Z') });
    const unchanged = 'https://same.example.com/client.json';
    await insertClient({ clientId: unchanged, status: 'active', approvedName: 'ChatGPT', createdAt: new Date('2024-01-01T00:00:00Z') });
    await insertClient({ clientId: 'https://nosource.example.com/c', source: undefined });
    await insertClient({ clientId: 'https://archived.example.com/c', status: 'archived' });
    await insertClient({ clientId: 'https://trusted.example.com/c', trusted: true });
    await insertClient({ clientId: 'https://ported.example.com:8443/c' });

    const res = await get('/clients');
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(false);
    const { clients } = res.body;
    expect(clients.map((client: { source: string }) => client.source)).toEqual([...seededIds.map(() => 'seeded'), 'cimd', 'cimd', 'cimd']);
    expect(clients.map((client: { clientId: string }) => client.clientId).slice(seededIds.length)).toEqual([CIMD, unapproved, unchanged]);
    for (const client of clients) expect(Object.keys(client).sort()).toEqual(CLIENT_KEYS);
    expect(res.text).not.toMatch(/secretHash|tokenHash|familyId/);

    const byId = new Map(clients.map((client: { clientId: string }) => [client.clientId, client]));
    expect(byId.get(CIMD)).toMatchObject({
      displayName: HOSTILE_NAME,
      metadataHost: 'chatgpt.com',
      currentMetadataName: 'Renamed',
      redirectUris: [CALLBACK],
      publishedRedirectUris: [CALLBACK, 'https://chatgpt.com/new'],
      metadataFetchedAt: '2026-02-01T00:00:00.000Z',
      requestedBy: { id: member._id.toString(), name: 'AI Member', username: 'aiMember' },
      addedBy: { id: gone.toString(), name: null, username: null },
      approvedBy: { id: admin._id.toString(), name: 'AI Admin', username: 'aiAdmin' },
      revokedBy: null,
      approvedAt: '2026-01-02T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(byId.get(unapproved)).toMatchObject({ displayName: null, currentMetadataName: 'ChatGPT', redirectUris: [] });
    expect(byId.get(unchanged)).toMatchObject({ displayName: 'ChatGPT', currentMetadataName: null });
    const cli = await Client().findByClientId('crowi-cli');
    expect(byId.get('crowi-cli')).toMatchObject({
      displayName: cli?.name,
      redirectUris: [...(cli?.redirectUris ?? [])],
      publishedRedirectUris: null,
      currentMetadataName: null,
      lastAuthorizedAt: null,
      lastUsedAt: null,
    });

    await Client().deleteMany({ clientId: { $nin: seededIds } });
    await Client().collection.insertMany(
      Array.from({ length: 201 - seededIds.length }, (_, index) => clientRow({ clientId: `https://bulk.example.com/${index}` })),
    );
    const full = await get('/clients');
    expect(full.body.truncated).toBe(true);
    expect(full.body.clients).toHaveLength(200);
  });

  it('counts live connections per family and user from refresh tips', async () => {
    await insertClient({ status: 'revoked' });
    const forked = crypto.randomUUID();
    await insertTip({ familyId: forked });
    await insertTip({ familyId: forked });
    await insertTip();
    await insertTip({ revokedAt: new Date() });
    await insertTip({ rotatedTo: 'successor' });
    await insertTip({ expiresAt: new Date(Date.now() - 1000) });
    const familyless = await insertTip();
    await Refresh().collection.updateOne({ _id: familyless._id }, { $unset: { familyId: '' } });

    const countsOf = async () => {
      const res = await get('/clients');
      const client = res.body.clients.find((row: { clientId: string }) => row.clientId === CIMD);
      return { connectionCount: client.connectionCount, connectedUserCount: client.connectedUserCount };
    };
    expect(await countsOf()).toEqual({ connectionCount: 2, connectedUserCount: 1 });
    await insertTip({ userId: admin._id });
    expect(await countsOf()).toEqual({ connectionCount: 3, connectedUserCount: 2 });
  });

  it('maps every add-by-URL outcome to its response', async () => {
    const add = jest.spyOn(cimdResolve, 'addOAuthClientByUrl');
    const send = async (kind: cimdResolve.AddOAuthClientByUrlResult['kind']) => {
      add.mockResolvedValueOnce({ kind });
      return post('/clients', { clientId: CIMD });
    };

    for (const kind of ['added', 'approved', 'updated'] as const) {
      const res = await send(kind);
      expect([res.status, res.body]).toEqual([200, { outcome: kind, clientId: CIMD }]);
    }
    const [, passedClientId, passedAdminId] = add.mock.calls[0];
    expect(passedClientId).toBe(CIMD);
    expect(passedAdminId).toBeInstanceOf(Types.ObjectId);
    expect(passedAdminId.toString()).toBe(admin._id.toString());

    const invalid = await send('invalid-client-id');
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: { fieldErrors: { clientId: ['invalid'] }, formErrors: [] } });

    for (const kind of ['seeded', 'revoked', 'disabled', 'host-not-allowed', 'invalid-document', 'unusable-record'] as const) {
      const res = await send(kind);
      expect([res.status, res.body.error.code, res.body.error.reason]).toEqual([409, 'CONFLICT', kind]);
    }

    const unavailable = await send('unavailable');
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', feature: 'client-metadata' });

    add.mockRejectedValueOnce(new Error('db down'));
    const failed = await post('/clients', { clientId: CIMD });
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('approves only the pending metadata the administrator saw', async () => {
    const second = 'https://chatgpt.com/second';
    const seen = { clientId: CIMD, publishedRedirectUris: [second, CALLBACK, second], metadataName: 'ChatGPT' };
    const stored = async () => (await Client().findByClientId(CIMD))?.toObject();
    const approve = (body: object = seen) => post('/clients/approve', body);

    // A revalidation that only advances `fetchedAt` does not invalidate what was seen.
    await insertClient({ lastMetadata: { clientName: 'ChatGPT', redirectUris: [CALLBACK, second], fetchedAt: new Date() } });

    for (const changed of [{ publishedRedirectUris: [CALLBACK] }, { metadataName: 'Other' }]) {
      const res = await approve({ ...seen, ...changed });
      expect([res.status, res.body.error.reason]).toEqual([409, 'metadata-changed']);
    }
    expect((await stored())?.status).toBe('pending');

    const ok = await approve();
    expect([ok.status, ok.body]).toEqual([200, { clientId: CIMD, status: 'active' }]);
    expect(await stored()).toMatchObject({ status: 'active', approvedName: 'ChatGPT', approvedRedirectUris: [CALLBACK, second], approvedBy: admin._id });

    for (const status of ['active', 'revoked']) {
      await Client().updateOne({ clientId: CIMD }, { $set: { status } });
      const res = await approve({ ...seen, metadataName: 'stale' });
      expect([res.status, res.body.error.reason]).toEqual([409, 'wrong-state']);
    }

    // Returned to pending after a redirect change: the new set replaces the snapshot.
    const moved = 'https://chatgpt.com/moved';
    await Client().updateOne({ clientId: CIMD }, { $set: { status: 'pending', 'lastMetadata.redirectUris': [moved] } });
    expect((await approve({ ...seen, publishedRedirectUris: [moved] })).status).toBe(200);
    expect((await stored())?.approvedRedirectUris).toEqual([moved]);

    for (const clientId of ['crowi-cli', 'https://nowhere.example.com/c']) {
      const res = await approve({ ...seen, clientId });
      expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    }
  });

  it('revokes a client and lists its connections grouped by family', async () => {
    const revoke = (clientId: string) => post('/clients/revoke', { clientId });
    for (const status of ['pending', 'active']) {
      await Client().deleteMany({ clientId: CIMD });
      await insertClient({ status });
      const tip = await insertTip();
      const res = await revoke(CIMD);
      expect([res.status, res.body]).toEqual([200, { clientId: CIMD, status: 'revoked' }]);
      expect((await Client().findByClientId(CIMD))?.revokedBy?.toString()).toBe(admin._id.toString());
      expect((await Refresh().findById(tip._id))?.revokedAt).toBeNull();
    }
    const again = await revoke(CIMD);
    expect([again.status, again.body.error.reason]).toEqual([409, 'wrong-state']);
    for (const clientId of ['crowi-cli', 'https://nowhere.example.com/c']) expect((await revoke(clientId)).status).toBe(404);

    await Refresh().deleteMany({});
    const unrecorded = 'https://unrecorded.example.com/c';
    const resource = 'https://wiki.example.com/api/mcp';
    const familyId = crypto.randomUUID();
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    await insertTip({ clientId: unrecorded, familyId, createdAt: at(1), authorizedAt: at(0) });
    await insertTip({ clientId: unrecorded, familyId, createdAt: at(5), authorizedAt: at(0), scopes: ['pages:read', 'pages:write'], resource });
    await insertTip({ clientId: unrecorded, userId: admin._id, createdAt: at(3) });

    const list = () => get(`/connections?clientId=${encodeURIComponent(unrecorded)}`);
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(false);
    expect(res.body.connections).toEqual([
      {
        user: { id: member._id.toString(), name: 'AI Member', username: 'aiMember' },
        resource,
        scopes: ['pages:read', 'pages:write'],
        authorizedAt: at(0).toISOString(),
        lastRefreshedAt: at(5).toISOString(),
        expiresAt: expect.any(String),
      },
      {
        user: { id: admin._id.toString(), name: 'AI Admin', username: 'aiAdmin' },
        resource: null,
        scopes: ['pages:read'],
        authorizedAt: at(3).toISOString(),
        lastRefreshedAt: at(3).toISOString(),
        expiresAt: expect.any(String),
      },
    ]);
    expect(res.text).not.toMatch(/secretHash|tokenHash|familyId/);

    await Refresh().insertMany(
      Array.from({ length: 498 }, (_, index) => ({
        tokenHash: `bulk-${index}`,
        clientId: unrecorded,
        userId: member._id,
        scopes: ['pages:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        familyId: `bulk-${index}`,
      })),
    );
    const full = await list();
    expect(full.body.truncated).toBe(true);

    expect((await get('/connections')).status).toBe(400);
    expect((await get('/connections?clientId=')).status).toBe(400);
  });
});
