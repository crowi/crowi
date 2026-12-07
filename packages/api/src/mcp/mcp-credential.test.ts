/**
 * feature-mcp-oauth-audience-acceptance — the credential boundary of `/api/mcp`.
 * Phase 1 covers the PAT path through the private dispatch context (AC-14).
 */
import type { UserDocument } from 'src/models/user';
import { app, crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

const callMcp = (token: string, payload: object) =>
  request(app)
    .post('/api/mcp')
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', `Bearer ${token}`)
    .send(payload);

const parseRpc = (res: request.Response): { result?: Record<string, unknown>; error?: unknown } => {
  if (String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
    const line = res.text.split('\n').find((l) => l.startsWith('data:'));
    if (!line) throw new Error(`No SSE data frame in response: ${res.text}`);
    return JSON.parse(line.slice('data:'.length).trim());
  }
  return res.body;
};

describe('MCP credential boundary', () => {
  const PATH_PREFIX = '/mcp-credential-test/';
  let user: UserDocument;

  beforeAll(async () => {
    user = (await createTestUser({ name: 'MCP Cred', username: 'mcp-cred', email: 'mcp-cred@example.com' })).user;
  });

  afterAll(async () => {
    const filter = { path: { $regex: `^${PATH_PREFIX}` } };
    await Promise.all([crowi.model('Page').deleteMany(filter), crowi.model('Revision').deleteMany(filter)]);
    await crowi.model('PersonalAccessToken').deleteMany({ userId: user._id });
    await crowi.model('User').deleteMany({ email: 'mcp-cred@example.com' });
  });

  const mintPat = async (scopes: string[]) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const row = await PersonalAccessToken.create({ tokenHash, userId: user._id, name: `mcp-cred-${Math.random().toString(36).slice(2)}`, scopes });
    return { token, id: row._id };
  };

  it('AC-14: a PAT write tool succeeds, crowi_whoami reports pat + its scopes, and lastUsedAt is bumped by the MCP request', async () => {
    const { token, id } = await mintPat(['write']);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    expect((await PersonalAccessToken.findById(id))?.lastUsedAt ?? null).toBeNull();

    const created = parseRpc(
      await callMcp(token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crowi_create_page', arguments: { path: `${PATH_PREFIX}created`, body: '# created over MCP' } },
      }),
    ).result as { isError?: boolean };
    expect(created.isError).toBeFalsy();
    const Page = crowi.model('Page');
    expect(await Page.findOne({ path: `${PATH_PREFIX}created` })).not.toBeNull();

    const who = parseRpc(await callMcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crowi_whoami', arguments: {} } })).result as {
      structuredContent?: unknown;
    };
    expect(who.structuredContent).toMatchObject({ credential: { kind: 'pat', scopes: ['write'] } });

    expect((await PersonalAccessToken.findById(id))?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('a narrower PAT still gets the dispatched route 403 as an isError tool result', async () => {
    const { token } = await mintPat(['pages:read']);
    const res = parseRpc(
      await callMcp(token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'crowi_create_page', arguments: { path: `${PATH_PREFIX}denied`, body: '# nope' } },
      }),
    ).result as { isError?: boolean };
    expect(res.isError).toBe(true);
    expect(await crowi.model('Page').findOne({ path: `${PATH_PREFIX}denied` })).toBeNull();
  });
});
