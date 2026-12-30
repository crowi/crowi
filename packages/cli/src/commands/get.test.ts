import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { registerCat, registerGet } from './get';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}

let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
const originalFetch = global.fetch;
let stdout: jest.SpyInstance;
let fetchMock: jest.Mock;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-get-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:read' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  }
  global.fetch = originalFetch;
  stdout.mockRestore();
  setRefreshHook(undefined);
});

async function run(
  body: string,
  extra: string[] = [],
  page: Record<string, unknown> = {},
  command = 'get',
  revision: Record<string, unknown> = {},
  args: string[] = [],
): Promise<string> {
  fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/a', revision: { _id: 'r1', body, ...revision }, ...page } }));
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerGet(program);
  registerCat(program);
  await program.parseAsync([...extra, command, '/a', ...args], { from: 'user' });
  const out = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
  stdout.mockClear();
  return out;
}

describe('crowi get — human output', () => {
  it.each([
    ['a\n', 'a\n'],
    ['a', 'a\n'],
    ['a\n\n', 'a\n\n'],
    ['', '\n'],
  ])('prints body %j as %j', async (body, expected) => {
    expect(await run(body)).toBe(expected);
  });

  it('keeps --json body as the stored body', async () => {
    const out = JSON.parse(await run('a\n', ['--json']));
    expect(out.body).toBe('a\n');
  });
});

describe('crowi get — caller access', () => {
  const ACCESS = {
    authorityMode: 'model',
    accountLevel: 'edit',
    effectiveLevel: 'read',
    operations: { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
  };

  it.each(['get', 'cat'])('%s --json carries access beside the metadata, null kept as null', async (command) => {
    const out = JSON.parse(await run('a\n', ['--json'], { access: ACCESS }, command));
    expect(out).toMatchObject({ path: '/a', pageId: 'p1', revisionId: 'r1', access: ACCESS, body: 'a\n' });
    expect(JSON.parse(await run('a\n', ['--json'], { access: null }, command)).access).toBeNull();
  });

  it('accepts a server that sends no access, and keeps the human output the body alone', async () => {
    expect(JSON.parse(await run('a\n', ['--json']))).not.toHaveProperty('access');
    expect(await run('a\n', [], { access: ACCESS })).toBe('a\n');
    expect(await run('<html></html>', [], { access: ACCESS, contentType: 'artifact' }, 'cat')).toBe('<html></html>\n');
  });
});

describe('crowi get — unknown revision date', () => {
  const UNKNOWN = { createdAt: '2026-01-01T00:00:00.000Z', dateKnown: false };
  const PAGE = { updatedAt: '2026-02-02T00:00:00.000Z' };
  let stderr: jest.SpyInstance;
  const stderrText = () => stderr.mock.calls.map(([chunk]) => String(chunk)).join('');

  beforeEach(() => {
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    stderr.mockRestore();
  });

  it.each(['get', 'cat'])('%s --revision --json carries dateKnown and the revision date, keeping the page updatedAt', async (command) => {
    const out = JSON.parse(await run('a\n', ['--json'], PAGE, command, UNKNOWN, ['--revision', 'r1']));
    expect(out).toMatchObject({ dateKnown: false, createdAt: UNKNOWN.createdAt, updatedAt: PAGE.updatedAt });
    expect(stderrText()).toBe('');
  });

  it('human mode keeps stdout as the body and says so on stderr, silent under --quiet', async () => {
    expect(await run('a\n', [], PAGE, 'get', UNKNOWN)).toBe('a\n');
    expect(stderrText()).toBe('Date unknown\n');
    stderr.mockClear();
    expect(await run('a\n', ['--quiet'], PAGE, 'cat', UNKNOWN)).toBe('a\n');
    expect(stderrText()).toBe('');
  });

  it('adds nothing when the date is known', async () => {
    const out = JSON.parse(await run('a\n', ['--json'], PAGE, 'get', { createdAt: UNKNOWN.createdAt }));
    expect(out).not.toHaveProperty('dateKnown');
    expect(out).not.toHaveProperty('createdAt');
    await run('a\n', [], PAGE);
    expect(stderrText()).toBe('');
  });
});
