import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FeedDefinitionSchema } from '@crowi/api-contract';
import type { Command } from 'commander';

import { createProgram } from '../cli';
import { upsertProfile } from '../lib/config';
import { type CliError, EXIT, setRefreshHook } from '../lib/http';
import { DELETED_USER_LABEL } from './_shared';

const jsonResponse = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }) as Response;
const errBody = (code: string, message: string, details?: unknown) => ({ error: { code, message, ...(details === undefined ? {} : { details }) } });

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit?]>;
let answer: (url: URL) => Response;
const originalFetch = global.fetch;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let tmpRoot: string;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');
const err = () => stderr.mock.calls.map((c) => String(c[0])).join('');
const calls = () => fetchMock.mock.calls.filter((c) => !c[0].endsWith('/app/info'));
const request = () => {
  const [url, init] = calls()[0];
  return { url: new URL(url), method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) };
};

const feed = (over: Record<string, unknown> = {}) => ({
  id: 'f1',
  name: 'Reports',
  description: null,
  visibility: 'private',
  owner: { id: 'u1', username: 'alice', name: 'Alice', deleted: false },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  definition: { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/team/'] }], sort: { by: 'updatedAt', dir: 'desc' } },
  ...over,
});
const items = (over: Record<string, unknown> = {}) => ({
  items: [{ _id: 'p1', path: '/team/a', updatedAt: '2026-01-02T03:04:05.000Z', lastUpdateUser: { _id: 'u1', username: 'alice', name: 'Alice' } }],
  ...over,
});

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-feed-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  answer = () => jsonResponse(200, {});
  fetchMock = jest.fn(async (url: string) => (url.endsWith('/app/info') ? jsonResponse(200, { version: '2.0.1' }) : answer(new URL(url))));
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:read' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  global.fetch = originalFetch;
  stdout.mockRestore();
  stderr.mockRestore();
  setRefreshHook(undefined);
});

function program(): Command {
  const root = createProgram();
  const quiet = { writeOut: () => undefined, writeErr: () => undefined };
  const silence = (command: Command) => {
    command.exitOverride();
    command.configureOutput(quiet);
    command.commands.forEach(silence);
  };
  silence(root);
  return root;
}
const run = (...args: string[]) => program().parseAsync(args, { from: 'user' });
const fail = (...args: string[]): Promise<CliError> =>
  run(...args).then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e as CliError,
  );
const file = (content: string) => {
  const path = join(tmpRoot, 'definition.json');
  writeFileSync(path, content);
  return path;
};
const DEFINITION = { schemaVersion: 1, match: [{ field: 'depth', min: 2 }], sort: { by: 'updatedAt', dir: 'desc' } };

describe('registration', () => {
  it('registers the ten subcommands and their flags', () => {
    const group = createProgram().commands.find((c) => c.name() === 'feed');
    const flags = Object.fromEntries((group?.commands ?? []).map((c) => [c.name(), c.options.map((o) => o.long)]));
    const source = ['--file', '--stdin', '--path-glob', '--path-prefix', '--author', '--author-role', '--last-updater', '--within', '--text'];
    const format = ['--format', '--template'];
    expect(Object.keys(flags).sort()).toEqual(['create', 'delete', 'edit', 'list', 'mark-read', 'notify', 'preview', 'read', 'schema', 'show']);
    expect(flags.list).toEqual(expect.arrayContaining(['--scope', '--limit', '--cursor', ...format]));
    expect(flags.read).toEqual(expect.arrayContaining(['--since', '--cursor', '--limit', '--unread', '--body', '--changes', ...format]));
    expect(flags['mark-read']).toEqual(['--all', '--cursor']);
    expect(flags.notify).toEqual(['--crowi', '--slack', '--channel', '--timing', '--time', '--timezone', '--content', '--page-scope']);
    expect(flags.preview).toEqual(expect.arrayContaining([...source, '--limit', '--cursor', ...format]));
    const share = ['--share-with-user', '--share-with-role'];
    expect(flags.create).toEqual(expect.arrayContaining([...source, ...share, '--name', '--description', '--visibility']));
    expect(flags.edit).toEqual(expect.arrayContaining([...source, ...share, '--name', '--description', '--clear-description', '--visibility']));
    expect([flags.show, flags.delete, flags.schema]).toEqual([[], [], []]);
  });
});

describe('definition sources', () => {
  it('builds the definition from the condition flags', async () => {
    answer = () => jsonResponse(201, { feed: feed() });
    await run(
      'feed',
      'create',
      '--name',
      'Reports',
      '--path-glob',
      '/user/*/memo',
      '--path-glob',
      '/team/*',
      '--path-prefix',
      '/project/',
      '--author',
      'alice',
      '--author',
      'bob',
      '--last-updater',
      'carol',
      '--within',
      '14d',
    );
    expect(request()).toMatchObject({ method: 'POST' });
    expect(request().url.pathname).toBe('/api/feeds');
    expect(request().body).toEqual({
      name: 'Reports',
      visibility: 'private',
      definition: {
        schemaVersion: 1,
        match: [
          { field: 'path', op: 'glob', values: ['/user/*/memo', '/team/*'] },
          { field: 'path', op: 'prefix', values: ['/project/'] },
          { field: 'author', users: ['alice', 'bob'] },
          { field: 'lastUpdater', users: ['carol'] },
          { field: 'updatedAt', after: { within: '14d' } },
        ],
        sort: { by: 'updatedAt', dir: 'desc' },
      },
    });
  });

  it('adds the trimmed --text keyword to the other conditions, or sends it alone', async () => {
    answer = () => jsonResponse(200, items());
    await run('feed', 'preview', '--text', '  release notes ', '--path-prefix', '/team/');
    expect(request().body.definition.match).toEqual([
      { field: 'path', op: 'prefix', values: ['/team/'] },
      { field: 'text', query: 'release notes' },
    ]);
    fetchMock.mockClear();
    await run('feed', 'preview', '--text', 'release');
    expect(request().body.definition.match).toEqual([{ field: 'text', query: 'release' }]);
  });

  it('replaces the whole definition when edit is given --text', async () => {
    answer = () => jsonResponse(200, { feed: feed() });
    await run('feed', 'edit', 'f1', '--text', 'release');
    expect(request().body).toEqual({ definition: { schemaVersion: 1, match: [{ field: 'text', query: 'release' }], sort: { by: 'updatedAt', dir: 'desc' } } });
  });

  it.each([
    ['a second --text', ['--text', 'a', '--text', 'b'], 'only once'],
    ['both --file and --text', ['--file', 'x.json', '--text', 'a'], 'only one definition source'],
    ['a blank keyword', ['--text', '  '], 'definition.match.0.query'],
    ['a control character in the keyword', ['--text', 'a\tb'], 'definition.match.0.query'],
    ['a keyword over the limit', ['--text', 'a'.repeat(201)], 'definition.match.0.query'],
  ])('refuses %s without a round trip', async (_label, args, message) => {
    const e = await fail('feed', 'preview', ...args);
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain(message);
    expect(calls()).toHaveLength(0);
  });

  it('shows why a keyword feed is refused, and keeps the continuation of an empty page', async () => {
    const reason = 'definition.match.0.field: Keyword feeds require a rebuilt search index. Ask an administrator to run crowi-admin rebuild search.';
    answer = () => jsonResponse(400, errBody('VALIDATION_ERROR', 'Request validation failed', { fieldErrors: { definition: [reason] } }));
    const refused = await fail('feed', 'preview', '--text', 'a');
    expect([refused.exitCode, refused.message]).toEqual([EXIT.INVALID, reason]);

    answer = () => jsonResponse(503, errBody('SERVICE_UNAVAILABLE', 'Feed evaluation is unavailable. Try again.'));
    const down = await fail('feed', 'preview', '--text', 'a');
    expect(down.message).toContain('Feed evaluation is unavailable');

    answer = () => jsonResponse(200, items({ items: [], nextCursor: 'CURSOR' }));
    await run('feed', 'read', 'f1');
    expect(out()).toContain('Continue: crowi feed read f1 --cursor CURSOR');
  });

  it('reads the definition from --file', async () => {
    answer = () => jsonResponse(200, items());
    await run('feed', 'preview', '--file', file(JSON.stringify(DEFINITION)));
    expect(request().body.definition).toEqual(DEFINITION);
  });

  it.each([
    ['both --file and flags', ['--file', 'x.json', '--within', '1d'], 'only one definition source'],
    ['both --stdin and --file', ['--stdin', '--file', 'x.json'], 'only one definition source'],
    ['no source', [], 'give a definition'],
    ['an unreadable file', ['--file', '/nonexistent/definition.json'], 'cannot read --file'],
  ])('refuses %s without a round trip', async (_label, args, message) => {
    const e = await fail('feed', 'preview', ...args);
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain(message);
    expect(calls()).toHaveLength(0);
  });

  it.each([
    ['not JSON', '{', 'not valid JSON'],
    ['not an object', '[]', 'must be a JSON object'],
  ])('refuses a file that is %s', async (_label, content, message) => {
    const e = await fail('feed', 'preview', '--file', file(content));
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain(message);
  });
});

describe('create and edit', () => {
  // The CLI reads neither `version` nor `count`, so it sends no version and works against responses without them.
  it('previews and edits without a version or a count', async () => {
    answer = () => jsonResponse(200, items());
    await run('feed', 'preview', '--path-prefix', '/a');
    expect(out()).toContain('/team/a');
    fetchMock.mockClear();
    answer = () => jsonResponse(200, { feed: feed() });
    await run('feed', 'edit', 'f1', '--name', 'Renamed');
    expect(request().body).toEqual({ name: 'Renamed' });
  });

  it('sends description: null for --clear-description and {} when nothing is given', async () => {
    answer = () => jsonResponse(200, { feed: feed() });
    await run('feed', 'edit', 'f1', '--clear-description');
    expect(request()).toMatchObject({ method: 'PATCH', body: { description: null } });
    fetchMock.mockClear();
    await run('feed', 'edit', 'f1');
    expect(request().body).toEqual({});
  });

  it.each([
    ['create', ['feed', 'create', '--name', 'n', '--path-prefix', '/a'], 'Created feed f1'],
    ['edit', ['feed', 'edit', 'f1', '--visibility', 'workspace'], 'Updated feed f1'],
  ])('%s prints the disclosure notice', async (_label, args, first) => {
    answer = () => jsonResponse(200, { feed: feed({ visibility: 'workspace' }), notice: 'Everyone can see this feed.' });
    await run(...args);
    expect(out()).toContain(first);
    expect(out()).toContain('Everyone can see this feed.');
  });

  it('prints the raw response with --json', async () => {
    const body = { feed: feed(), notice: 'seen' };
    answer = () => jsonResponse(201, body);
    await run('feed', 'create', '--name', 'n', '--path-prefix', '/a', '--json');
    expect(JSON.parse(out())).toEqual(body);
  });

  it('deletes by id', async () => {
    answer = () => jsonResponse(200, { ok: true });
    await run('feed', 'delete', 'f1');
    expect(request()).toMatchObject({ method: 'DELETE' });
    expect(out()).toBe('Deleted feed f1.\n');
  });
});

describe('restricted audience', () => {
  const audience = {
    users: [{ id: 'u2', username: 'bob', name: 'Bob', deleted: false }],
    roles: [{ id: 'a'.repeat(24), name: 'Design' }, { hidden: true }],
  };

  it('sends the repeated share flags as the audience, leaving naming yourself to the server', async () => {
    answer = () => jsonResponse(201, { feed: feed({ visibility: 'restricted' }) });
    const users = ['--share-with-user', 'alice', '--share-with-user', 'bob'];
    await run('feed', 'create', '--name', 'n', '--path-prefix', '/a', '--visibility', 'restricted', ...users, '--share-with-role', 'Design');

    expect(request().body.visibility).toBe('restricted');
    expect(request().body.audience).toEqual({ users: ['alice', 'bob'], roles: ['Design'] });
  });

  it('replaces the whole audience on edit, with or without --visibility', async () => {
    answer = () => jsonResponse(200, { feed: feed({ visibility: 'restricted' }) });
    await run('feed', 'edit', 'f1', '--share-with-role', 'Design');
    expect(request().body).toEqual({ audience: { users: [], roles: ['Design'] } });

    fetchMock.mockClear();
    await run('feed', 'edit', 'f1', '--visibility', 'restricted', '--share-with-user', 'bob');
    expect(request().body).toEqual({ visibility: 'restricted', audience: { users: ['bob'], roles: [] } });
  });

  it.each([
    ['create without --visibility', ['feed', 'create', '--name', 'n', '--path-prefix', '/a', '--share-with-user', 'bob']],
    ['create as workspace', ['feed', 'create', '--name', 'n', '--path-prefix', '/a', '--visibility', 'workspace', '--share-with-role', 'Design']],
    ['edit to private', ['feed', 'edit', 'f1', '--visibility', 'private', '--share-with-user', 'bob']],
  ])('refuses the share flags on %s without a round trip', async (_label, args) => {
    const e = await fail(...args);

    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toBe('--share-with-user and --share-with-role need --visibility restricted');
    expect(calls()).toHaveLength(0);
  });

  it('refuses more than 50 users and roles before the round trip', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ['--share-with-user', `user${i}`]).flat();
    const e = await fail('feed', 'edit', 'f1', ...many);

    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain('at most 50 users and roles together');
    expect(calls()).toHaveLength(0);
  });

  it('shows the audience to the owner', async () => {
    answer = () => jsonResponse(200, { feed: feed({ visibility: 'restricted', audience }) });
    await run('feed', 'show', 'f1');

    expect(out()).toContain('visibility: restricted\naudience: {');
    expect(out()).toContain('"username": "bob"');
    expect(out()).toContain('"name": "Design"');
    expect(out()).toContain('"hidden": true');
  });

  it('shows no audience line when the response carries none', async () => {
    answer = () => jsonResponse(200, { feed: feed({ visibility: 'restricted' }) });
    await run('feed', 'show', 'f1');

    expect(out()).toContain('visibility: restricted');
    expect(out()).not.toContain('audience');
  });
});

describe('validation', () => {
  it.each([
    [['--name', 'n', '--path-prefix', 'a'], 'definition.match.0.values.0: '],
    [['--name', 'n', '--path-prefix', '/a\tb'], 'definition.match.0.values.0: must not contain control characters'],
    [['--name', 'bad\u007fname', '--path-prefix', '/a'], 'name: must not contain control characters'],
    [['--name', 'n', '--description', 'x'.repeat(501), '--path-prefix', '/a'], 'description: '],
  ])('rejects %j before the round trip', async (args, message) => {
    const e = await fail('feed', 'create', ...args);
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain(message);
    expect(calls()).toHaveLength(0);
  });

  it('names the field of an unknown condition in a file', async () => {
    const e = await fail('feed', 'preview', '--file', file(JSON.stringify({ ...DEFINITION, match: [{ field: 'nope' }] })));
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toContain('definition.match.0.field: ');
  });

  it('prints the field lines of a server 400 as they are', async () => {
    const details = { fieldErrors: { definition: ['definition.match.0.users.0: no user named "zed"'] }, formErrors: ['second line'] };
    answer = () => jsonResponse(400, errBody('VALIDATION_ERROR', 'Request validation failed', details));
    const e = await fail('feed', 'create', '--name', 'n', '--author', 'zed');
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(e.message).toBe('definition.match.0.users.0: no user named "zed"; second line');
  });
});

describe('refusals', () => {
  it('hints the full login scope on INSUFFICIENT_SCOPE', async () => {
    answer = () => jsonResponse(403, errBody('INSUFFICIENT_SCOPE', 'Insufficient scope'));
    const e = await fail('feed', 'list');
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toContain('crowi login --scope "pages:read pages:write feeds:read feeds:write"');
  });

  it('keeps the server message of the owner-only 403', async () => {
    answer = () => jsonResponse(403, errBody('FORBIDDEN', 'Only the feed owner can modify this feed'));
    const e = await fail('feed', 'delete', 'f1');
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toBe('Only the feed owner can modify this feed');
  });

  it.each([
    ['schema', ['feed', 'schema']],
    ['list', ['feed', 'list']],
    ['preview', ['feed', 'preview', '--within', '1d']],
    ['create', ['feed', 'create', '--name', 'n', '--within', '1d']],
  ])('reads a 404 of %s as a server without feeds', async (name, args) => {
    answer = () => jsonResponse(404, errBody('NOT_FOUND', 'Not found'));
    const e = await fail(...args);
    expect(e.message).toContain(`may not support \`feed ${name}\``);
    expect(e.exitCode).toBe(EXIT.NOT_FOUND);
  });

  it.each([
    ['show', ['feed', 'show', 'f9']],
    ['read', ['feed', 'read', 'f9']],
    ['edit', ['feed', 'edit', 'f9']],
    ['delete', ['feed', 'delete', 'f9']],
  ])('reads a 404 of %s as a missing feed', async (_name, args) => {
    answer = () => jsonResponse(404, errBody('NOT_FOUND', 'Feed not found'));
    const e = await fail(...args);
    expect(e.message).toBe('feed not found: f9');
    expect(e.exitCode).toBe(EXIT.NOT_FOUND);
  });

  it('keeps the exit codes of a rate limit and a timeout', async () => {
    answer = () => jsonResponse(429, errBody('RATE_LIMITED', 'slow down'));
    expect((await fail('feed', 'preview', '--within', '1d')).exitCode).toBe(EXIT.GENERAL);
    answer = () => jsonResponse(503, errBody('SERVICE_UNAVAILABLE', 'Feed evaluation timed out'));
    expect((await fail('feed', 'read', 'f1')).exitCode).toBe(EXIT.UNAVAILABLE);
  });
});

describe('output', () => {
  it('prints Continue and Newest on a first page, without --since', async () => {
    answer = () => jsonResponse(200, items({ nextCursor: 'NEXT', newestCursor: 'NEW' }));
    await run('feed', 'read', 'f1');
    expect(out()).toBe('/team/a  2026-01-02T03:04:05.000Z  alice\nContinue: crowi feed read f1 --cursor NEXT\nNewest: NEW\n');
  });

  it('keeps --since on the Continue line and sends it', async () => {
    answer = () => jsonResponse(200, items({ nextCursor: 'NEXT' }));
    await run('feed', 'read', 'f1', '--since', 'OLD', '--limit', '1');
    expect(request().url.pathname).toBe('/api/feeds/f1/items');
    expect(request().url.searchParams.get('since')).toBe('OLD');
    expect(request().url.searchParams.get('limit')).toBe('1');
    expect(out()).toContain('Continue: crowi feed read f1 --since OLD --cursor NEXT\n');
  });

  it.each([
    ['human', ['--format', 'human'], '/team/a  2026-01-02T03:04:05.000Z  alice'],
    ['table', ['--format', 'table'], 'lastUpdateUser'],
    ['template', ['--template', '{{path}}|{{lastUpdateUser.username}}'], '/team/a|alice'],
    ['json', ['--format', 'json'], '"nextCursor": "NEXT"'],
  ])('reads with %s output', async (mode, args, expected) => {
    answer = () => jsonResponse(200, items({ nextCursor: 'NEXT' }));
    await run('feed', 'read', 'f1', ...args);
    expect(out()).toContain(expected);
    expect(out().includes('Continue:')).toBe(mode === 'human');
  });

  it('keeps an item excerpt in --json and out of the human and table columns', async () => {
    const body = items();
    const withExcerpt = items({ items: body.items.map((row) => ({ ...row, excerpt: 'EXCERPT_TEXT' })) });
    answer = () => jsonResponse(200, withExcerpt);
    await run('feed', 'read', 'f1', '--json');
    expect(JSON.parse(out())).toEqual(withExcerpt);
    for (const format of ['human', 'table']) {
      stdout.mockClear();
      await run('feed', 'read', 'f1', '--format', format);
      expect(out()).toContain('/team/a');
      expect(out()).not.toContain('EXCERPT');
      expect(out()).not.toContain('excerpt');
    }
  });

  it('labels a deleted owner in the list table, not in --json or --template', async () => {
    answer = () => jsonResponse(200, { feeds: [feed({ owner: { id: 'u1', username: 'alice', name: 'Alice', deleted: true } })] });
    await run('feed', 'list', '--format', 'table');
    expect(out()).toContain(DELETED_USER_LABEL);
    expect(out()).not.toContain('alice');
    for (const args of [['--json'], ['--template', '{{owner.username}}']]) {
      stdout.mockClear();
      await run('feed', 'list', ...args);
      expect(out()).toContain('alice');
    }
  });

  it('warns about degraded clauses on stderr and leaves --json stdout raw', async () => {
    const body = items({ degraded: { clauses: ['match.0.roles'] } });
    answer = () => jsonResponse(200, body);
    await run('feed', 'read', 'f1', '--json');
    expect(err()).toContain('match.0.roles');
    expect(JSON.parse(out())).toEqual(body);
  });

  it('lists feeds with a continuation line, and shows a definition', async () => {
    answer = () => jsonResponse(200, { feeds: [feed()], nextCursor: 'NEXT' });
    await run('feed', 'list', '--scope', 'mine');
    expect(out()).toBe('f1  private  Reports (alice)\nContinue: crowi feed list --scope mine --cursor NEXT\n');
    stdout.mockClear();
    answer = () => jsonResponse(200, { feed: feed() });
    await run('feed', 'show', 'f1');
    expect(out()).toContain('name: Reports');
    expect(out()).toContain('"/team/"');
  });
});

describe('role conditions', () => {
  const sort = { by: 'updatedAt', dir: 'desc' };
  const roleId = 'a'.repeat(24);
  const create = (...args: string[]) => run('feed', 'create', '--name', 'Reports', ...args);
  const sent = () => request().body.definition;

  it('sends repeated --author-role alone, or with --author as one condition', async () => {
    answer = () => jsonResponse(201, { feed: feed() });
    await create('--author-role', 'Design', '--author-role', 'Platform Team');
    expect(sent()).toEqual({ schemaVersion: 1, match: [{ field: 'author', roles: ['Design', 'Platform Team'] }], sort });

    fetchMock.mockClear();
    await create('--author', 'alice', '--author-role', 'Design');
    expect(sent().match).toEqual([{ field: 'author', users: ['alice'], roles: ['Design'] }]);
  });

  it('sends exclusions and expectedRoleIds from JSON, and refuses mixing it with the flag', async () => {
    answer = () => jsonResponse(201, { feed: feed() });
    const definition = {
      schemaVersion: 1,
      match: [{ field: 'author', roles: ['Design'], expectedRoleIds: [roleId] }],
      exclude: [{ field: 'author', roles: ['Platform'] }],
      sort,
    };
    await create('--file', file(JSON.stringify(definition)));
    expect(sent()).toEqual(definition);

    const mixed = await fail('feed', 'create', '--name', 'Reports', '--author-role', 'Design', '--file', file(JSON.stringify(definition)));
    expect(mixed.exitCode).toBe(EXIT.INVALID);
    const none = await fail('feed', 'preview');
    expect(none.message).toContain('--author-role');
  });

  it('leaves availability to the server and exits with the validation code on its refusal', async () => {
    answer = () =>
      jsonResponse(
        400,
        errBody('VALIDATION_ERROR', 'Request validation failed', {
          fieldErrors: { definition: ['definition.match.0.roles: Role conditions require page access policies.'] },
          formErrors: [],
        }),
      );
    const error = await fail('feed', 'preview', '--author-role', 'Design');
    expect(error.exitCode).toBe(EXIT.INVALID);
    expect(error.message).toBe('definition.match.0.roles: Role conditions require page access policies.');
  });

  it('shows that author.roles is unavailable, and why, in the schema', async () => {
    const condition = { field: 'author.roles', available: false, unavailableReason: 'Role conditions require page access policies.' };
    answer = () => jsonResponse(200, { conditions: [condition], roles: [] });
    await run('feed', 'schema');

    expect(JSON.parse(out())).toEqual({ conditions: [condition], roles: [] });
  });

  const hostile = 'a\u007fb\u009bc';
  const roleFeed = feed({
    definition: { schemaVersion: 1, match: [{ field: 'author', roles: [{ id: roleId, name: hostile }, { hidden: true }] }], sort },
    degraded: { clauses: ['match.0.roles'] },
  });

  it.each([
    ['the human view', ['feed', 'show', 'f1'], { feed: roleFeed }],
    ['--json', ['--json', 'feed', 'show', 'f1'], { feed: roleFeed }],
    ['the schema', ['feed', 'schema'], { roles: [{ id: roleId, name: hostile }] }],
  ])('leaves no control character raw in %s', async (_label, args, body) => {
    answer = () => jsonResponse(200, body);
    await run(...args);

    expect(out()).not.toMatch(/[\u007f-\u009f]/);
    expect(out()).toContain('a\\u007fb\\u009bc');
    if (args[0] !== 'feed' || args[1] === 'schema') expect(JSON.parse(out())).toEqual(body);
  });

  it('shows a hidden role and warns about it on stderr', async () => {
    answer = () => jsonResponse(200, { feed: roleFeed });
    await run('feed', 'show', 'f1');

    expect(out()).toContain('"hidden": true');
    expect(err()).toContain('not evaluated (results are incomplete): match.0.roles');
  });
});

/** One `answer` per route, by path under `/api`. */
const routes = (handlers: Record<string, (url: URL) => Response>) => {
  answer = (url) => {
    const handler = handlers[url.pathname.replace(/^\/api/, '')];
    return handler ? handler(url) : jsonResponse(404, errBody('NOT_FOUND', 'Not found'));
  };
};
const sentTo = () => calls().map(([url, init]) => `${init?.method} ${new URL(url).pathname.replace(/^\/api/, '')}`);
const sentBody = (path: string) => JSON.parse(String(calls().find(([url]) => new URL(url).pathname === `/api${path}`)?.[1]?.body));

const row = (id: string, read: Record<string, unknown> | undefined = { unread: true, lastReadRevisionId: `old-${id}` }) => ({
  _id: id,
  path: `/team/${id}`,
  updatedAt: '2026-01-02T03:04:05.000Z',
  lastUpdateUser: { _id: 'u1', username: 'alice', name: 'Alice' },
  revision: { _id: `rev-${id}` },
  ...(read ? { read } : {}),
});
const page = (body: string, path = '/team/a') => jsonResponse(200, { page: { path, revision: { body } } });
const pageById = (bodies: Record<string, string>) => (url: URL) => page(bodies[url.searchParams.get('page_id') as string] ?? 'short');
const added = (value: string) => ({
  mode: 'changes',
  reason: null,
  blocks: [{ kind: 'added', node: { type: 'paragraph', children: [{ type: 'text', value }] } }],
});

describe('read with unread, body and changes', () => {
  it('sends unread, and refuses bodies in row formats without a round trip', async () => {
    answer = () => jsonResponse(200, items({ items: [], nextCursor: 'NEXT' }));
    await run('feed', 'read', 'f1', '--unread', '--limit', '5');
    expect(request().url.searchParams.get('unread')).toBe('true');
    expect(out()).toBe('No unread pages in this batch; more remain.\nContinue: crowi feed read f1 --unread --cursor NEXT\n');

    fetchMock.mockClear();
    for (const args of [
      ['--body', '--format', 'table'],
      ['--changes', '--template', '{{path}}'],
    ]) {
      expect((await fail('feed', 'read', 'f1', ...args)).exitCode).toBe(EXIT.INVALID);
    }
    expect(calls()).toHaveLength(0);
  });

  it('attaches bodies within the limits, one request at a time, and says how to read the rest', async () => {
    const list = Array.from({ length: 12 }, (_, i) => row(`p${i + 1}`));
    routes({
      '/feeds/f1/items': () => jsonResponse(200, { items: list, nextCursor: 'NEXT' }),
      '/pages': pageById({ p1: 'BODY-ONE', p2: 'x'.repeat(30_000) }),
    });
    await run('feed', 'read', 'f1', '--body', '--since', 'OLD', '--limit', '12');

    expect(sentTo()).toEqual(['GET /feeds/f1/items', 'GET /pages', 'GET /pages']);
    expect(out()).toContain('body:\nBODY-ONE\n');
    expect(out()).not.toContain('xxx');
    expect(out()).not.toContain('short');
    expect(out()).toContain('9 page(s) without a body (one response carries at most 30000 characters of bodies): p2, p3,');
    expect(out()).toContain('2 item(s) after the first 10 have no body or changes: p11, p12.');
    expect(out()).toContain('Mark as read: crowi feed mark-read f1 p1@rev-p1\nContinue: crowi feed read f1 --since OLD --limit 12 --body --cursor NEXT\n');
  });

  it('asks for ten items without --limit, and keeps the flag order of the Continue line', async () => {
    routes({ '/feeds/f1/items': () => jsonResponse(200, { items: [], nextCursor: 'NEXT' }) });
    await run('feed', 'read', 'f1', '--changes', '--body', '--unread');
    expect(request().url.searchParams.get('limit')).toBe('10');
    expect(out()).toContain('Continue: crowi feed read f1 --unread --body --changes --cursor NEXT\n');
  });

  it('adds changes, bodies and counts to --json, and prints them for humans', async () => {
    const list = [row('p1'), row('p2', { unread: false, lastReadRevisionId: null })];
    routes({
      '/feeds/f1/items': () => jsonResponse(200, { items: list }),
      '/pages/p1/changes': () => jsonResponse(200, added('NEW-SENTENCE')),
      '/pages': pageById({ p1: 'ONE', p2: 'TWO\u009b' }),
    });
    await run('feed', 'read', 'f1', '--body', '--changes', '--json');

    expect(out()).not.toContain('\u009b');
    const printed = JSON.parse(out());
    expect(printed.items[0]).toMatchObject({ body: 'ONE', changes: { mode: 'changes', entries: [{ kind: 'added', text: 'NEW-SENTENCE' }] } });
    expect(printed.items[1]).toMatchObject({ body: 'TWO\u009b', changes: { mode: 'full', reason: 'no_previous_revision' } });
    expect(printed.enrichment).toEqual({ enriched: 2, notEnriched: 0, bodiesOmitted: 0, bodiesUnavailable: 0 });
    expect(out()).not.toContain('paragraph');
    expect(calls()[1][0]).toContain('base_revision_id=old-p1');

    stdout.mockClear();
    await run('feed', 'read', 'f1', '--changes');
    expect(out()).toContain('changes: 1 change(s):\n- added: NEW-SENTENCE\n');
    expect(out()).toContain('changes: changes unavailable (no_previous_revision)\nbody:\nTWO');
    expect(out()).not.toContain('ONE');
    expect(out()).toContain('Mark as read: crowi feed mark-read f1 p1@rev-p1\n');
  });

  it.each([['--unread'], ['--changes']])('prints nothing for %s on a server without read state', async (flag) => {
    answer = () => jsonResponse(200, items());
    const e = await fail('feed', 'read', 'f1', flag);
    expect(e.exitCode).toBe(EXIT.NOT_FOUND);
    expect(e.message).toContain(`may not support \`feed read ${flag}\``);
    expect(out()).toBe('');
  });

  it('shows bodies only, with one warning, when the server has no changes route', async () => {
    routes({ '/feeds/f1/items': () => jsonResponse(200, { items: [row('p1'), row('p2')] }), '/pages': pageById({ p1: 'ONE', p2: 'TWO' }) });
    await run('feed', 'read', 'f1', '--changes');
    expect(out()).toContain('body:\nONE\n');
    expect(out()).toContain('body:\nTWO\n');
    expect(out()).not.toContain('changes:');
    expect(err().match(/may not support `feed read --changes`/g)).toHaveLength(1);
    expect(sentTo().filter((call) => call.endsWith('/changes'))).toHaveLength(1);
  });

  it('keeps asking for changes after a page that became unreadable', async () => {
    const gone = () => jsonResponse(404, errBody('PAGE_NOT_FOUND', 'Page not found'));
    routes({
      '/feeds/f1/items': () => jsonResponse(200, { items: [row('p1'), row('p2')] }),
      '/pages/p1/changes': gone,
      '/pages/p2/changes': () => jsonResponse(200, added('STILL')),
      '/pages': gone,
    });
    await run('feed', 'read', 'f1', '--changes');
    expect(out()).toContain('changes unavailable (request_failed)');
    expect(out()).toContain('- added: STILL');
    expect(out()).toContain('1 page(s) whose body could not be read: p1.');
    expect(out()).toContain('Mark as read: crowi feed mark-read f1 p2@rev-p2\n');
    expect(err()).toBe('');
  });
});

describe('mark-read', () => {
  it('sends the revisions that were read, and names what was left unmarked', async () => {
    const results = [
      { pageId: 'p1', marked: false, updated: true },
      { pageId: 'p2', marked: true },
      { pageId: 'p3', marked: false },
    ];
    routes({ '/feeds/f1/read': () => jsonResponse(200, { results }), '/pages': () => page('', '/team/updated') });
    await run('feed', 'mark-read', 'f1', 'p1@r1', 'p2', 'p3');
    expect(sentBody('/feeds/f1/read')).toEqual({ page_ids: ['p1', 'p2', 'p3'], revision_ids: { p1: 'r1' } });
    expect(out()).toBe('Marked 1 of 3 page(s) read.\nNot marked (updated since you read them): 1\np1  /team/updated\nNot marked: p3\n');
  });

  it.each([
    [{ count: 2, truncated: true, nextCursor: 'NEXT' }, [], 'Continue: crowi feed mark-read f1 --all --cursor NEXT'],
    [{ count: 0, truncated: true }, [], 'Scan cut short before any page was inspected (query timed out). Retry: crowi feed mark-read f1 --all'],
    [
      { count: 0, truncated: true },
      ['--cursor', 'CUR'],
      'Scan cut short before any page was inspected (query timed out). Retry: crowi feed mark-read f1 --all --cursor CUR',
    ],
  ])('marks everything, answering %j', async (answered, args, line) => {
    routes({ '/feeds/f1/read-all': () => jsonResponse(200, { changes: [], ...answered }) });
    await run('feed', 'mark-read', 'f1', '--all', ...args);
    expect(sentTo()).toEqual(['POST /feeds/f1/read-all']);
    expect(out()).toBe(`Marked ${answered.count} page(s) read.\n${line}\n`);
  });

  it.each([[[]], [['p1', '--all']], [['p1', '--cursor', 'c']], [['p1@']], [['@r1']], [['p1', 'p1@r1']]])('refuses %j without a round trip', async (args) => {
    expect((await fail('feed', 'mark-read', 'f1', ...args)).exitCode).toBe(EXIT.INVALID);
    expect(calls()).toHaveLength(0);
  });
});

describe('notify', () => {
  const settings =
    (slack: Record<string, unknown> = {}, slackState?: Record<string, unknown>) =>
    () =>
      jsonResponse(200, {
        feedId: 'f1',
        owner: { id: 'u1', name: 'Alice' },
        messageLocale: 'en',
        canEdit: true,
        slack: {
          available: true,
          enabled: false,
          channel: null,
          timing: 'daily',
          timeOfDay: '09:00',
          timeZone: 'UTC',
          content: 'title_only',
          pageScope: 'everyone',
          ...slack,
        },
        ...(slackState ? { slackState } : {}),
        crowi: { enabled: true },
      });
  const channels =
    (over: Record<string, unknown> = {}) =>
    () =>
      jsonResponse(200, {
        available: true,
        reason: null,
        channels: [{ id: 'C0000001', name: 'general', isMember: false, isPrivate: false }],
        truncated: false,
        privateChannels: 'included',
        ...over,
      });

  it('shows the settings, including a paused digest', async () => {
    routes({ '/feeds/f1/notify': settings({}, { paused: true, lastFailureCode: 'rejected' }) });
    await run('feed', 'notify', 'f1');
    expect(sentTo()).toEqual(['GET /feeds/f1/notify']);
    expect(out()).toContain('channel: none\n');
    expect(out()).toContain('Slack sending is paused after repeated failures (rejected). Resume it in the Web notification settings screen.');
  });

  it('switches the Crowi notification, and refuses it together with a Slack flag', async () => {
    routes({ '/feeds/f1/notify/crowi': () => jsonResponse(200, { enabled: false }) });
    await run('feed', 'notify', 'f1', '--crowi', 'off');
    expect(sentBody('/feeds/f1/notify/crowi')).toEqual({ enabled: false });
    expect(out()).toBe('crowi notifications: off\n');

    fetchMock.mockClear();
    for (const args of [
      ['--crowi', 'on', '--slack', 'on'],
      ['--timing', 'hourly'],
      ['--time', '9am'],
    ]) {
      expect((await fail('feed', 'notify', 'f1', ...args)).exitCode).toBe(EXIT.INVALID);
    }
    expect(calls()).toHaveLength(0);
  });

  it('maps the hyphenated choices, resolves the channel by name and sends the local zone on a first opt-in', async () => {
    const zone = jest.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Asia/Tokyo' } as Intl.ResolvedDateTimeFormatOptions);
    routes({ '/feeds/f1/notify/slack/channels': channels(), '/feeds/f1/notify': settings(), '/feeds/f1/notify/slack': settings({ enabled: true }) });
    await run(
      'feed',
      'notify',
      'f1',
      '--slack',
      'on',
      '--timing',
      'on-update',
      '--content',
      'title-only',
      '--page-scope',
      'owner-readable',
      '--channel',
      '#General',
    );
    zone.mockRestore();

    expect(sentBody('/feeds/f1/notify/slack')).toEqual({
      enabled: true,
      timing: 'on_update',
      content: 'title_only',
      pageScope: 'owner_readable',
      timeZone: 'Asia/Tokyo',
      channel: { id: 'C0000001' },
    });
    expect(out()).toContain('note: the Slack app is not in this channel — add the Crowi app to it in Slack, or sends to it will fail.\n');
  });

  it('picks a private channel by name, and shows a hidden name as a private channel', async () => {
    routes({
      '/feeds/f1/notify/slack/channels': channels({ channels: [{ id: 'G0000001', name: 'dev-leads', isMember: true, isPrivate: true }] }),
      '/feeds/f1/notify/slack': settings({ channel: { id: 'G0000001', name: 'dev-leads', isPrivate: true } }),
    });
    await run('feed', 'notify', 'f1', '--channel', 'dev-leads');
    expect(sentBody('/feeds/f1/notify/slack')).toEqual({ channel: { id: 'G0000001' } });
    expect(out()).toContain('channel: dev-leads\n');

    routes({ '/feeds/f1/notify': settings({ channel: { id: null, name: null, isPrivate: true } }) });
    await run('feed', 'notify', 'f1');
    expect(out()).toContain('channel: private channel\n');
  });

  it.each([
    [{ available: false, reason: 'not-configured', channels: [] }, EXIT.UNAVAILABLE, 'Ask an administrator to connect Slack.'],
    [{}, EXIT.INVALID, 'No Slack channel that can be chosen has that name.'],
    [{ privateChannels: 'no-email' }, EXIT.INVALID, 'Private channels are not listed until your email address is confirmed'],
    [{ privateChannels: 'app-update-needed' }, EXIT.INVALID, 'until an administrator updates the Slack app.'],
    [{ truncated: true }, EXIT.INVALID, 'The Slack channel list is incomplete'],
  ])('stops before the change when the channel cannot be resolved (%j)', async (over, exitCode, message) => {
    routes({ '/feeds/f1/notify/slack/channels': channels(over) });
    const e = await fail('feed', 'notify', 'f1', '--channel', 'random');
    expect([e.exitCode, e.message]).toEqual([exitCode, expect.stringContaining(message)]);
    expect(calls()).toHaveLength(1);
  });
});

describe('mark-read and notify refusals', () => {
  const commands = [
    ['mark-read', ['feed', 'mark-read', 'f9', 'p1']],
    ['mark-read', ['feed', 'mark-read', 'f9', '--all']],
    ['notify', ['feed', 'notify', 'f9']],
  ] as const;

  it.each(commands)('says both things a 404 of %s can mean', async (name, args) => {
    answer = () => jsonResponse(404, errBody('NOT_FOUND', 'Feed not found'));
    const e = await fail(...args);
    expect(e.exitCode).toBe(EXIT.NOT_FOUND);
    expect(e.message).toContain('feed not found: f9');
    expect(e.message).toContain(`may not support \`feed ${name}\``);
  });

  it.each([
    [403, 'INSUFFICIENT_SCOPE', EXIT.FORBIDDEN, 'crowi login --scope "pages:read pages:write feeds:read feeds:write"'],
    [403, 'FORBIDDEN', EXIT.FORBIDDEN, 'Only the feed owner can modify this feed'],
    [400, 'VALIDATION_ERROR', EXIT.INVALID, 'channel: bad'],
    [503, 'SERVICE_UNAVAILABLE', EXIT.UNAVAILABLE, 'Only the feed owner'],
  ])('maps a %i %s of every new call', async (status, code, exitCode, message) => {
    const details = status === 400 ? { fieldErrors: { channel: ['channel: bad'] } } : undefined;
    answer = () => jsonResponse(status, errBody(code, 'Only the feed owner can modify this feed', details));
    for (const [, args] of commands) {
      const e = await fail(...args);
      expect([e.exitCode, e.message]).toEqual([exitCode, expect.stringContaining(message)]);
    }
  });
});

describe('published docs', () => {
  const root = join(__dirname, '..', '..', '..', '..');
  const page = (locale: string, name: string) => readFileSync(join(root, 'apps', 'crowi-site', 'content', 'docs', locale, name), 'utf8');
  const locales = ['ja', 'en'] as const;
  const tools = [
    'describe_feed_schema',
    'preview_feed',
    'create_feed',
    'update_feed',
    'delete_feed',
    'list_feeds',
    'get_feed',
    'read_feed',
    'mark_feed_read',
  ].map((name) => `crowi_${name}`);
  const commands = ['list', 'show', 'read', 'preview', 'create', 'edit', 'delete', 'schema', 'mark-read', 'notify'].map((name) => `crowi feed ${name}`);
  const LOGIN_SCOPE = 'pages:read pages:write feeds:read feeds:write';
  const EXTERNAL_READ_WRITE = 'pages:read pages:write attachments:write feeds:read feeds:write';

  it.each(locales)('%s: the MCP pages name the tools', (locale) => {
    for (const name of ['guide/mcp.mdx', 'reference/api.mdx']) {
      for (const tool of tools) expect(page(locale, name)).toContain(tool);
    }
  });

  it.each(locales)('%s: the CLI pages name the commands and the login scope', (locale) => {
    for (const name of ['guide/cli.mdx', 'reference/cli.mdx']) {
      for (const command of commands) expect(page(locale, name)).toContain(command);
      expect(page(locale, name)).toContain(LOGIN_SCOPE);
    }
  });

  it.each(locales)('%s: the search guide says how unread pages are read from AI and the CLI', (locale) => {
    expect(page(locale, 'guide/search.mdx')).toContain('crowi feed read <id> --unread --body');
  });

  it.each(locales)('%s: the other pages mention feeds', (locale) => {
    for (const name of ['guide/search.mdx', 'guide/notifications.mdx']) expect(page(locale, name)).toContain('feed');
    expect(page(locale, 'develop/rfcs.mdx')).toContain('0027-customized-feeds.md');
  });

  it.each(locales)('%s: guide/mcp states the feed scopes without a login command', (locale) => {
    const text = page(locale, 'guide/mcp.mdx');
    expect(text).not.toContain('crowi login');
    expect(text).not.toMatch(/three scopes|スコープは 3 つ/);
    expect(text).toContain('feeds:read');
    expect(text).toContain('feeds:write');
  });

  it.each(locales)('%s: AI integrations states both external scope sets', (locale) => {
    const text = page(locale, 'operations/ai-integrations.mdx');
    expect(text).toContain('`pages:read feeds:read`');
    expect(text).toContain(`\`${EXTERNAL_READ_WRITE}\``);
  });

  it.each(locales)('%s: reference/api lists the feed scopes and counts them', (locale) => {
    const text = page(locale, 'reference/api.mdx');
    expect(text).toMatch(/^\| `feeds:read` \|/m);
    expect(text).toMatch(/^\| `feeds:write` \|/m);
    expect(text).toMatch(locale === 'ja' ? /残りの 19 個/ : /other 19 issuable/);
  });

  it.each(locales)('%s: the worked example of guide/cli is a valid definition', (locale) => {
    const blocks = [...page(locale, 'guide/cli.mdx').matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
    const examples = blocks.filter((block) => block.includes('"schemaVersion"'));
    expect(examples).toHaveLength(1);
    expect(FeedDefinitionSchema.safeParse(JSON.parse(examples[0])).success).toBe(true);
  });
});
