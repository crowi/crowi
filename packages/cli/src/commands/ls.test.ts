import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createProgram } from '../cli';
import { upsertProfile } from '../lib/config';
import { CliError, EXIT, setRefreshHook } from '../lib/http';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}

const WIKI_PATHS = ['/team/', '/team/a', '/team/b', '/team/c', '/teamwork', '/Team/x', '/other'];

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit?]>;
let handler: (url: URL) => Response;
const originalFetch = global.fetch;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let tmpRoot: string;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

const urls = () => fetchMock.mock.calls.map((c) => new URL(c[0]));
const listCalls = () => urls().filter((u) => u.pathname.endsWith('/pages/list'));
const infoCalls = () => urls().filter((u) => u.pathname.endsWith('/app/info'));
const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');

const row = (path: string) => ({
  _id: `id:${path}`,
  path,
  updatedAt: '2026-01-02T03:04:05.000Z',
  lastUpdateUser: { _id: 'u1', username: 'alice' },
  backlinkCount: 1,
});

/** The server's `path_prefix` listing over `WIKI_PATHS`, two rows a page whatever `limit` asks. */
const listing = (url: URL, pageSize = 2): Response => {
  const prefix = url.searchParams.get('path_prefix') ?? '';
  const offset = Number(url.searchParams.get('offset'));
  const matching = WIKI_PATHS.filter((p) => p.startsWith(prefix)).sort();
  return jsonResponse(200, { pages: matching.slice(offset, offset + pageSize).map(row), total: matching.length, appliedPathPrefix: prefix });
};

async function run(...args: string[]): Promise<void> {
  const program = createProgram();
  const quiet = { writeOut: () => undefined, writeErr: () => undefined };
  program.exitOverride();
  program.configureOutput(quiet);
  for (const sub of program.commands) {
    sub.exitOverride();
    sub.configureOutput(quiet);
  }
  await program.parseAsync(args, { from: 'user' });
}

const exitCodeOf = async (promise: Promise<void>): Promise<number | undefined> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CliError);
  return (error as CliError).exitCode;
};

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-ls-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  handler = (url) => {
    if (url.pathname.endsWith('/app/info')) return jsonResponse(200, { version: '1.0.0' });
    if (url.pathname.endsWith('/pages/children')) return jsonResponse(200, { children: [{ path: '/a', isPage: true }] });
    return listing(url);
  };
  fetchMock = jest.fn(async (url: string) => handler(new URL(url)));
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

describe('ls --recursive', () => {
  it.each(['/team', '/team/', 'team'])('walks everything under /team/ for %s, in path order, to the end', async (arg) => {
    await run('ls', '--recursive', arg);
    expect(listCalls().map((u) => Object.fromEntries(u.searchParams))).toEqual(
      ['0', '2'].map((offset) => ({ path_prefix: '/team/', limit: '100', offset, sort: 'path', order: 'asc' })),
    );
    expect(out()).toBe('/team/\n/team/a\n/team/b\n/team/c\n');
  });

  it('lists from the root when no path is given', async () => {
    handler = (url) => listing(url, 100);
    await run('ls', '--recursive');
    expect(listCalls()[0].searchParams.get('path_prefix')).toBe('/');
    expect(out().trim().split('\n')).toHaveLength(WIKI_PATHS.length);
  });

  it('prints { pages, total, appliedPathPrefix } as JSON and drops a row repeated between pages', async () => {
    handler = (url) => {
      if (url.pathname.endsWith('/app/info')) return jsonResponse(200, { version: '1.0.0' });
      const offset = Number(url.searchParams.get('offset'));
      const pages = offset === 0 ? [row('/team/a'), row('/team/b')] : [row('/team/b')];
      return jsonResponse(200, { pages, total: 3, appliedPathPrefix: '/team/' });
    };
    await run('--json', 'ls', '--recursive', '/team');
    const printed = JSON.parse(out());
    expect(Object.keys(printed).sort()).toEqual(['appliedPathPrefix', 'pages', 'total']);
    expect(printed).toMatchObject({ total: 3, appliedPathPrefix: '/team/' });
    expect(printed.pages.map((p: { path: string }) => p.path)).toEqual(['/team/a', '/team/b']);
  });

  it('shows backlinkCount as a table column', async () => {
    await run('ls', '--recursive', '/team', '--format', 'table');
    const [header, first] = out().split('\n');
    expect(header.split(/\s+/).filter(Boolean)).toEqual(['path', 'updatedAt', 'lastUpdateUser', 'backlinkCount']);
    expect(first).toContain('alice');
  });

  it('exits 7 when the server does not confirm the prefix', async () => {
    handler = (url) =>
      url.pathname.endsWith('/app/info') ? jsonResponse(200, { version: '1.0.0' }) : jsonResponse(200, { pages: [row('/team/a')], total: 1 });
    expect(await exitCodeOf(run('ls', '--recursive', '/team'))).toBe(EXIT.UNAVAILABLE);
    expect(out()).toBe('');
  });

  it('refuses an empty path before any request', async () => {
    expect(await exitCodeOf(run('ls', '--recursive', ''))).toBe(EXIT.INVALID);
    expect(listCalls()).toHaveLength(0);
    expect(infoCalls()).toHaveLength(0);
  });
});

describe('ls without --recursive', () => {
  it.each(['', undefined])('lists the children of / for %p', async (arg) => {
    await run('ls', ...(arg === undefined ? [] : [arg]));
    const children = urls().filter((u) => u.pathname.endsWith('/pages/children'));
    expect(children).toHaveLength(1);
    expect(children[0].searchParams.get('path')).toBe('/');
    expect(listCalls()).toHaveLength(0);
  });
});
