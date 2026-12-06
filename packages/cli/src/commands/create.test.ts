import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { registerCreate } from './create';

/**
 * `crowi create` against a server that may accept a creation without publishing it (RFC-0026 C-4b): a 202 is
 * reported as pending with how to resume or cancel it and fails the command; `--resume` / `--cancel` take a page id
 * only and never send a body.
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
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-create-'));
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
  registerCreate(program);
  return program;
}

const printed = () => stdout.mock.calls.map((call) => String(call[0])).join('');

describe('crowi create — accepted creations', () => {
  it('prints Created for a published page, as before, with no key or resume involved', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: PAGE_ID, path: '/n', revision: { _id: 'r1' } } }));
    await build().parseAsync(['create', '/n', '-m', 'hello'], { from: 'user' });
    expect(printed()).toContain('Created /n');
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body as string)).toEqual({ path: '/n', body: 'hello' });
  });

  it('reports a 202 as pending with resume and cancel commands, prints no Created line and fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(202, { outcome: 'pending', pageId: PAGE_ID }));
    await expect(build().parseAsync(['create', '/n', '-m', 'hello'], { from: 'user' })).rejects.toMatchObject({ exitCode: 1 });
    expect(printed()).not.toContain('Created');
    expect(printed()).toContain(`crowi create --resume ${PAGE_ID}`);
    expect(printed()).toContain(`crowi create --cancel ${PAGE_ID}`);
  });

  it('resumes by id with no body and reports the created receipt', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { outcome: 'created', pageId: PAGE_ID }));
    await build().parseAsync(['create', '/n', '--resume', PAGE_ID], { from: 'user' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://wiki.example.com/api/pages/${PAGE_ID}/creation/resume`);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(printed()).toContain('Created /n');
  });

  it('cancels by id with no body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { outcome: 'cancelled', pageId: PAGE_ID }));
    await build().parseAsync(['create', '/n', '--cancel', PAGE_ID], { from: 'user' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://wiki.example.com/api/pages/${PAGE_ID}/creation`);
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(printed()).toContain(`Cancelled creation ${PAGE_ID}`);
  });

  it('refuses --resume with --cancel, or with a body, before any request', async () => {
    await expect(build().parseAsync(['create', '/n', '--resume', PAGE_ID, '--cancel', PAGE_ID], { from: 'user' })).rejects.toMatchObject({ exitCode: 6 });
    await expect(build().parseAsync(['create', '/n', '--resume', PAGE_ID, '-m', 'again'], { from: 'user' })).rejects.toMatchObject({ exitCode: 6 });
    await expect(build().parseAsync(['create', '/n', '--resume', 'not-an-id'], { from: 'user' })).rejects.toMatchObject({ exitCode: 6 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('starts a new creation for a new request after a cancel: it never reuses the cancelled id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { outcome: 'cancelled', pageId: PAGE_ID }));
    await build().parseAsync(['create', '/n', '--cancel', PAGE_ID], { from: 'user' });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: '66a1f2c3d4e5f60718293a4c', path: '/n', revision: { _id: 'r1' } } }));
    await build().parseAsync(['create', '/n', '-m', 'hello'], { from: 'user' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://wiki.example.com/api/pages');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ path: '/n', body: 'hello' });
  });
});
