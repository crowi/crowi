import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { id, plan, preview } from '../lib/access-change-fixtures';
import { upsertProfile } from '../lib/config';
import type { CliError } from '../lib/http';
import { EXIT, setRefreshHook } from '../lib/http';
import { registerAccess } from './access';
import { registerAccessRestore } from './access-restore';

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) } as Response;
}
const errBody = (code: string, details?: unknown) => ({ error: { code, message: code, ...(details === undefined ? {} : { details }) } });

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
const originalFetch = global.fetch;
let tmpRoot: string;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;

const OP = id(7);
const KEY = 'abcdefghijklmnopqrstuv';

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-access-restore-'));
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
  process.exitCode = undefined;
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
  registerAccess(p);
  registerAccessRestore(p);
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
const out = () => stdout.mock.calls.map((c) => String(c[0])).join('');
const err = () => stderr.mock.calls.map((c) => String(c[0])).join('');
const urls = () => fetchMock.mock.calls.map((c) => c[0]);
const sentBody = (n: number) => JSON.parse(String(fetchMock.mock.calls[n][1].body));
const headerOf = (n: number, name: string) => (fetchMock.mock.calls[n][1].headers as Record<string, string>)[name];

describe('access restore-plan', () => {
  it('--dry-run calls only the preview route and prints no key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, preview()));
    await run(['access', 'restore-plan', OP, '--dry-run', '--idempotency-key', 'bad key']);
    expect(urls()).toEqual(['https://wiki.example.com/api/access-change-plans/restore-policy/preview']);
    expect(sentBody(0)).toEqual({ operationId: OP });
    expect(headerOf(0, 'Idempotency-Key')).toBeUndefined();
    expect(err()).not.toContain('Idempotency-Key');
    expect(out()).toContain('previewDigest: digest-1');
  });

  it.each([
    [[]],
    [['--quiet']],
    [['--json']],
    [['--quiet', '--json']],
  ])('a save prints the key before the POST with %j and no Target-Page line', async (flags) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['access', 'restore-plan', OP, ...flags]);
    expect(urls()).toEqual(['https://wiki.example.com/api/access-change-plans/restore-policy']);
    expect(err()).toMatch(/Idempotency-Key: [A-Za-z0-9_-]{22}\n/);
    expect(err()).not.toContain('Target-Page');
    expect(stderr.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
    expect(sentBody(0)).toEqual({ operationId: OP });
  });

  it('rejects a malformed operationId or key with exit 6 and sends nothing', async () => {
    expect((await fail(run(['access', 'restore-plan', 'ABC']))).exitCode).toBe(EXIT.INVALID);
    expect((await fail(run(['access', 'restore-plan', OP, '--idempotency-key', 'short']))).exitCode).toBe(EXIT.INVALID);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['RESTORE_CONFLICT', 409, EXIT.CONFLICT, { blockers: [{ reason: 'pages-trashed', count: 2 }] }],
    ['RESTORE_UNAVAILABLE', 422, EXIT.INVALID, { blockers: [{ reason: 'receipt-unavailable' }] }],
    ['OPERATION_NOT_FOUND', 404, EXIT.NOT_FOUND, undefined],
  ])('%s exits with the shared decoder code', async (code, status, exit, details) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(status, errBody(code, details)));
    const e = await fail(run(['access', 'restore-plan', OP, '--idempotency-key', KEY]));
    expect(e.exitCode).toBe(exit);
    if (details !== undefined) expect(err()).toContain(`blockers: ${details.blockers[0].reason}`);
  });

  it('a failed save names the connection flag after crowi in the resend line; --dry-run gives none', async () => {
    upsertProfile({ alias: 'staging', endpoint: 'https://staging.example.com', tokens: { accessToken: 'pat-2', scope: 'pages:read pages:write' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR')));
    await fail(run(['--profile', 'staging', 'access', 'restore-plan', OP, '--idempotency-key', KEY]));
    expect(err()).toContain(`retry with the same key: crowi --profile staging access restore-plan ${OP} --idempotency-key ${KEY}`);
    stderr.mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR')));
    await fail(run(['access', 'restore-plan', OP, '--dry-run']));
    expect(err()).not.toContain('retry with the same key');
  });

  it('an ad-hoc target uses --url in the resend line and never prints the token', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR')));
    await fail(run(['--url', 'http://127.0.0.1:4304', '--token', 'secret-tok', 'access', 'restore-plan', OP, '--idempotency-key', KEY]));
    expect(err()).toContain(`crowi --url http://127.0.0.1:4304 access restore-plan ${OP} --idempotency-key ${KEY}`);
    expect(err()).toContain('the token is not shown');
    expect(err()).not.toContain('secret-tok');
  });

  it('shows the hidden-details line for a plan without details', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, plan({ replay: true, details: null })));
    await run(['access', 'restore-plan', OP, '--idempotency-key', KEY]);
    expect(out()).toContain("details: hidden (you cannot see this plan's contents now)");
  });

  it('explains a missing scope with the three access plan scopes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const e = await fail(run(['access', 'restore-plan', OP, '--idempotency-key', KEY]));
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toContain('pages:read pages:write page-access:propose');
  });

  it('throws when the access group is missing', () => {
    expect(() => registerAccessRestore(new Command())).toThrow(/registerAccess/);
  });
});
