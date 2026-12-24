import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IDEMPOTENCY_KEY_PATTERN } from '@crowi/api-contract';
import { Command } from 'commander';

import { upsertProfile } from '../lib/config';
import { type CliError, EXIT, setRefreshHook } from '../lib/http';
import { registerMv } from './mv';

/**
 * These tests pin the Idempotency-Key header on both rename routes `crowi
 * mv` can take (single-page and subtree) — a server enforcing RFC-0021
 * Phase 2c-2a rejects a rename request that lacks the header with a 400.
 */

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
let stderr: jest.SpyInstance;
let stdout: jest.SpyInstance;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-mv-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: 'https://wiki.example.com', tokens: { accessToken: 'pat-1', scope: 'pages:write' } });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  }
  global.fetch = originalFetch;
  stderr.mockRestore();
  stdout.mockRestore();
  setRefreshHook(undefined);
});

function build(): Command {
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerMv(program);
  return program;
}

/** The `(url, init)` call whose `init.method` matches, for header inspection. */
function callFor(mock: jest.Mock<Promise<Response>, [string, RequestInit]>, method: string): RequestInit {
  const call = mock.mock.calls.find(([, init]) => init.method === method);
  if (!call) throw new Error(`no ${method} call was made`);
  return call[1];
}

describe('crowi mv — idempotency key', () => {
  it('sends an idempotency key on the single-page rename', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/old', revision: { _id: 'r1' } } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/new' }, renamed_count: 1 }));

    await build().parseAsync(['mv', '/old', '/new'], { from: 'user' });

    const init = callFor(fetchMock, 'POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toMatch(IDEMPOTENCY_KEY_PATTERN);
  });

  it('sends an idempotency key on the subtree rename', async () => {
    // No page document at the old path (404) → falls back to the path-keyed
    // subtree rename.
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { error: { code: 'PAGE_NOT_FOUND', message: 'nope' } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { renamed_count: 3 }));

    await build().parseAsync(['mv', '/old-folder', '/new-folder'], { from: 'user' });

    const init = callFor(fetchMock, 'POST');
    expect((init.body as string).length).toBeGreaterThan(0);
    const headers = init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toMatch(IDEMPOTENCY_KEY_PATTERN);
  });
});

describe('crowi mv — preview, confirmations and pending (RFC-0026 E-5)', () => {
  const page = () => jsonResponse(200, { page: { _id: 'p1', path: '/old', revision: { _id: 'r1' } } });
  const posts = () => fetchMock.mock.calls.filter(([, init]) => init.method === 'POST');
  const stdoutText = () => stdout.mock.calls.map(([line]) => String(line)).join('');
  const stderrText = () => stderr.mock.calls.map(([line]) => String(line)).join('');

  it('--preview sends the move (with --no-redirect as create_redirect: false) to the preview only, and prints what to execute with', async () => {
    fetchMock.mockResolvedValueOnce(page());
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        mode: 'model',
        sameScope: false,
        visiblePageCount: 2,
        visibleAnchorCount: 0,
        canExecute: true,
        allowedStrategies: [{ strategy: 'adopt-destination', allowed: true, reason: null }],
        previewToken: 'v1.tok',
        effects: [{ kind: 'destination-absorption', visiblePageCount: 2 }],
        confirmation: { scopeEffect: { digest: 'dig' } },
      }),
    );
    await build().parseAsync(['mv', '/old', '/new', '--preview', '--no-redirect', '--strategy', 'adopt-destination'], { from: 'user' });
    const [[url, init]] = posts();
    expect(url).toMatch(/\/api\/pages\/move-preview$/);
    expect(JSON.parse(init.body as string)).toEqual({
      page_id: 'p1',
      new_path: '/new',
      include_descendants: false,
      create_redirect: false,
      strategy: 'adopt-destination',
    });
    expect((init.headers as Record<string, string>)['idempotency-key']).toBeUndefined();
    expect(stdoutText()).toContain('--preview-token v1.tok');
    expect(stdoutText()).toContain('--confirm-scope-change dig');
    expect(posts()).toHaveLength(1);
  });

  it('forwards the token, strategy and confirmations, and prints the key it sends before sending', async () => {
    fetchMock.mockResolvedValueOnce(page());
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/new' }, renamed_count: 1 }));
    await build().parseAsync(['mv', '/old', '/new', '--preview-token', 'v1.tok', '--strategy', 'keep-original', '--confirm-scope-change', 'dig'], {
      from: 'user',
    });
    const [[, init]] = posts();
    expect(JSON.parse(init.body as string)).toMatchObject({
      previewToken: 'v1.tok',
      strategy: 'keep-original',
      scopeConfirmationDigest: 'dig',
      create_redirect: true,
    });
    const key = (init.headers as Record<string, string>)['idempotency-key'];
    expect(stderrText()).toContain(`Idempotency-Key: ${key}`);
  });

  it('a 202 is not a success: exit 1, and the same command with the printed key sends the same body under it', async () => {
    fetchMock.mockResolvedValueOnce(page());
    fetchMock.mockResolvedValueOnce(jsonResponse(202, { outcome: 'pending', operationId: 'op-7' }));
    const failed = await build()
      .parseAsync(['mv', '/old', '/new'], { from: 'user' })
      .then(
        () => undefined,
        (err: unknown) => err as { exitCode?: number },
      );
    expect(failed?.exitCode).toBe(1);
    const [[, first]] = posts();
    const key = (first.headers as Record<string, string>)['idempotency-key'];
    expect(stdoutText()).toContain(`--idempotency-key ${key}`);
    expect(stdoutText()).not.toContain('Moved');

    fetchMock.mockResolvedValueOnce(page());
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/new' }, renamed_count: 1 }));
    await build().parseAsync(['mv', '/old', '/new', '--idempotency-key', key], { from: 'user' });
    const second = posts()[1][1];
    expect((second.headers as Record<string, string>)['idempotency-key']).toBe(key);
    expect(second.body).toBe(first.body);
  });

  it('refuses an unknown strategy and a destructive confirmation without its reason before sending anything', async () => {
    for (const args of [
      ['--strategy', 'merge'],
      ['--confirm-destructive', 'd'],
    ]) {
      fetchMock.mockResolvedValueOnce(page());
      const failed = await build()
        .parseAsync(['mv', '/old', '/new', ...args], { from: 'user' })
        .then(
          () => undefined,
          (err: unknown) => err as { exitCode?: number },
        );
      expect(failed).toBeDefined();
    }
    expect(posts()).toHaveLength(0);
  });

  it('says to preview first when no --preview-token was given, and leaves a stale one as the server says', async () => {
    const run = async (...flags: string[]) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { page: { _id: 'p1', path: '/old', revision: { _id: 'r1', body: '' } } }));
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'PREVIEW_STALE', message: 'Move preview is stale' } }));
      return build()
        .parseAsync(['mv', '/old', '/new', ...flags], { from: 'user' })
        .then(
          () => undefined,
          (err: unknown) => err as CliError,
        );
    };
    const without = await run();
    expect(without).toMatchObject({ exitCode: EXIT.CONFLICT, apiCode: 'PREVIEW_STALE', message: expect.stringContaining('with --preview first') });
    expect(without?.message).toContain('--preview-token');
    expect(without?.message).not.toContain('stale');

    expect(await run('--preview-token', 'v1.old')).toMatchObject({ exitCode: EXIT.CONFLICT, message: 'Move preview is stale' });
  });

  it('says to preview first for a folder without a page too', async () => {
    const run = async (...flags: string[]) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(404, { error: { code: 'PAGE_NOT_FOUND', message: 'not found' } }));
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'PREVIEW_STALE', message: 'Move preview is stale' } }));
      return build()
        .parseAsync(['mv', '/folder', '/new', ...flags], { from: 'user' })
        .then(
          () => undefined,
          (err: unknown) => err as CliError,
        );
    };
    const without = await run();
    expect(without).toMatchObject({ exitCode: EXIT.CONFLICT, apiCode: 'PREVIEW_STALE', message: expect.stringContaining('with --preview first') });
    expect(without?.message).toContain('--preview-token');
    expect(without?.message).not.toContain('stale');

    expect(await run('--preview-token', 'v1.old')).toMatchObject({ exitCode: EXIT.CONFLICT, message: 'Move preview is stale' });
  });
});
