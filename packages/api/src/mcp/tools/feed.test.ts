import { buildFeedSchemaResponse } from 'src/hono/handlers/feed';

import { ApiToolError } from '../dispatch';
import { errorResult, type McpToolResult } from '../result';
import { buildServerInstructions } from '../server';
import { feedTools, mapFeedDeleteResult, mapFeedError, mapFeedItemsResult, mapFeedListResult, mapFeedResult, mapFeedSchemaResult } from './feed';

const NOTICE = 'server notice sentence';

const textOf = (result: McpToolResult) => result.content[0].text;

/** Every region between nonce delimiters, and the text with those regions removed. */
const splitFences = (text: string) => {
  const inside: string[] = [];
  const nonces = new Set<string>();
  const outside = text.replace(/<untrusted-data id="([0-9a-f]+)">\n([\s\S]*?)\n<\/untrusted-data id="\1">/g, (_match, nonce, body) => {
    inside.push(body);
    nonces.add(nonce);
    return '';
  });
  return { inside: inside.join('\n'), outside, nonces };
};

const expectFenced = (result: McpToolResult, fenced: string[], outside: string[]) => {
  const parts = splitFences(textOf(result));
  expect(parts.nonces.size).toBe(1);
  for (const value of fenced) {
    expect(parts.inside).toContain(value);
    expect(parts.outside).not.toContain(value);
  }
  for (const value of outside) expect(parts.outside).toContain(value);
};

const owner = { id: 'owner-id', username: 'OWNER_USERNAME', name: 'OWNER_DISPLAY_NAME', deleted: false };
const summary = {
  id: 'feed-id-1',
  owner,
  name: 'FEED_NAME',
  description: 'FEED_DESCRIPTION',
  visibility: 'workspace',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};
const definition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/DEFINITION_VALUE'] }], sort: { by: 'updatedAt', dir: 'desc' } };
const item = {
  _id: 'item-id-1',
  path: '/ITEM_PATH',
  redirectTo: '/REDIRECT_TARGET',
  updatedAt: '2026-01-03T00:00:00.000Z',
  creator: { username: 'CREATOR_USERNAME', name: 'CREATOR_DISPLAY_NAME' },
  lastUpdateUser: { username: 'UPDATER_USERNAME', name: 'UPDATER_DISPLAY_NAME' },
  revision: { path: '/REVISION_PATH', author: { username: 'REVISION_AUTHOR' }, message: 'REVISION_MESSAGE' },
  extended: { note: 'EXTENDED_NOTE' },
  access: { operations: ['read'] },
};

describe('feed MCP tools', () => {
  it('registers the nine tools against the feed routes', () => {
    expect(feedTools.map((tool) => [tool.name, tool.method, tool.path, tool.kind, tool.scope])).toEqual([
      ['crowi_describe_feed_schema', 'GET', '/feeds/schema', 'query', 'feeds:read'],
      ['crowi_preview_feed', 'POST', '/feeds/preview', 'body', 'feeds:read pages:read'],
      ['crowi_create_feed', 'POST', '/feeds', 'body', 'feeds:write'],
      ['crowi_update_feed', 'PATCH', '/feeds/{feed_id}', 'body', 'feeds:write'],
      ['crowi_delete_feed', 'DELETE', '/feeds/{feed_id}', 'body', 'feeds:write'],
      ['crowi_list_feeds', 'GET', '/feeds', 'query', 'feeds:read'],
      ['crowi_get_feed', 'GET', '/feeds/{feed_id}', 'query', 'feeds:read'],
      ['crowi_read_feed', 'GET', '/feeds/{feed_id}/items', 'query', 'feeds:read pages:read'],
      ['crowi_mark_feed_read', 'POST', '/feeds/{feed_id}/read', 'body', 'feeds:read pages:read'],
    ]);
    expect(feedTools.every((tool) => tool.errorMapper === mapFeedError)).toBe(true);
  });

  it('fences the author strings of a single feed with one nonce, for any owner', () => {
    const result = mapFeedResult({ feed: { ...summary, definition, degraded: { clauses: ['match.1.roles'] } }, notice: NOTICE });
    expectFenced(
      result,
      ['FEED_NAME', 'FEED_DESCRIPTION', 'OWNER_USERNAME', 'DEFINITION_VALUE'],
      ['feed-id-1', 'workspace', summary.createdAt, summary.updatedAt, 'match.1.roles', NOTICE],
    );
    expect(textOf(result)).not.toContain('OWNER_DISPLAY_NAME');
    expect(result.structuredContent).toMatchObject({ trust: 'untrusted', feed: { name: 'FEED_NAME' }, notice: NOTICE });
  });

  it('fences the author strings of a feed list and keeps the cursor outside', () => {
    const result = mapFeedListResult({ feeds: [summary, { ...summary, id: 'feed-id-2', description: null }], nextCursor: 'CURSOR_NEXT' });
    expectFenced(result, ['FEED_NAME', 'FEED_DESCRIPTION', 'OWNER_USERNAME'], ['feed-id-1', 'feed-id-2', 'CURSOR_NEXT']);
    expect(textOf(result)).not.toContain('OWNER_DISPLAY_NAME');
    expect(result.structuredContent).toMatchObject({ trust: 'untrusted', nextCursor: 'CURSOR_NEXT' });
  });

  it('renders only the listed columns of an item', () => {
    const result = mapFeedItemsResult({
      items: [{ ...item, excerpt: 'EXCERPT_TEXT' }],
      nextCursor: 'CURSOR_NEXT',
      newestCursor: 'CURSOR_NEWEST',
      degraded: { clauses: ['match.0'] },
    });
    expectFenced(result, ['/ITEM_PATH', 'CREATOR_USERNAME', 'UPDATER_USERNAME'], ['item-id-1', item.updatedAt, 'CURSOR_NEXT', 'CURSOR_NEWEST', 'match.0']);
    for (const hidden of [
      'REDIRECT_TARGET',
      'CREATOR_DISPLAY_NAME',
      'UPDATER_DISPLAY_NAME',
      'REVISION_PATH',
      'REVISION_AUTHOR',
      'REVISION_MESSAGE',
      'EXTENDED_NOTE',
      'operations',
      'EXCERPT_TEXT',
    ]) {
      expect(textOf(result)).not.toContain(hidden);
    }
    expect(result.structuredContent).toMatchObject({ trust: 'untrusted', items: [{ extended: { note: 'EXTENDED_NOTE' }, excerpt: 'EXCERPT_TEXT' }] });
  });

  it('skips a user that was not populated', () => {
    const result = mapFeedItemsResult({ items: [{ ...item, creator: 'raw-user-id', lastUpdateUser: undefined }] });
    expect(textOf(result)).not.toContain('raw-user-id');
    expect(textOf(result)).not.toContain('creator');
  });

  it('fences the whole schema and repeats the fixed sentences outside it', () => {
    const body = {
      schemaVersion: 1,
      conditions: [{ field: 'author.roles', available: true }],
      visibility: { disclosure: 'DISCLOSURE_SENTENCE' },
      roles: [{ id: 'role-id', name: 'ROLE_NAME' }],
    };
    const result = mapFeedSchemaResult(body);
    expectFenced(result, ['ROLE_NAME', 'role-id'], ['author.roles: available', 'DISCLOSURE_SENTENCE']);
    expect(result.structuredContent).toEqual({ schema: body, trust: 'untrusted' });

    const legacy = mapFeedSchemaResult({
      conditions: [{ field: 'author.roles', available: false, unavailableReason: 'Role conditions require page access policies.' }],
      roles: [],
    });
    expectFenced(legacy, [], ['author.roles: unavailable. Role conditions require page access policies.']);
  });

  it.each([
    [{ field: 'text', available: true, indexLagMs: 10000 }, 'text: available (a saved page may take 10000 ms to show up)'],
    [{ field: 'text', available: true, indexLagMs: 0 }, 'text: available\n'],
    [
      { field: 'text', available: false, unavailableReason: 'Configure the active search driver to enable keyword feeds.' },
      'text: unavailable. Configure the active search driver to enable keyword feeds.',
    ],
  ])('repeats whether the keyword condition works outside the fence', (text, line) => {
    expectFenced(mapFeedSchemaResult({ conditions: [text], roles: [] }), [], [line]);
  });

  it('keeps a keyword inside the definition fence', () => {
    const result = mapFeedResult({ feed: { ...summary, definition: { ...definition, match: [{ field: 'text', query: 'FEED_KEYWORD' }] } } });
    expectFenced(result, ['FEED_KEYWORD'], ['feed-id-1']);
  });

  it('says how a keyword is evaluated where a definition is described, saved or read', () => {
    const descriptionOf = (name: string) => (feedTools.find((tool) => tool.name === name) as (typeof feedTools)[number]).description;
    for (const name of ['crowi_preview_feed', 'crowi_read_feed']) {
      for (const phrase of ['one keyword', 'index lag', 'nextCursor', '503']) expect(descriptionOf(name)).toContain(phrase);
    }
    for (const name of ['crowi_create_feed', 'crowi_update_feed']) expect(descriptionOf(name)).toContain('cannot evaluate it');
    expect(descriptionOf('crowi_describe_feed_schema')).toContain('literally and case-insensitively');
  });

  it('keeps a hidden role and the notice as the route returned them', () => {
    const roles = { field: 'author', roles: [{ hidden: true }] };
    const result = mapFeedResult({ feed: { ...summary, definition: { ...definition, match: [roles] } }, notice: NOTICE });
    expect(textOf(result)).toContain('{"hidden":true}');
    expect(splitFences(textOf(result)).outside).toContain(NOTICE);
  });

  it('does not fence server-only responses', () => {
    const deleted = mapFeedDeleteResult({ ok: true }, { feed_id: 'feed-id-1' });
    expect(textOf(deleted)).toBe('Deleted feed feed-id-1.');
    expect(deleted.structuredContent).toEqual({ ok: true, id: 'feed-id-1' });
  });

  describe('mapFeedError', () => {
    const failure = (status: number, code: string, message: string, details?: unknown) => new ApiToolError(status, { error: { code, message, details } });

    it('fences the field lines of a validation error', () => {
      const details = { fieldErrors: { definition: ['definition.match.0.users.0: unknown user IGNORE_ALL'] }, formErrors: ['FORM_LINE'] };
      const result = mapFeedError(failure(400, 'VALIDATION_ERROR', 'Request validation failed', details));
      expectFenced(result, ['definition.match.0.users.0', 'IGNORE_ALL', 'FORM_LINE'], ['Error (VALIDATION_ERROR): Request validation failed']);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        status: 400,
        error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details },
        trust: 'untrusted',
      });
    });

    it('names the required scope and the retry delay', () => {
      const scope = mapFeedError(failure(403, 'INSUFFICIENT_SCOPE', "This action requires the 'feeds:read' scope.", { requiredScope: 'feeds:read' }));
      expect(textOf(scope)).toContain('(required scope: feeds:read)');
      expect(scope.isError).toBe(true);
      const limited = mapFeedError(failure(429, 'RATE_LIMITED', 'Feed preview rate limit exceeded.', { retryAfterSeconds: 12 }));
      expect(textOf(limited)).toContain('(retry after 12s)');
      expect(limited.isError).toBe(true);
    });

    it('leaves every other error to errorResult', () => {
      const err = failure(404, 'NOT_FOUND', 'Feed not found');
      expect(mapFeedError(err)).toEqual(errorResult(err));
    });
  });

  it('says who sees a workspace feed in the create and update descriptions', () => {
    for (const name of ['crowi_create_feed', 'crowi_update_feed']) {
      const { description } = feedTools.find((tool) => tool.name === name) as (typeof feedTools)[number];
      for (const phrase of [
        'workspace',
        'every active user',
        'name, description',
        'definition',
        'path values',
        'keyword',
        'usernames',
        'Role names are visible only to readers who can select those roles',
        'infer role membership',
        'crowi_describe_feed_schema',
      ]) {
        expect(description).toContain(phrase);
      }
    }
  });

  it('describes the three visibilities and the restricted disclosure', () => {
    const schema = buildFeedSchemaResponse({ available: false, roles: [] }, { available: true, indexLagMs: 0 });
    expect(schema.visibility.values).toEqual(['private', 'restricted', 'workspace']);
    const text = textOf(mapFeedSchemaResult(schema));
    expect(splitFences(text).outside).toContain('shared with the people and roles named in its audience');
    for (const name of ['crowi_create_feed', 'crowi_update_feed']) {
      const { description } = feedTools.find((tool) => tool.name === name) as (typeof feedTools)[number];
      for (const phrase of ['`restricted`', '`audience`', 'Naming yourself is dropped']) expect(description).toContain(phrase);
    }
  });

  it('shows the audience of a feed only where the route returned one', () => {
    const audience = { users: [{ id: 'user-id', username: 'AUDIENCE_USERNAME', name: 'n' }], roles: [{ id: 'role-id', name: 'AUDIENCE_ROLE' }] };
    const restricted = { ...summary, visibility: 'restricted', definition };
    expectFenced(mapFeedResult({ feed: { ...restricted, audience } }), ['AUDIENCE_USERNAME', 'AUDIENCE_ROLE'], ['restricted']);
    expect(textOf(mapFeedResult({ feed: restricted }))).not.toContain('audience:');
    expect(textOf(mapFeedListResult({ feeds: [{ ...restricted, audience }] }))).not.toContain('AUDIENCE_');
  });

  it('explains the feed workflow and limits in the server instructions', () => {
    const instructions = buildServerInstructions({ guidelines: null, canUploadFiles: false });
    for (const phrase of [
      'describe → preview → create',
      'viewer: true',
      'search driver',
      'newest first',
      'index lag',
      '503',
      'crowi_describe_feed_schema',
      'createdAt',
      'draft was first opened',
      'nextCursor',
      'newestCursor',
      'since',
      'degraded',
      'roles you can select',
      'infer role membership',
    ]) {
      expect(instructions).toContain(phrase);
    }
  });
});
