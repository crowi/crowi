import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import * as policyModule from 'src/service/external-oauth-policy';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';
import * as oauthResource from 'src/util/oauth-resource';
import request from 'supertest';

import * as dispatchModule from './dispatch';

const CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const PATH_PREFIX = '/mcp-external-client-test/';
const EMAIL = 'mcp-ext@example.com';
const OPEN: policyModule.ExternalOAuthPolicy = { enabled: true, allowedHosts: ['chatgpt.com'], scopeCap: 'read_write' };

const send = (payload: object, token?: string) => {
  const req = request(app).post('/api/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(payload);
};
const listTools = (token?: string) => send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, token);

const toolResult = async (token: string, name: string, args: object) => {
  const res = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, token);
  const text = String(res.headers['content-type'] ?? '').includes('text/event-stream')
    ? (res.text.split('\n').find((line) => line.startsWith('data:')) ?? '').slice('data:'.length).trim()
    : res.text;
  return JSON.parse(text).result as { isError?: boolean; structuredContent?: unknown };
};

describe('MCP external clients', () => {
  let user: UserDocument;
  const jwtUtil = createJwtUtil(crowi);
  const Client = () => crowi.model('OAuthClient');
  const bound = (scopes: string[], clientId = CLIENT_ID) =>
    jwtUtil.signOauthAccessToken({
      apiCredentialVersion: 1,
      user,
      scopes,
      clientId,
      binding: {
        issuer: oauthResource.buildIssuer(crowi) as string,
        audience: oauthResource.buildMcpResource(crowi) as string,
        familyId: `fam-${new Types.ObjectId().toHexString()}`,
      },
    });
  const savePolicy = (patch: Partial<policyModule.ExternalOAuthPolicy> = {}) => policyModule.saveExternalOAuthPolicy(crowi, { ...OPEN, ...patch });
  const createExternal = (status: 'active' | 'revoked') =>
    Client().create({ clientId: CLIENT_ID, name: CLIENT_ID, type: 'public', allowedScopes: ['pages:read', 'pages:write'], source: 'cimd', status });

  beforeAll(async () => {
    user = (await createTestUser({ name: 'MCP Ext', username: 'mcp-ext', email: EMAIL })).user;
    await runOAuthClientSeed(crowi);
  });

  beforeEach(async () => {
    await Client().deleteMany({ clientId: CLIENT_ID });
    await savePolicy();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([crowi.model('Page').deleteMany(filter), crowi.model('Revision').deleteMany(filter)]);
    await Client().deleteMany({ clientId: CLIENT_ID });
    await crowi.model('Config').deleteMany({ ns: 'crowi', key: policyModule.EXTERNAL_OAUTH_POLICY_KEY });
    await crowi.model('PersonalAccessToken').deleteMany({ userId: user._id });
    await crowi.model('User').deleteMany({ email: EMAIL });
  });

  it('a bound token of a revoked external client is refused', async () => {
    await createExternal('revoked');
    expect((await listTools(bound(['pages:read']))).status).toBe(401);
  });

  it('an external client follows table A-4 at every request and pending keeps connections', async () => {
    await createExternal('active');
    const token = bound(['pages:read']);
    const status = async () => (await listTools(token)).status;
    expect(await status()).toBe(200);

    // A row an earlier build left pending keeps its connections.
    await Client().updateOne({ clientId: CLIENT_ID }, { $set: { status: 'pending' } });
    expect(await status()).toBe(200);

    await savePolicy({ enabled: false });
    expect(await status()).toBe(401);
    await savePolicy();
    expect(await status()).toBe(200);

    await savePolicy({ allowedHosts: [] });
    expect(await status()).toBe(401);
    await savePolicy();
    expect(await status()).toBe(200);

    await Client().revokeCimdClient(CLIENT_ID, new Types.ObjectId());
    expect(await status()).toBe(401);
  });

  it('a read-only cap masks write from external tokens only', async () => {
    await createExternal('active');
    const scopes = ['pages:read', 'pages:write'];
    const create = (token: string, name: string) => toolResult(token, 'crowi_create_page', { path: `${PATH_PREFIX}${name}`, body: '# body' });
    const Page = crowi.model('Page');
    expect((await create(bound(scopes, 'crowi-cli'), 'seed')).isError).toBeFalsy();

    await savePolicy({ scopeCap: 'read' });
    const external = bound(scopes);
    expect((await toolResult(external, 'crowi_whoami', {})).structuredContent).toMatchObject({ credential: { kind: 'oauth', scopes: ['pages:read'] } });
    expect((await toolResult(external, 'crowi_get_page', { path: `${PATH_PREFIX}seed` })).isError).toBeFalsy();
    expect((await create(external, 'external')).isError).toBe(true);
    expect(await Page.findOne({ path: `${PATH_PREFIX}external` })).toBeNull();

    expect((await create(bound(scopes, 'crowi-cli'), 'seed-capped')).isError).toBeFalsy();
    expect(await Page.findOne({ path: `${PATH_PREFIX}seed-capped` })).not.toBeNull();
  });

  it('a policy read failure fails closed for external clients only', async () => {
    await createExternal('active');
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: user._id, name: 'mcp-ext-pat', scopes: ['pages:read'] });
    jest.spyOn(policyModule, 'readExternalOAuthPolicy').mockRejectedValue(new Error('db down'));
    jest.spyOn(policyModule, 'readPermittedExternalScopes').mockRejectedValue(new Error('db down'));
    const dispatch = jest.spyOn(dispatchModule, 'makeDispatch');

    expect((await listTools(bound(['pages:read']))).status).toBe(500);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await listTools(bound(['pages:read'], 'crowi-cli'))).status).toBe(200);
    expect(dispatch).toHaveBeenCalled();
    expect((await listTools(pat)).status).toBe(200);
    const anonymous = await listTools();
    expect(anonymous.status).toBe(500);
    expect(anonymous.headers['www-authenticate']).toBeUndefined();
  });
});
