import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { EXTERNAL_OAUTH_POLICY_KEY, type ExternalOAuthPolicy, saveExternalOAuthPolicy } from 'src/service/external-oauth-policy';
import * as policyModule from 'src/service/external-oauth-policy';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

const EMAIL = 'mcp-connection@example.com';

describe('GET /api/me/mcp-connection', () => {
  let user: UserDocument;
  let webToken: string;
  let pat: string;

  const policyFilter = { ns: 'crowi', key: EXTERNAL_OAUTH_POLICY_KEY };
  const savePolicy = (policy: ExternalOAuthPolicy) => saveExternalOAuthPolicy(crowi, policy);
  const get = (token: string) => request(app).get('/api/me/mcp-connection').set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    ({ user, accessToken: webToken } = await createTestUser({ name: 'MCP Connection', username: 'mcp-connection', email: EMAIL }));
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const generated = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash: generated.tokenHash, userId: user._id, name: 'mcp-connection-pat', scopes: ['read'] });
    pat = generated.token;
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await crowi.model('Config').deleteMany(policyFilter);
    await crowi.model('PersonalAccessToken').deleteMany({ userId: user._id });
    await crowi.model('User').deleteMany({ email: EMAIL });
  });

  it('returns only the cap and, while enabled, the allowed hosts in their stored order', async () => {
    await crowi.model('Config').deleteMany(policyFilter);
    expect((await get(webToken)).body).toEqual({ scopeCap: 'read_write', externalHosts: [] });

    await savePolicy({ enabled: true, allowedHosts: ['claude.ai', 'chatgpt.com', 'ai.example.com'], scopeCap: 'read' });
    const enabled = await get(webToken);
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({ scopeCap: 'read', externalHosts: ['claude.ai', 'chatgpt.com', 'ai.example.com'] });

    await savePolicy({ enabled: false, allowedHosts: ['claude.ai'], scopeCap: 'read_write' });
    expect((await get(webToken)).body).toEqual({ scopeCap: 'read_write', externalHosts: [] });

    await crowi.model('Config').updateOne(policyFilter, { $set: { value: '{not json' } });
    expect((await get(webToken)).body).toEqual({ scopeCap: 'read', externalHosts: [] });
  });

  it('answers a web session only', async () => {
    expect((await get(pat)).status).toBe(403);
    const oauth = createJwtUtil(crowi).signOauthAccessToken({ user, scopes: ['read'], clientId: 'crowi-cli' });
    expect((await get(oauth)).status).toBe(403);
    expect((await request(app).get('/api/me/mcp-connection')).status).toBe(401);
    expect((await get(`not-a-token-${new Types.ObjectId().toHexString()}`)).status).toBe(401);
  });

  it('reports a failed policy read as 500', async () => {
    jest.spyOn(policyModule, 'readExternalOAuthPolicy').mockRejectedValueOnce(new Error('db down'));
    expect((await get(webToken)).status).toBe(500);
  });
});
