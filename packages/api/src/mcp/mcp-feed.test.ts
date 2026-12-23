/**
 * RFC-0027 — the feed tools through `/api/mcp`: dispatch, boundary validation, fencing and the scope matrix.
 */
import type { UserDocument } from 'src/models/user';
import { app, crowi } from 'src/test/setup';
import { createPageViaApi, createTestUser } from 'src/test/test-helpers';
import request from 'supertest';

const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/mcp-feed'] }], sort: { by: 'updatedAt', dir: 'desc' } };

type ToolResult = {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent?: {
    feed?: { id: string; name: string };
    items?: Array<{ path: string }>;
    notice?: string;
    trust?: string;
    status?: number;
    error?: { code: string };
  };
};

describe('feed tools over /api/mcp', () => {
  let owner: UserDocument;
  let other: UserDocument;
  let ownerToken: string;
  let otherToken: string;

  const issueToken = async (user: UserDocument, scopes: string[]): Promise<string> => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: user._id, name: `mcp-feed-${tokenHash.slice(0, 12)}`, scopes });
    return token;
  };

  const callMcp = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const res = await request(app)
      .post('/api/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect(res.status).toBe(200);
    const sse = String(res.headers['content-type']).includes('text/event-stream');
    const rpc = sse ? JSON.parse((res.text.split('\n').find((line) => line.startsWith('data:')) as string).slice('data:'.length)) : res.body;
    return rpc.result as ToolResult;
  };

  const created = async (token: string, args: Record<string, unknown>): Promise<string> => {
    const result = await callMcp(token, 'crowi_create_feed', args);
    expect(result.isError).toBeFalsy();
    return result.structuredContent?.feed?.id as string;
  };

  const outsideFences = (text: string) => text.replace(/<untrusted-data id="([0-9a-f]+)">\n[\s\S]*?\n<\/untrusted-data id="\1">/g, '');

  beforeAll(async () => {
    const ownerUser = await createTestUser({ name: 'Mcp Feed Owner', username: 'mcpFeedOwner', email: 'mcp-feed-owner@example.com' });
    const otherUser = await createTestUser({ name: 'Mcp Feed Other', username: 'mcpFeedOther', email: 'mcp-feed-other@example.com' });
    owner = ownerUser.user;
    other = otherUser.user;
    await crowi.model('Feed').deleteMany({});
    await createPageViaApi(ownerUser.accessToken, '/mcp-feed/page', 'body');
    ownerToken = await issueToken(owner, ['pages:read', 'feeds:write']);
    otherToken = await issueToken(other, ['pages:read', 'feeds:write']);
  });

  it('refuses unknown keys at the MCP boundary without reaching a route', async () => {
    const extra = await callMcp(ownerToken, 'crowi_create_feed', { name: 'extra', definition, extra: true });
    expect(extra.isError).toBe(true);
    expect(extra.content[0].text).toContain('Input validation error');
    expect(await crowi.model('Feed').countDocuments({ name: 'extra' })).toBe(0);

    const id = await created(ownerToken, { name: 'strict', definition });
    for (const [name, args] of [
      ['crowi_read_feed', { feed_id: id, nope: 1 }],
      ['crowi_preview_feed', { definition, since: 'abc' }],
      ['crowi_update_feed', { feed_id: id, nope: 1 }],
    ] as const) {
      const result = await callMcp(ownerToken, name, args);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Input validation error');
    }
  });

  it('dispatches an update as PATCH with feed_id in the path, then reads the feed', async () => {
    const id = await created(ownerToken, { name: 'before', definition });
    const updated = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: id, name: 'after' });
    expect(updated.isError).toBeFalsy();
    expect(updated.structuredContent?.feed).toMatchObject({ id, name: 'after' });
    const read = await callMcp(ownerToken, 'crowi_read_feed', { feed_id: id });
    expect(read.structuredContent?.items?.map((row) => row.path)).toContain('/mcp-feed/page');
  });

  it('fences the strings of an own and of another user workspace feed, with the notice outside', async () => {
    const own = await callMcp(ownerToken, 'crowi_create_feed', { name: 'OWN_SECRET_NAME', visibility: 'workspace', definition });
    const theirs = await callMcp(otherToken, 'crowi_create_feed', { name: 'THEIR_SECRET_NAME', visibility: 'workspace', definition });
    const notice = own.structuredContent?.notice as string;
    expect(notice).toBeTruthy();
    expect(outsideFences(own.content[0].text)).toContain(notice);

    for (const [result, name, username] of [
      [own, 'OWN_SECRET_NAME', 'mcpFeedOwner'],
      [theirs, 'THEIR_SECRET_NAME', 'mcpFeedOther'],
    ] as const) {
      const got = await callMcp(ownerToken, 'crowi_get_feed', { feed_id: result.structuredContent?.feed?.id });
      const text = got.content[0].text;
      expect(text).toContain(name);
      for (const value of [name, username, '/mcp-feed']) expect(outsideFences(text)).not.toContain(value);
      expect(got.structuredContent?.trust).toBe('untrusted');
    }
  });

  it('returns route validation field lines inside a fence', async () => {
    const result = await callMcp(ownerToken, 'crowi_create_feed', {
      name: 'unknown user',
      definition: { ...definition, match: [{ field: 'author', users: ['nobodyHere'] }] },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('definition.match.0');
    expect(outsideFences(result.content[0].text)).not.toContain('nobodyHere');
    expect(result.structuredContent).toMatchObject({ status: 400, trust: 'untrusted' });
  });

  describe('scope matrix', () => {
    const READ_TOOLS = ['crowi_describe_feed_schema', 'crowi_list_feeds', 'crowi_get_feed', 'crowi_preview_feed', 'crowi_read_feed'];
    const WRITE_TOOLS = ['crowi_create_feed', 'crowi_update_feed', 'crowi_delete_feed'];

    it.each([
      ['pages:read only', ['pages:read'], []],
      ['feeds:read only', ['feeds:read'], ['crowi_describe_feed_schema', 'crowi_list_feeds', 'crowi_get_feed']],
      ['feeds:read and pages:read', ['feeds:read', 'pages:read'], READ_TOOLS],
      ['feeds:write and pages:read', ['feeds:write', 'pages:read'], [...READ_TOOLS, ...WRITE_TOOLS]],
    ])('%s', async (_label, scopes, allowed) => {
      const seeded = await created(ownerToken, { name: `matrix ${scopes.join(' ')}`, definition });
      const token = await issueToken(owner, scopes);
      let writeId = seeded;
      const argsFor: Record<string, () => Record<string, unknown>> = {
        crowi_describe_feed_schema: () => ({}),
        crowi_list_feeds: () => ({}),
        crowi_get_feed: () => ({ feed_id: seeded }),
        crowi_preview_feed: () => ({ definition }),
        crowi_read_feed: () => ({ feed_id: seeded }),
        crowi_create_feed: () => ({ name: 'matrix created', definition }),
        crowi_update_feed: () => ({ feed_id: writeId, name: 'matrix renamed' }),
        crowi_delete_feed: () => ({ feed_id: writeId }),
      };
      for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) {
        const result = await callMcp(token, name, argsFor[name]());
        const succeeds = (allowed as string[]).includes(name);
        expect([name, result.isError === true]).toEqual([name, !succeeds]);
        if (!succeeds) {
          expect(result.structuredContent).toMatchObject({ status: 403, error: { code: 'INSUFFICIENT_SCOPE' } });
          expect(result.content[0].text).toContain('required scope:');
        }
        if (name === 'crowi_create_feed' && succeeds) writeId = result.structuredContent?.feed?.id as string;
      }
    });
  });
});
