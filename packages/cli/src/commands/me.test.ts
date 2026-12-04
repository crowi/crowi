import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { loadConfig, upsertProfile } from '../lib/config';
import { CliError, EXIT, setRefreshHook } from '../lib/http';
import { registerMe } from './me';
import { registerWhoami } from './whoami';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}
const errBody = (code: string, message = code) => ({ error: { code, message } });

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
const originalFetch = global.fetch;
let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-me-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:read pages:write' } });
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

function run(args: string[]): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerMe(program);
  registerWhoami(program);
  return program.parseAsync(args, { from: 'user' });
}
async function fail(p: Promise<unknown>): Promise<CliError> {
  return p.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e as CliError,
  );
}
const urls = () => fetchMock.mock.calls.map((c) => c[0]);

describe('me roles', () => {
  it('prints explicit and implicit roles', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { roles: [{ id: '1', name: 'Editors' }], implicitRoles: [{ id: '2', name: 'everyone' }] }));
    await run(['me', 'roles']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('Editors');
    expect(out).toContain('everyone');
    expect(urls()).toEqual(['https://wiki.example.com/api/me/roles']);
  });

  it('shows the profile:read login hint on INSUFFICIENT_SCOPE', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const err = await fail(run(['me', 'roles']));
    expect(err.message).toContain('crowi login --scope "pages:read pages:write profile:read"');
  });

  it('keeps the server message on a non-scope 403', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('FORBIDDEN', 'forbidden by server')));
    const err = await fail(run(['me', 'roles']));
    expect(err.message).toContain('forbidden by server');
    expect(err.message).not.toContain('crowi login --scope');
  });
});

describe('whoami', () => {
  it('reads /auth/me once and shows the server credential beside the stored scope, never merged', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user: { username: 'alice' }, credential: { kind: 'pat', scopes: ['comments:read'] } }));
    await run(['whoami']);
    expect(urls()).toEqual(['https://wiki.example.com/api/auth/me']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('alice');
    expect(out).toMatch(/stored scope\s+pages:read pages:write/);
    expect(out).toMatch(/credential\s+pat/);
    expect(out).toMatch(/server scopes\s+comments:read/);
    expect(out).toContain('Access overview: crowi access me');
  });

  it('keeps the JSON keys, adds the credential, and adds no guidance line to --json', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user: { username: 'alice' }, credential: { kind: 'web', scopes: ['pages:read'] } }));
    await run(['whoami', '--json']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(JSON.parse(out)).toEqual({
      profile: 'work',
      endpoint: 'https://wiki.example.com',
      scope: 'pages:read pages:write',
      user: { username: 'alice' },
      credential: { kind: 'web', scopes: ['pages:read'] },
    });
    expect(out).not.toContain('Access overview');
  });

  it('marks the credential unknown against an older server without changing the stored profile', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { user: { username: 'alice' } }));
    await run(['whoami']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toMatch(/credential\s+unknown \(older server\)/);
    expect(out).toMatch(/server scopes\s+unknown \(older server\)/);
    expect(loadConfig().profiles.work.tokens?.scope).toBe('pages:read pages:write');
  });
});
