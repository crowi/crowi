import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { AccessChangeCommandSchema, AccessChangePlanSchema } from '@crowi/api-contract';
import { Command } from 'commander';

import { execution, id, plan } from '../lib/access-change-fixtures';
import { ADHOC_ALIAS, upsertProfile } from '../lib/config';
import type { CliError } from '../lib/http';
import { EXIT, setRefreshHook } from '../lib/http';
import { registerAccess } from './access';
import { registerAccessPlan } from './access-plan';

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

const PAGE = id(1);
const KEY = 'abcdefghijklmnopqrstuv';
const PAGE_RESPONSE = { page: { _id: PAGE, path: '/team/doc', revision: { _id: 'r1' } } };
const BINDINGS = [{ principalType: 'role', principalId: id(2), level: 'read' }];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-access-plan-'));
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
  registerAccessPlan(p);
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

function planFile(content: unknown, name = 'plan.json'): string {
  const path = join(tmpRoot, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

describe('access plan: input', () => {
  it('resolves a path to the page id and sends a replace command that the contract accepts', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, PAGE_RESPONSE));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['access', 'plan', '/team/doc', '--file', planFile({ bindings: BINDINGS }), '--idempotency-key', KEY]);
    expect(urls()[1]).toBe('https://wiki.example.com/api/access-change-plans');
    const body = sentBody(1);
    expect(AccessChangeCommandSchema.safeParse(body.command).success).toBe(true);
    expect(body.command).toEqual({ kind: 'page-policy.replace', pageId: PAGE, bindings: BINDINGS });
    expect(headerOf(1, 'Idempotency-Key')).toBe(KEY);
  });

  it('lowercases an id and does not read the page; inherit carries no marker', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--idempotency-key', KEY]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBody(0).command).toEqual({ kind: 'page-policy.inherit', pageId: PAGE });
    expect(AccessChangeCommandSchema.safeParse(sentBody(0).command).success).toBe(true);
    const upper = 'ABCDEF'.padEnd(24, 'A');
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['access', 'plan', upper, '--file', planFile({ inherit: true }), '--idempotency-key', KEY]);
    expect(sentBody(1).command.pageId).toBe(upper.toLowerCase());
  });

  it.each([
    ['both', { bindings: BINDINGS, inherit: true }],
    ['neither', {}],
    ['inherit false', { inherit: false }],
    ['extra kind', { bindings: BINDINGS, kind: 'role.delete' }],
    ['extra pageId', { bindings: BINDINGS, pageId: id(9) }],
    ['extra previewDigest', { inherit: true, previewDigest: 'x' }],
    ['bindings not an array', { bindings: 'x' }],
    ['array file', []],
  ])('rejects %s with exit 6 before anything is sent', async (_name, content) => {
    const e = await fail(run(['access', 'plan', PAGE, '--file', planFile(content)]));
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(err()).not.toContain('Idempotency-Key');
  });

  it('rejects invalid JSON, an unreadable file and an over-limit file with exit 6', async () => {
    expect((await fail(run(['access', 'plan', PAGE, '--file', planFile('{nope')]))).exitCode).toBe(EXIT.INVALID);
    expect((await fail(run(['access', 'plan', PAGE, '--file', join(tmpRoot, 'missing.json')]))).exitCode).toBe(EXIT.INVALID);
    const big = JSON.stringify({ bindings: [], pad: 'a'.repeat(131073) });
    expect((await fail(run(['access', 'plan', PAGE, '--file', planFile(big)]))).exitCode).toBe(EXIT.INVALID);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads stdin for --file - and refuses 131073 bytes', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'stdin');
    const setStdin = (text: string) => Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from(text)]), configurable: true });
    try {
      setStdin(JSON.stringify({ inherit: true }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
      await run(['access', 'plan', PAGE, '--file', '-', '--idempotency-key', KEY]);
      expect(sentBody(0).command.kind).toBe('page-policy.inherit');
      setStdin(' '.repeat(131073));
      expect((await fail(run(['access', 'plan', PAGE, '--file', '-']))).exitCode).toBe(EXIT.INVALID);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(process, 'stdin', original);
    }
  });

  it('--dry-run calls only the preview route, prints no key and ignores --idempotency-key', async () => {
    const { preview } = await import('../lib/access-change-fixtures');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, preview()));
    await run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--dry-run', '--idempotency-key', 'bad key', '--preview-digest', 'dg-1']);
    expect(urls()).toEqual(['https://wiki.example.com/api/access-change-plans/preview']);
    expect(sentBody(0)).toEqual({ command: { kind: 'page-policy.inherit', pageId: PAGE }, previewDigest: 'dg-1' });
    expect(headerOf(0, 'Idempotency-Key')).toBeUndefined();
    expect(err()).not.toContain('Idempotency-Key');
    expect(out()).toContain('previewDigest: digest-1');
  });

  it('rejects a malformed --idempotency-key with exit 6 and sends nothing', async () => {
    const e = await fail(run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--idempotency-key', 'short']));
    expect(e.exitCode).toBe(EXIT.INVALID);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('access apply / status', () => {
  it('apply posts {} and status gets the plan; a bad plan id is exit 6', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, plan({ state: 'completed', execution: execution() })));
    await run(['access', 'apply', id(5)]);
    expect(urls()[0]).toBe(`https://wiki.example.com/api/access-change-plans/${id(5)}/apply`);
    expect(sentBody(0)).toEqual({});
    expect(process.exitCode).toBeUndefined();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, plan({ state: 'failed' })));
    await run(['access', 'status', id(5)]);
    expect(fetchMock.mock.calls[1][1].method).toBe('GET');
    expect(process.exitCode).toBeUndefined();
    expect((await fail(run(['access', 'apply', 'ABC']))).exitCode).toBe(EXIT.INVALID);
    expect((await fail(run(['access', 'status', id(5).toUpperCase().replace(/[0-9]/g, 'A')]))).exitCode).toBe(EXIT.INVALID);
  });

  it('apply pending / failed writes the DTO to stdout and sets process.exitCode instead of throwing', async () => {
    const pending = plan({ state: 'executing', execution: execution({ outcome: 'pending', pendingReason: 'in-progress' }) });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, pending));
    await run(['access', 'apply', id(5), '--json']);
    expect(JSON.parse(out())).toEqual(AccessChangePlanSchema.parse(pending));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    fetchMock.mockResolvedValueOnce(jsonResponse(200, plan({ state: 'failed', execution: execution({ outcome: 'failed', failureCode: 'plan-stale' }) })));
    await run(['access', 'apply', id(5)]);
    expect(process.exitCode).toBe(EXIT.CONFLICT);
  });

  it('APPROVAL_REQUIRED leaves stdout empty, shows the reviewUrl on stderr and exits 1', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(409, errBody('APPROVAL_REQUIRED', { planId: id(5), reviewUrl: 'https://wiki.example.com/r' })));
    const e = await fail(run(['access', 'apply', id(5)]));
    expect(e.exitCode).toBe(1);
    expect(out()).toBe('');
    expect(err()).toContain('reviewUrl: https://wiki.example.com/r');
  });

  it('keeps planId and creationKey of a 500 on stderr', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR', { planId: id(5), creationKey: KEY })));
    const e = await fail(run(['access', 'apply', id(5)]));
    expect(e.exitCode).toBe(1);
    expect(err()).toContain(`planId: ${id(5)}`);
    expect(err()).toContain(`creationKey: ${KEY}`);
  });

  it('explains a missing scope with the plan read scopes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE', { requiredScope: 'roles:propose' })));
    const e = await fail(run(['access', 'status', id(5)]));
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toContain('roles:read roles:propose');
  });
});

describe('access plan: key and retry guidance', () => {
  it('prints Idempotency-Key and Target-Page before the POST, also under --quiet and --json', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(201, plan()));
    await run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--quiet', '--json']);
    const lines = err();
    expect(lines).toMatch(/Idempotency-Key: [A-Za-z0-9_-]{22}\n/);
    expect(lines).toContain(`Target-Page: ${PAGE}`);
    const keyWrite = stderr.mock.invocationCallOrder[0];
    expect(keyWrite).toBeLessThan(fetchMock.mock.invocationCallOrder[0]);
    expect(() => JSON.parse(out())).not.toThrow();
  });

  it('a rejected fetch exits 1 with the key, the page id and a retry line; stdout stays empty', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const file = planFile({ inherit: true });
    const e = await fail(run(['access', 'plan', PAGE, '--file', file, '--idempotency-key', KEY]));
    expect(e.exitCode).toBe(1);
    expect(out()).toBe('');
    expect(err()).toContain(`Idempotency-Key: ${KEY}`);
    expect(err()).toContain(`Target-Page: ${PAGE}`);
    expect(err()).toContain(`retry with the same key: crowi --profile work access plan ${PAGE} --file ${file} --idempotency-key ${KEY}`);
  });

  it('keeps the original path in the retry line when it holds spaces and quotes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR')));
    const file = planFile({ inherit: true }, "My Plans o'brien.json");
    await fail(run(['access', 'plan', PAGE, '--file', file, '--idempotency-key', KEY]));
    const line = err()
      .split('\n')
      .find((l) => l.startsWith('retry with the same key: '));
    expect(line).toBeDefined();
    const argv = execFileSync('/bin/sh', ['-c', `printf '%s\\0' ${line?.replace('retry with the same key: crowi', '')}`], { encoding: 'utf8' }).split('\0');
    expect(argv[argv.indexOf('--file') + 1]).toBe(file);
  });

  it('adds the stdin note for --file -', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', { value: Readable.from([Buffer.from('{"inherit":true}')]), configurable: true });
    try {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      await fail(run(['access', 'plan', PAGE, '--file', '-', '--idempotency-key', KEY]));
      const lines = err().split('\n');
      const i = lines.findIndex((l) => l.startsWith('retry with the same key: '));
      expect(lines[i + 1]).toContain('read from stdin');
    } finally {
      if (original) Object.defineProperty(process, 'stdin', original);
    }
  });

  it('a failing page lookup prints no key and no retry guidance', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const e = await fail(run(['access', 'plan', '/team/doc', '--file', planFile({ inherit: true })]));
    expect(e.exitCode).toBe(1);
    expect(err()).not.toContain('Idempotency-Key');
    expect(err()).not.toContain('retry with the same key');
  });

  it('a missing page is exit 4', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, errBody('PAGE_NOT_FOUND')));
    expect((await fail(run(['access', 'plan', '/nope', '--file', planFile({ inherit: true })]))).exitCode).toBe(EXIT.NOT_FOUND);
  });

  it('names the stored profile that was used, not the default', async () => {
    upsertProfile({ alias: 'staging', endpoint: 'https://staging.example.com', tokens: { accessToken: 'pat-2', scope: 'pages:read pages:write' } });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await fail(run(['--profile', 'staging', 'access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--idempotency-key', KEY]));
    expect(err()).toContain(`crowi --profile staging access plan ${PAGE}`);
  });

  it('an ad-hoc target puts --url in the retry line and never shows the token', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, errBody('INTERNAL_ERROR')));
    await fail(
      run(['--url', 'http://127.0.0.1:4304', '--token', 'secret-tok', 'access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--idempotency-key', KEY]),
    );
    expect(ADHOC_ALIAS).toBeTruthy();
    expect(err()).toContain('crowi --url http://127.0.0.1:4304 access plan');
    expect(err()).not.toContain('secret-tok');
    expect(err()).toContain('the token is not shown');
  });

  it('a resend with the same id, file, digest and key sends the same header and body, even when reading the page would 403', async () => {
    const file = planFile({ bindings: BINDINGS });
    fetchMock.mockResolvedValue(jsonResponse(201, plan()));
    await run(['access', 'plan', PAGE, '--file', file, '--preview-digest', 'dg', '--idempotency-key', KEY]);
    await run(['access', 'plan', PAGE, '--file', file, '--preview-digest', 'dg', '--idempotency-key', KEY]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentBody(0)).toEqual(sentBody(1));
    expect(headerOf(0, 'Idempotency-Key')).toBe(headerOf(1, 'Idempotency-Key'));
  });

  it('a replayed plan in any state is shown with replay: true and exits 0', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, plan({ replay: true, state: 'executing', execution: execution({ outcome: 'pending', pendingReason: 'in-progress' }) })),
    );
    await run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--idempotency-key', KEY]);
    expect(out()).toContain('replay: true');
    expect(process.exitCode).toBeUndefined();
  });

  it('--quiet keeps the key line', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, plan()));
    await run(['access', 'plan', PAGE, '--file', planFile({ inherit: true }), '--quiet']);
    expect(err()).toContain('Idempotency-Key:');
  });

  it('explains a missing scope with the access plan scopes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(403, errBody('INSUFFICIENT_SCOPE')));
    const e = await fail(run(['access', 'plan', PAGE, '--file', planFile({ inherit: true })]));
    expect(e.exitCode).toBe(EXIT.FORBIDDEN);
    expect(e.message).toContain('pages:read pages:write page-access:propose');
  });
});

describe('registration', () => {
  it('attaches to the access group and offers no approval command', () => {
    const p = program();
    const access = p.commands.find((c) => c.name() === 'access');
    expect(access?.commands.map((c) => c.name()).sort()).toEqual(['apply', 'check', 'me', 'plan', 'show', 'status']);
    const apply = access?.commands.find((c) => c.name() === 'apply');
    expect(apply?.options.map((o) => o.long)).not.toContain('--yes');
  });

  it('throws when the access group is missing', () => {
    expect(() => registerAccessPlan(new Command())).toThrow(/registerAccess/);
  });
});

describe('published docs (AC-04)', () => {
  const root = join(__dirname, '..', '..', '..', '..');
  const page = (locale: string, name: string) => readFileSync(join(root, 'apps', 'crowi-site', 'content', 'docs', locale, name), 'utf8');
  const locales = ['ja', 'en'] as const;
  const phrases = {
    ja: ['Web での承認が必要', '従来の strategy と確認の規則のまま'],
    en: ['needs approval on the Web', 'still follow their existing strategy and confirmation rules'],
  };
  const relogin = 'crowi login https://wiki.example.com --scope "pages:read pages:write profile:read page-access:propose roles:read roles:propose"';

  it.each(locales)('%s: guide/cli and reference/cli name the commands and flags', (locale) => {
    for (const name of ['guide/cli.mdx', 'reference/cli.mdx']) {
      const text = page(locale, name);
      for (const needle of [
        'access plan',
        'access apply',
        'access status',
        'access restore-plan',
        'roles plan',
        '--dry-run',
        '--idempotency-key',
        '--preview-digest',
        '--file',
      ]) {
        expect(text).toContain(needle);
      }
    }
    expect(page(locale, 'guide/cli.mdx')).toContain(relogin);
  });

  it.each(locales)('%s: reference/api lists the plan and restore tools and the three scopes', (locale) => {
    const text = page(locale, 'reference/api.mdx');
    for (const needle of [
      'crowi_preview_access_change',
      'crowi_propose_access_change',
      'crowi_get_access_change_plan',
      'crowi_apply_access_change_plan',
      'crowi_preview_policy_restore',
      'crowi_propose_policy_restore',
      'page-access:propose',
      'roles:read',
      'roles:propose',
    ]) {
      expect(text).toContain(needle);
    }
  });

  it.each(locales)('%s: guide/mcp names the restore tools and the operation id source', (locale) => {
    const text = page(locale, 'guide/mcp.mdx');
    for (const needle of ['crowi_preview_policy_restore', 'crowi_propose_policy_restore', 'execution.operationId', 'RESTORE_CONFLICT', 'RESTORE_UNAVAILABLE']) {
      expect(text).toContain(needle);
    }
  });

  it.each(locales)('%s: guide/mcp has no login command and states the token reissue', (locale) => {
    const text = page(locale, 'guide/mcp.mdx');
    expect(text).not.toContain('crowi login');
    expect(text).toContain(locale === 'ja' ? '個人用 access token を発行' : 'issue a personal access token');
  });

  it.each(locales)('%s: guides carry the fixed approval phrases', (locale) => {
    for (const name of ['guide/cli.mdx', 'guide/mcp.mdx']) {
      const text = page(locale, name);
      for (const phrase of phrases[locale]) expect(text).toContain(phrase);
    }
  });
});
