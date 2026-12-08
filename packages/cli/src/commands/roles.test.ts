import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { CliError, EXIT, setRefreshHook } from '../lib/http';
import { registerRoles } from './roles';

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

const PAGE = { page: { _id: 'p1', path: '/a', revision: { _id: 'r1' } } };

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-roles-'));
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
  registerRoles(program);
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
const printed = () => JSON.parse(stdout.mock.calls.map((c) => String(c[0])).join(''));

const ROLES_URL = 'https://wiki.example.com/api/access-roles';
const LOGIN_HINT = 'crowi login --scope "pages:read pages:write roles:read"';

describe('roles commands', () => {
  it.each([
    [['roles', 'list', '--after', 'a'.repeat(24), '--limit', '50'], `${ROLES_URL}?after=${'a'.repeat(24)}&limit=50`],
    [['roles', 'show', 'r1'], `${ROLES_URL}/r1`],
    [['roles', 'usage', 'r1', '--limit', '200'], `${ROLES_URL}/r1/usage?limit=200`],
    [['roles', 'members', 'r1', '--after', 'b'.repeat(24)], `${ROLES_URL}/r1/members?after=${'b'.repeat(24)}`],
    [['roles', 'user', 'u1'], `${ROLES_URL}/users/u1`],
  ])('%j requests the matching route and prints next', async (args, url) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { items: [], next: 'n1' }));
    await run([...args, '--json']);
    expect(urls()).toEqual([url]);
    expect(printed().next).toBe('n1');
  });

  it('rejects unknown flags', async () => {
    await expect(run(['roles', 'list', '--bogus'])).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the roles:read login hint on INSUFFICIENT_SCOPE, and a token with that scope then succeeds', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const err = await fail(run(['roles', 'list']));
    expect(err.message).toContain(LOGIN_HINT);

    upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-2', scope: 'pages:read pages:write roles:read' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { items: [], next: null }));
    await run(['roles', 'list', '--json']);
    expect(printed().items).toEqual([]);
  });

  it('keeps ADMIN_REQUIRED as-is and maps POLICY_MODEL_REQUIRED to exit 7', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('ADMIN_REQUIRED', 'admin only')));
    const e1 = await fail(run(['roles', 'show', 'r1']));
    expect(e1.message).toBe('admin only');
    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('POLICY_MODEL_REQUIRED')));
    await expect(run(['roles', 'show', 'r1'])).rejects.toMatchObject({ exitCode: EXIT.UNAVAILABLE });
  });
});
