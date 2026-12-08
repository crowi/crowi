import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { CliError, EXIT, setRefreshHook } from '../lib/http';
import { registerAccess } from './access';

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
const LOGIN_HINT = 'crowi login --scope "pages:read pages:write roles:read"';

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-access-'));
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
  registerAccess(program);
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

describe('access show', () => {
  it('returns summary and policy with affected null for a non-manager', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { authorityMode: 'model', canManage: false }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { policy: 'x' }));
    await run(['access', 'show', '/a', '--json']);
    expect(urls().slice(1)).toEqual(['https://wiki.example.com/api/pages/p1/access/summary', 'https://wiki.example.com/api/pages/p1/access/policy']);
    expect(printed()).toEqual({ summary: { authorityMode: 'model', canManage: false }, policy: { policy: 'x' }, affected: null });
  });

  it('also fetches affected for a manager', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { authorityMode: 'model', canManage: true }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { policy: 'x' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { items: [] }));
    await run(['access', 'show', '/a', '--json']);
    expect(printed().affected).toEqual({ items: [] });
  });

  it('returns nulls with exit 0 under legacy authority', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { authorityMode: 'legacy', canManage: false }));
    await run(['access', 'show', '/a', '--json']);
    expect(urls()).toHaveLength(2);
    expect(printed()).toMatchObject({ policy: null, affected: null });
    expect(stderr.mock.calls.join('')).toContain('page policies are not in effect on this server');
  });

  it('maps POLICY_MODEL_REQUIRED to exit 7', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('POLICY_MODEL_REQUIRED')));
    await expect(run(['access', 'show', '/a'])).rejects.toMatchObject({ exitCode: EXIT.UNAVAILABLE });
  });
});

describe('access show / check keep the caller access fields', () => {
  const SUMMARY = {
    authorityMode: 'model',
    accountLevel: 'manage',
    effectiveLevel: 'read',
    operations: { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
    canManage: true,
    policyState: 'inherited',
    inheritedFrom: { kind: 'root', path: null },
    linkClaimantEnabled: false,
    ownPolicyAllowed: true,
  };

  it('still fetches affected for a manager whose token cannot change the policy, and prints every summary field', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SUMMARY));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { view: 'manager' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { items: [] }));
    await run(['access', 'show', '/a', '--json']);
    expect(urls()[3]).toBe('https://wiki.example.com/api/pages/p1/access/affected');
    expect(printed()).toEqual({ summary: SUMMARY, policy: { view: 'manager' }, affected: { items: [] } });
  });

  it('prints the check evaluation, account level and operations as the server sent them', async () => {
    const check = {
      evaluation: 'caller-credential',
      accountLevel: 'manage',
      effectiveLevel: 'read',
      operations: { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
      canManage: true,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, check));
    await run(['access', 'check', '/a', '--json']);
    expect(printed()).toEqual(check);
  });
});

describe('access check', () => {
  it('checks the caller without --user', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { effectiveLevel: 'edit' }));
    await run(['access', 'check', '/a', '--json']);
    expect(urls()[1]).toBe('https://wiki.example.com/api/pages/p1/access/check');
    expect(printed()).toEqual({ effectiveLevel: 'edit' });
  });

  it('sends --user and shows the roles:read login hint on INSUFFICIENT_SCOPE', async () => {
    const userId = 'a'.repeat(24);
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const err = await fail(run(['access', 'check', '/a', '--user', userId]));
    expect(urls()[1]).toBe(`https://wiki.example.com/api/pages/p1/access/check?userId=${userId}`);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toContain(LOGIN_HINT);
    expect(err.exitCode).toBe(EXIT.FORBIDDEN);
  });

  it('re-running with a token that has roles:read resolves the path and checks', async () => {
    upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-2', scope: 'pages:read pages:write roles:read' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { effectiveLevel: 'none' }));
    await run(['access', 'check', '/a', '--user', 'b'.repeat(24), '--json']);
    expect(printed()).toEqual({ effectiveLevel: 'none' });
  });

  it('keeps the server message and exit 3 for ADMIN_REQUIRED', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('ADMIN_REQUIRED', 'admin only')));
    const err = await fail(run(['access', 'check', '/a', '--user', 'c'.repeat(24)]));
    expect(err.message).toBe('admin only');
    expect(err.exitCode).toBe(EXIT.FORBIDDEN);
  });

  it('maps POLICY_MODEL_REQUIRED to exit 7', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE));
    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('POLICY_MODEL_REQUIRED')));
    await expect(run(['access', 'check', '/a'])).rejects.toMatchObject({ exitCode: EXIT.UNAVAILABLE });
  });
});

describe('access me', () => {
  const A = 'a'.repeat(24);
  const B = 'b'.repeat(24);
  const OPS = { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false };
  const ME = {
    authorityMode: 'model',
    roles: [{ id: A, name: 'Editors' }],
    implicitRoles: [{ id: B, name: 'everyone' }],
    root: {
      scope: 'root',
      bindings: [{ principalType: 'role', principalId: B, bindingLevel: 'manage' }],
      accountLevel: 'manage',
      effectiveLevel: 'read',
      operations: { createPage: false },
    },
    policies: [
      {
        policyId: A,
        anchor: { pageId: B, path: '/team/spec' },
        bindings: [{ principalType: 'user', principalId: B, bindingLevel: 'read' }],
        accountLevel: 'read',
        effectiveLevel: 'read',
        operations: OPS,
      },
    ],
    next: A,
  };

  it('prints the same response as --json and sends no query by default', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, ME));
    await run(['access', 'me', '--json']);
    expect(urls()).toEqual(['https://wiki.example.com/api/access/me']);
    expect(printed()).toEqual(ME);
  });

  it('shows the three levels apart, the true operations, "-" for none and the continuation', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, ME));
    await run(['access', 'me']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('Editors');
    expect(out).toMatch(/root account level\s+manage/);
    expect(out).toMatch(/root effective level\s+read/);
    expect(out).toMatch(/root createPage\s+false/);
    expect(out).toContain('/team/spec');
    expect(out).toMatch(/binding level\s+user:b+=read/);
    expect(out).toMatch(/operations\s+readContent$/m);
    expect(out).toContain(`Continue: crowi access me --after ${A}`);
    expect(out).not.toContain('pat-1');
  });

  it('says there is nothing to list when no policy names you', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...ME, policies: [], next: null }));
    await run(['access', 'me']);
    const out = stdout.mock.calls.map((c) => String(c[0])).join('');
    expect(out).toContain('No readable policy anchors');
    expect(out).not.toContain('Continue:');
  });

  it('passes --after and --limit as the query', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...ME, policies: [], next: null }));
    await run(['access', 'me', '--after', A, '--limit', '25', '--json']);
    expect(urls()).toEqual([`https://wiki.example.com/api/access/me?after=${A}&limit=25`]);
  });

  it('refuses a malformed --after or --limit before any request, and an unknown flag', async () => {
    for (const args of [
      ['--after', 'XYZ'],
      ['--after', A.toUpperCase()],
      ['--limit', '0'],
      ['--limit', '201'],
      ['--limit', '1.5'],
      ['--limit', '1e1'],
      ['--limit', 'x'],
    ]) {
      const err = await fail(run(['access', 'me', ...args]));
      expect(err).toBeInstanceOf(CliError);
      expect([args, err.exitCode]).toEqual([args, EXIT.INVALID]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(run(['access', 'me', '--user', A])).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps scope, model, stale, unavailable and an older server to their exits', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const scope = await fail(run(['access', 'me']));
    expect([scope.exitCode, scope.message]).toEqual([EXIT.FORBIDDEN, expect.stringContaining('crowi login --scope "pages:read pages:write"')]);

    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('POLICY_MODEL_REQUIRED')));
    expect((await fail(run(['access', 'me']))).exitCode).toBe(EXIT.UNAVAILABLE);

    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('POLICY_REVISION_STALE')));
    expect((await fail(run(['access', 'me']))).exitCode).toBe(EXIT.CONFLICT);

    fetchMock.mockResolvedValueOnce(jsonResponse(503, errBody('AUTHORIZATION_UNAVAILABLE')));
    expect((await fail(run(['access', 'me']))).exitCode).toBe(EXIT.UNAVAILABLE);

    fetchMock.mockResolvedValueOnce(jsonResponse(404, errBody('NOT_FOUND')));
    const older = await fail(run(['access', 'me']));
    expect([older.exitCode, older.message]).toEqual([EXIT.NOT_FOUND, expect.stringContaining('`access me`')]);
  });
});
