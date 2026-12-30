/**
 * RFC-0027 — the feed tools through `/api/mcp`: dispatch, boundary validation, fencing and the scope matrix.
 */
import type { FeedChannelDirectory, SearchDriver } from '@crowi/plugin-api';
import type { UserDocument } from 'src/models/user';
import { DriverRegistry } from 'src/plugin/registries';
import { collectionOf, joinRole, makeRole } from 'src/test/authorization-fixtures';
import { asModelAuthority, withSearchDriver } from 'src/test/feed-services';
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

  it('returns who made and updated a page, without email addresses', async () => {
    const id = await created(ownerToken, { name: 'users', definition });
    for (const [name, args] of [
      ['crowi_preview_feed', { definition }],
      ['crowi_read_feed', { feed_id: id }],
      ['crowi_read_feed', { feed_id: id, body: true }],
    ] as const) {
      const result = await callMcp(ownerToken, name, args);
      const row = result.structuredContent?.items?.find((item) => item.path === '/mcp-feed/page');
      expect(row).toMatchObject({ creator: { username: 'mcpFeedOwner' }, lastUpdateUser: { username: 'mcpFeedOwner' } });
      expect(JSON.stringify(result)).not.toContain('mcp-feed-owner@example.com');
    }
  });

  it('updates without a version, and returns a tool error for a stale one', async () => {
    const id = await created(ownerToken, { name: 'versioned', definition });
    expect((await callMcp(ownerToken, 'crowi_update_feed', { feed_id: id, name: 'one' })).isError).toBeFalsy();
    const stale = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: id, name: 'two', version: 0 });
    expect(stale.isError).toBe(true);
    expect(stale.structuredContent).toMatchObject({ status: 409 });
    const preview = await callMcp(ownerToken, 'crowi_preview_feed', { definition });
    expect(preview.isError).toBeFalsy();
    expect(preview.structuredContent?.items?.map((row) => row.path)).toContain('/mcp-feed/page');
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

  it('saves and reads a restricted feed, without the caller in its audience', async () => {
    const third = await createTestUser({ name: 'Mcp Feed Third', username: 'mcpFeedThird', email: 'mcp-feed-third@example.com' });
    const thirdToken = await issueToken(third.user, ['pages:read', 'feeds:write']);
    const sharedIds = async (id: string) => (await crowi.model('Feed').findById(id).lean())?.sharedWith?.userIds.map(String);
    const audience = { users: ['mcpFeedOwner', 'mcpFeedOther'], roles: [] };

    const id = await created(ownerToken, { name: 'restricted', visibility: 'restricted', audience, definition });
    expect(await sharedIds(id)).toEqual([String(other._id)]);
    const updated = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: id, audience });
    expect(updated.isError).toBeFalsy();
    expect(updated.content[0].text).toContain('mcpFeedOther');
    expect(await sharedIds(id)).toEqual([String(other._id)]);

    const shared = await callMcp(otherToken, 'crowi_get_feed', { feed_id: id });
    expect(shared.isError).toBeFalsy();
    expect(shared.content[0].text).not.toContain('audience:');
    expect((await callMcp(otherToken, 'crowi_read_feed', { feed_id: id })).isError).toBeFalsy();
    expect((await callMcp(thirdToken, 'crowi_get_feed', { feed_id: id })).structuredContent).toMatchObject({ status: 404 });

    const role = await makeRole(crowi, 'mcp-feed-readers');
    const roleName = (await collectionOf('roles').findOne({ _id: role }))?.displayName as string;
    await joinRole(crowi, role, owner._id);
    await joinRole(crowi, role, third.user._id);
    await asModelAuthority(async () => {
      const byRole = await created(ownerToken, { name: 'by role', visibility: 'restricted', audience: { users: [], roles: [roleName] }, definition });
      expect((await callMcp(thirdToken, 'crowi_get_feed', { feed_id: byRole })).isError).toBeFalsy();
      expect((await callMcp(thirdToken, 'crowi_read_feed', { feed_id: byRole })).isError).toBeFalsy();
      expect((await callMcp(otherToken, 'crowi_get_feed', { feed_id: byRole })).structuredContent).toMatchObject({ status: 404 });
    });
  });

  describe('keyword conditions', () => {
    const keywordDefinition = { ...definition, match: [{ field: 'text', query: 'body' }, ...definition.match] };

    it('dispatches a text definition and keeps the cursor of an empty page', async () => {
      const page = await crowi.model('Page').findOne({ path: '/mcp-feed/page' }).lean<{ _id: { toString: () => string }; updatedAt: Date }>();
      const reached = { id: String(page?._id), updatedAt: (page?.updatedAt as Date).toISOString() };
      // Every call stops on its scan bound without a hit, each further back than the last.
      let calls = 0;
      const driver: Partial<SearchDriver> = {
        supportsAuthorizationFilter: true,
        capabilities: async () => ({ timeSort: true }),
        query: async () => {
          const next = { id: reached.id, updatedAt: new Date(Date.parse(reached.updatedAt) - calls).toISOString() };
          calls += 1;
          return { hits: [], total: 0, next };
        },
      };

      const result = await withSearchDriver(driver, () => callMcp(ownerToken, 'crowi_preview_feed', { definition: keywordDefinition }));

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.items).toEqual([]);
      expect(result.content[0].text).toContain('No matching pages.');
      expect(result.content[0].text).toContain('nextCursor: ');
    });

    it('returns a search engine failure as an error, not as no matches', async () => {
      const driver: Partial<SearchDriver> = {
        supportsAuthorizationFilter: true,
        capabilities: async () => ({ timeSort: true }),
        query: async () => {
          throw new Error('search is down');
        },
      };

      const result = await withSearchDriver(driver, () => callMcp(ownerToken, 'crowi_preview_feed', { definition: keywordDefinition }));

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ status: 503, error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });

  describe('unread, bodies, changes and mark read', () => {
    let writerToken: string;
    let token: string;
    let feedId: string;
    let pageId: string;
    let revisionId: string;

    const feedDefinition = { ...definition, match: [{ field: 'path', op: 'prefix', values: ['/mcp-read'] }] };
    type ReadItem = { _id: string; path: string; revision: { _id: string }; body?: string; changes?: { mode: string; entries: Array<{ text: string }> } };
    const read = async (args: Record<string, unknown> = {}) => {
      const result = await callMcp(token, 'crowi_read_feed', { feed_id: feedId, ...args });
      expect(result.isError).toBeFalsy();
      return { text: result.content[0].text, items: (result.structuredContent?.items ?? []) as unknown as ReadItem[] };
    };
    const mark = (pages: Array<{ page_id: string; revision_id: string }>) => callMcp(token, 'crowi_mark_feed_read', { feed_id: feedId, pages });
    const edit = async (body: string) => {
      const current = await crowi.model('Page').findById(pageId).lean<{ revision: { toString: () => string } }>();
      const res = await request(app)
        .put('/api/pages')
        .set('Authorization', `Bearer ${writerToken}`)
        .send({ page_id: pageId, revision_id: String(current?.revision), body });
      expect(res.status).toBe(200);
    };

    beforeAll(async () => {
      const writer = await createTestUser({ name: 'Mcp Feed Writer', username: 'mcpFeedWriter', email: 'mcp-feed-writer@example.com' });
      writerToken = writer.accessToken;
      await createPageViaApi(writerToken, '/mcp-read/page', '# Title\n\nfirst text');
      token = await issueToken(owner, ['pages:read', 'feeds:read']);
      feedId = await created(ownerToken, { name: 'reading', definition: feedDefinition });
    });

    it('reads the unread pages with their bodies, and marks the ones read with their revision', async () => {
      const plain = await read();
      expect(plain.text).toContain('unread: true');
      expect(plain.items[0]).not.toHaveProperty('body');

      const { text, items } = await read({ unread: true, body: true });
      expect(items[0].body).toBe('# Title\n\nfirst text');
      expect(text).toContain('first text');
      expect(outsideFences(text)).not.toContain('first text');
      pageId = items[0]._id;
      revisionId = items[0].revision._id;
      expect(text).toContain(`revisionId: ${revisionId}`);

      const marked = await mark([{ page_id: pageId, revision_id: revisionId }]);
      expect(marked.content[0].text).toBe('Marked 1 of 1 page(s) read.');
      expect((await read({ unread: true })).items).toEqual([]);
    });

    it('returns the changes since the revision read last', async () => {
      await edit('# Title\n\nfirst text\n\nsecond text');
      const { text, items } = await read({ unread: true, changes: true });
      expect(items[0].changes).toMatchObject({ mode: 'changes', entries: [{ kind: 'added', heading: 'Title', text: 'second text' }] });
      expect(items[0]).not.toHaveProperty('body');
      expect(text).toContain('- added under "Title": second text');
    });

    it('leaves a page updated after it was read unread', async () => {
      const [seen] = (await read({ unread: true })).items;
      await edit('# Title\n\nthird text');

      const result = await mark([{ page_id: pageId, revision_id: seen.revision._id }]);

      expect(result.content[0].text).toContain('Marked 0 of 1 page(s) read.');
      expect(result.content[0].text).toContain('1 page(s) not marked because they were updated after you read them.');
      expect(result.content[0].text).toContain('/mcp-read/page');
      expect((await read({ unread: true })).items).toHaveLength(1);
    });

    it('marks everything with all, and a later update is unread again', async () => {
      const all = await callMcp(token, 'crowi_mark_feed_read', { feed_id: feedId, all: true });
      expect(all.content[0].text).toBe('Marked 1 page(s) read.');
      await edit('# Title\n\nfourth text');
      expect((await read({ unread: true })).items).toHaveLength(1);
    });

    it('saves a Slack digest by channel name, for the owner with pages:read only', async () => {
      const channel = { id: 'C0000001', name: 'general', isMember: true, isPrivate: false };
      const hidden = { id: 'G0000001', name: 'dev-leads', isMember: true, isPrivate: true };
      const original = crowi.pluginRegistries;
      const feedChannel = new DriverRegistry<FeedChannelDirectory>('feed channel');
      feedChannel.register(
        'slack',
        {
          listChannels: async () => ({ ok: true, channels: [channel, hidden], truncated: false, privateChannels: 'no-email' }),
          resolveChannel: async ({ id }) => ({ ok: true, channel: id === hidden.id ? hidden : channel }),
          inspectChannel: async () => ({ ok: false, code: 'transient' }),
        },
        'test',
      );
      crowi.pluginRegistries = { ...(original as NonNullable<typeof original>), feedChannel };
      const slack = { enabled: true, channel: 'general', timing: 'daily', timeOfDay: '09:00', timeZone: 'Asia/Tokyo' };
      try {
        const saved = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: feedId, notify: { slack } });
        expect(saved.isError).toBeFalsy();
        expect(saved.structuredContent).toMatchObject({ slack: { enabled: true, channel: { id: channel.id, name: channel.name }, timeZone: 'Asia/Tokyo' } });
        const missing = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: feedId, notify: { slack: { channel: 'absent' } } });
        expect(missing.content[0].text).toContain('Private channels are not listed until your email address is confirmed');
        const picked = await callMcp(ownerToken, 'crowi_update_feed', { feed_id: feedId, notify: { slack: { channel: '#dev-leads' } } });
        expect(picked.structuredContent).toMatchObject({ slack: { channel: { id: hidden.id, isPrivate: true } } });

        const shared = await created(ownerToken, { name: 'shared reading', visibility: 'workspace', definition: feedDefinition });
        const others = await callMcp(otherToken, 'crowi_update_feed', { feed_id: shared, notify: { slack } });
        expect(others.structuredContent).toMatchObject({ status: 403, error: { code: 'FORBIDDEN' } });

        const writeOnly = await issueToken(owner, ['feeds:write']);
        const refused = await callMcp(writeOnly, 'crowi_update_feed', { feed_id: feedId, notify: { slack } });
        expect(refused.structuredContent).toMatchObject({ status: 403, error: { code: 'INSUFFICIENT_SCOPE' } });
      } finally {
        crowi.pluginRegistries = original;
      }
    });
  });

  describe('role conditions', () => {
    let admin: UserDocument;
    let token: string;
    let connector: string;
    let webToken: string;
    let roleId: string;

    const roleDefinition = { schemaVersion: 1, match: [{ field: 'author', roles: ['Mcp Role'] }], sort: { by: 'updatedAt', dir: 'desc' } };
    const textOf = (result: ToolResult) => result.content[0].text;

    beforeAll(async () => {
      const seeded = await createTestUser({ name: 'Mcp Feed Admin', username: 'mcpFeedAdmin', email: 'mcp-feed-admin@example.com', admin: true });
      admin = seeded.user;
      webToken = seeded.accessToken;
      const { createRole } = await import('src/models/role');
      const role = await createRole(crowi, { displayName: 'Mcp Role' });
      if (role.kind !== 'created') throw new Error(`role fixture: ${role.kind}`);
      roleId = role.role._id.toHexString();
      token = await issueToken(admin, ['pages:read', 'feeds:write', 'roles:read']);
      connector = await issueToken(admin, ['pages:read', 'feeds:write']);
    });

    it('lists, previews, saves and reads a visible role, and hides it from a token without roles:read', async () => {
      await asModelAuthority(async () => {
        const schema = await callMcp(token, 'crowi_describe_feed_schema');
        expect(textOf(schema)).toContain('Mcp Role');
        expect(outsideFences(textOf(schema))).not.toContain('Mcp Role');
        const preview = await callMcp(token, 'crowi_preview_feed', { definition: roleDefinition });
        expect(preview.isError).toBeFalsy();
        const saved = await request(app).post('/api/feeds').set('Authorization', `Bearer ${webToken}`).send({ name: 'web roles', definition: roleDefinition });
        expect(saved.status).toBe(201);
        const id = saved.body.feed.id as string;
        expect(textOf(await callMcp(token, 'crowi_get_feed', { feed_id: id }))).toContain('Mcp Role');
        expect((await callMcp(token, 'crowi_read_feed', { feed_id: id })).isError).toBeFalsy();
        const viaMcp = await created(token, { name: 'mcp roles', definition: roleDefinition });
        expect(textOf(await callMcp(token, 'crowi_get_feed', { feed_id: viaMcp }))).toContain('Mcp Role');

        expect(textOf(await callMcp(connector, 'crowi_describe_feed_schema'))).not.toContain('Mcp Role');
        const hidden = await callMcp(connector, 'crowi_get_feed', { feed_id: id });
        expect(textOf(hidden)).toContain('degraded clauses: match.0.roles');
        for (const value of ['Mcp Role', roleId]) expect(textOf(hidden)).not.toContain(value);
        expect(textOf(await callMcp(connector, 'crowi_read_feed', { feed_id: id }))).toContain('degraded clauses: match.0.roles');
        const refused = await callMcp(connector, 'crowi_preview_feed', { definition: roleDefinition });
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('Role is not available to the caller.');
      });
    });

    it('reports the legacy refusal', async () => {
      const schema = await callMcp(token, 'crowi_describe_feed_schema');
      expect(textOf(schema)).toContain('unavailable. Role conditions require page access policies.');
      const refused = await callMcp(token, 'crowi_create_feed', { name: 'legacy roles', definition: roleDefinition });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('Role conditions require page access policies.');
    });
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
