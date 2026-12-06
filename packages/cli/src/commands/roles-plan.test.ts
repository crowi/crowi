import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AccessChangeCommandSchema } from '@crowi/api-contract';
import { Command } from 'commander';

import { id, plan, preview } from '../lib/access-change-fixtures';
import { upsertProfile } from '../lib/config';
import type { CliError } from '../lib/http';
import { EXIT, setRefreshHook } from '../lib/http';
import { registerRoles } from './roles';
import { registerRolesPlan } from './roles-plan';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}
const errBody = (code: string) => ({ error: { code, message: code } });

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
const originalFetch = global.fetch;
let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;
const KEY = 'abcdefghijklmnopqrstuv';
const ROLE = id(2);
const USER = id(3);

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-roles-plan-'));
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

function program(): Command {
  const p = new Command();
  p.exitOverride();
  p.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerRoles(p);
  registerRolesPlan(p);
  return p;
}
const run = (args: string[]) => program().parseAsync(args, { from: 'user' });
async function fail(p: Promise<unknown>): Promise<CliError> {
  return p.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e as CliError,
  );
}
const err = () => stderr.mock.calls.map((c) => String(c[0])).join('');
const sentBody = (n: number) => JSON.parse(String(fetchMock.mock.calls[n][1].body));
const file = (content: unknown, name = 'plan.json') => {
  const path = join(tmpRoot, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

const VARIANTS: Array<[string, string, Record<string, unknown>]> = [
  ['create', 'role.create', { values: { displayName: 'Editors' } }],
  ['update', 'role.update', { roleId: ROLE, values: { displayName: 'Writers' } }],
  ['delete', 'role.delete', { roleId: ROLE }],
  ['member-add', 'membership.add', { roleId: ROLE, userId: USER }],
  ['member-remove', 'membership.remove', { roleId: ROLE, userId: USER }],
];

describe('roles plan', () => {
  it.each(VARIANTS)('%s sends kind %s with only the file fields', async (variant, kind, content) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['roles', 'plan', variant, '--file', file(content), '--idempotency-key', KEY]);
    expect(fetchMock.mock.calls[0][0]).toBe('https://wiki.example.com/api/access-change-plans');
    expect(sentBody(0)).toEqual({ command: { kind, ...content } });
    expect(AccessChangeCommandSchema.safeParse(sentBody(0).command).success).toBe(true);
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key']).toBe(KEY);
  });

  it('rejects an extra key (kind included) with exit 6 and sends nothing', async () => {
    expect((await fail(run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE, kind: 'role.create' })]))).exitCode).toBe(EXIT.INVALID);
    expect((await fail(run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE, extra: 1 })]))).exitCode).toBe(EXIT.INVALID);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an over-limit file and an unknown variant or flag', async () => {
    const big = JSON.stringify({ roleId: ROLE, values: 'a'.repeat(131073) });
    expect((await fail(run(['roles', 'plan', 'update', '--file', file(big)]))).exitCode).toBe(EXIT.INVALID);
    await expect(run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE }), '--yes'])).rejects.toThrow();
    await expect(run(['roles', 'plan', 'approve', '--file', file({})])).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prints the key before the POST under --quiet and --json, with no Target-Page line', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(201, plan()));
    await run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE }), '--quiet', '--json']);
    expect(err()).toMatch(/Idempotency-Key: [A-Za-z0-9_-]{22}\n/);
    expect(err()).not.toContain('Target-Page');
    expect(stderr.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
  });

  it.each([
    ['429', () => jsonResponse(429, errBody('RATE_LIMITED'))],
    ['500', () => jsonResponse(500, errBody('INTERNAL_ERROR'))],
  ])('a %s answer prints a retry line that reproduces the command', async (_n, response) => {
    fetchMock.mockResolvedValueOnce(response());
    const path = file({ roleId: ROLE }, "it's a plan.json");
    await fail(run(['roles', 'plan', 'delete', '--file', path, '--idempotency-key', KEY]));
    const line = err()
      .split('\n')
      .find((l) => l.startsWith('retry with the same key: '));
    const argv = execFileSync('/bin/sh', ['-c', `printf '%s\\0' ${line?.replace('retry with the same key: crowi', '')}`], { encoding: 'utf8' }).split('\0');
    expect(argv.slice(0, 4)).toEqual(['--profile', 'work', 'roles', 'plan']);
    expect(argv).toEqual(expect.arrayContaining(['delete', '--file', path, '--idempotency-key', KEY]));
  });

  it('a transport failure also prints the retry line', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await fail(run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE }), '--idempotency-key', KEY]))).exitCode).toBe(1);
    expect(err()).toContain(`retry with the same key: crowi --profile work roles plan delete --file`);
  });

  it('INSUFFICIENT_SCOPE lists the roles plan scopes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const e = await fail(run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE })]));
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toContain('pages:read pages:write roles:read roles:propose');
  });

  it('--dry-run calls only the preview route and prints no key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, preview()));
    await run(['roles', 'plan', 'delete', '--file', file({ roleId: ROLE }), '--dry-run', '--preview-digest', 'dg']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://wiki.example.com/api/access-change-plans/preview');
    expect(sentBody(0).previewDigest).toBe('dg');
    expect(err()).not.toContain('Idempotency-Key');
  });

  it('attaches to the roles group', () => {
    const roles = program().commands.find((c) => c.name() === 'roles');
    expect(roles?.commands.map((c) => c.name())).toContain('plan');
    expect(() => registerRolesPlan(new Command())).toThrow(/registerRoles/);
  });
});
