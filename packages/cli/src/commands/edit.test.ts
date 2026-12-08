import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { registerEdit } from './edit';

jest.mock('../lib/editor', () => ({
  resolveEditor: () => 'fake-editor',
  editInEditor: jest.fn(async () => '# new page\n'),
}));

/**
 * `crowi edit` on a page that does not exist creates it on save (RFC-0026 C-4b): a 202 is pending — no Created line,
 * exit 1 and the resume / cancel commands — and a resume never reopens the editor or resends the body.
 */

const PAGE_ID = '66a1f2c3d4e5f60718293a4b';

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  } as Response;
}

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
const originalFetch = global.fetch;
let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-edit-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:write' } });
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

function build(): Command {
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerEdit(program);
  return program;
}

const printed = () => stdout.mock.calls.map((call) => String(call[0])).join('');
const notFound = () => jsonResponse(404, { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } });

describe('crowi edit — create on save', () => {
  it('prints Created for a page the server published and returned', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: PAGE_ID, path: '/n', revision: { _id: 'r1' } } }));
    await build().parseAsync(['edit', '/n'], { from: 'user' });
    expect(printed()).toContain('Created /n');
  });

  it('accepts an id-only created receipt as created', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { outcome: 'created', pageId: PAGE_ID }));
    await build().parseAsync(['edit', '/n'], { from: 'user' });
    expect(printed()).toContain('Created /n');
  });

  it('reports a 202 as pending: no Created, exit 1, and the body-free resume / cancel commands', async () => {
    fetchMock.mockResolvedValueOnce(notFound());
    fetchMock.mockResolvedValueOnce(jsonResponse(202, { outcome: 'pending', pageId: PAGE_ID }));
    await expect(build().parseAsync(['edit', '/n'], { from: 'user' })).rejects.toMatchObject({ exitCode: 1 });
    expect(printed()).not.toContain('Created');
    expect(printed()).not.toContain('Updated');
    expect(printed()).toContain(`crowi create --resume ${PAGE_ID}`);
    expect(printed()).toContain(`crowi create --cancel ${PAGE_ID}`);
  });
});
