import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { Command } from 'commander';

import { BATCH_MOVE_WAIT_LIMIT_MS, mappingFormatOf, parseMapping } from '../lib/batch-move';
import { getProfile, loadConfig, upsertProfile } from '../lib/config';
import { setRefreshHook } from '../lib/http';
import { installRefreshHook } from '../lib/refresh';
import { registerBatchMove } from './batch-move';

jest.mock('node:readline/promises', () => ({ createInterface: jest.fn() }));

const ENDPOINT = 'https://wiki.example.com';
const OP = 'a'.repeat(24);
const OP2 = 'b'.repeat(24);
const PAGE_ID = 'c'.repeat(24);
const TOKEN = `v1.${'t'.repeat(43)}`;

type Handler = (url: string, init: RequestInit) => Promise<Response>;

let fetchMock: jest.Mock<Promise<Response>, [string, RequestInit]>;
let tmpRoot: string;
let stdout: jest.SpyInstance;
let stderr: jest.SpyInstance;
const originalFetch = global.fetch;
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;
const originalTty = process.stdin.isTTY;
const answers: string[] = [];
const questions: string[] = [];

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'crowi-cli-batch-'));
  process.env.XDG_CONFIG_HOME = tmpRoot;
  delete process.env.CROWI_PROFILE;
  delete process.env.CROWI_URL;
  delete process.env.CROWI_TOKEN;
  jest.spyOn(process, 'cwd').mockReturnValue(tmpRoot);
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  answers.length = 0;
  questions.length = 0;
  (createInterface as jest.Mock).mockImplementation(() => ({
    question: async (text: string) => {
      questions.push(text);
      return answers.shift() ?? 'n';
    },
    close: () => undefined,
  }));
  process.stdin.isTTY = true;
  setRefreshHook(undefined);
  upsertProfile({ alias: 'work', endpoint: ENDPOINT, tokens: { accessToken: 'pat-1', scope: 'pages:write' } });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  rmSync(tmpRoot, { recursive: true, force: true });
  if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  global.fetch = originalFetch;
  process.stdin.isTTY = originalTty;
  setRefreshHook(undefined);
});

// --- helpers ----------------------------------------------------------------

const run = (...argv: string[]) => {
  const program = new Command();
  program.exitOverride();
  program.option('-p, --profile <alias>').option('--url <baseUrl>').option('--token <accessToken>').option('--json').option('-q, --quiet');
  registerBatchMove(program);
  return program.parseAsync(argv, { from: 'user' });
};

const reply = (status: number, body: unknown): Response => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

/** Answer the requests in order; a handler may stand in for one. */
const serve = (...steps: Array<Response | Handler>) => {
  for (const step of steps) fetchMock.mockImplementationOnce(typeof step === 'function' ? step : async () => step);
};

const stdoutText = () => stdout.mock.calls.map(([text]) => String(text)).join('');
const stderrText = () => stderr.mock.calls.map(([text]) => String(text)).join('');
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init.method} ${new URL(url).pathname}`);
const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body as string);
const headersOf = (call: number) => fetchMock.mock.calls[call][1].headers as Record<string, string>;
const resumeFiles = () => readdirSync(tmpRoot).filter((name) => name.startsWith('crowi-batch-move-'));
const writeInput = (name: string, content: string) => {
  const path = join(tmpRoot, name);
  writeFileSync(path, content);
  return path;
};
const oneMove = [{ from_path: '/a', to_path: '/b' }];
const mapping = () => writeInput('moves.json', JSON.stringify(oneMove));

const previewBody = (counts: number[], conflicts: unknown[] = []) => ({
  notice: 'hidden pages move too',
  canExecute: conflicts.length === 0,
  previewToken: conflicts.length === 0 ? TOKEN : null,
  accessChange: conflicts.length === 0 ? 'none' : null,
  limits: { maxEntries: 100, maxPages: 500, entries: counts.length, pages: counts.reduce((sum, n) => sum + n, 0) },
  entries: counts.map((pageCount, index) => ({
    index,
    source: { pageId: null, path: `/from${index}` },
    toPath: `/to${index}`,
    includeDescendants: false,
    createRedirect: false,
    pageCount,
    redirectPaths: [],
  })),
  conflicts,
});
const conflict = { code: 'BATCH_MOVE_CYCLE', entryIndexes: [0], path: '/b', message: 'cycle' };
const resultBody = (operationId = OP) => ({
  outcome: 'succeeded',
  operationId,
  accessChange: 'none',
  counts: { entries: 1, pages: 1, moved: 1, redirects: 0 },
  entries: [{ index: 0, fromPath: '/a', toPath: '/b', pageCount: 1, redirectPaths: [] }],
});
const pendingBody = (retryAt: string | null = null) => ({ outcome: 'pending', operationId: OP, retryAt });
const statusBody = (state: 'pending' | 'succeeded' | 'failed', resumable = state === 'pending') => ({
  operationId: OP,
  state,
  counts: { entries: 1, pages: 1, sealed: 1, moved: 0, released: 0, redirects: 0 },
  blocked: null,
  resumable,
  undoable: false,
});
const error = (status: number, code: string, message = code) => reply(status, { error: { code, message } });
const reverseBody = (rows: number, remaining: number, pageCounts: number[] = Array(rows).fill(1)) => ({
  operationId: OP,
  notice: 'notice',
  state: 'succeeded',
  moves: Array.from({ length: rows }, (_, i) => ({ page_id: PAGE_ID, to_path: `/back${i}`, include_descendants: false, create_redirect: false })),
  remaining,
  entries: [
    {
      index: 0,
      fromPath: '/a',
      toPath: '/b',
      form: rows === 0 ? 'left-out' : 'folder',
      reason: null,
      message: null,
      moveIndexes: Array.from({ length: rows }, (_, i) => i),
      remaining,
      pageCount: pageCounts[0] ?? 0,
      comesAlong: [{ path: '/b/new', returnsTo: '/a/new' }],
      renamedInside: [],
      notReturned: [{ path: '/b/gone', originalPath: '/a/gone', reason: 'RETURNS_BELOW_ITSELF' }],
    },
  ],
});

/** A request that answers only by being aborted. */
const hang: Handler = (_url, init) => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
/** Headers arrive, the body never does. */
const hangBody: Handler = async (_url, init) =>
  ({
    ok: true,
    status: 200,
    text: () => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
  }) as unknown as Response;

/** Fake the clock only: the command also reads files and response bodies, which need the real event loop. */
const useClock = (now?: Date) => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'], ...(now ? { now } : {}) });
/** Let the command run until it has made `count` requests and settled into its next wait. */
const sent = async (count: number) => {
  while (fetchMock.mock.calls.length < count) await new Promise(setImmediate);
  for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
};

// --- AC-16 ------------------------------------------------------------------

describe('crowi batch-move — reading the mapping table (AC-16)', () => {
  it('reads JSON as an array or { moves }', () => {
    expect(parseMapping('[{"from_path":"a","to_path":"/b"}]', 'json')).toEqual([{ from_path: '/a', to_path: '/b' }]);
    expect(parseMapping(`\uFEFF{"moves":[{"page_id":"${PAGE_ID}","to_path":"/b","include_descendants":true}]}`, 'json')).toEqual([
      { page_id: PAGE_ID, to_path: '/b', include_descendants: true },
    ]);
  });

  it('reads CSV with quotes, a BOM and CRLF, taking a 24-hex source as a page id', () => {
    const csv = `\uFEFFsource,to_path,include_descendants,create_redirect\r\n"/a, ""x""\r\nmore",/b,true,\r\n${PAGE_ID},/c,,false\r\n\r\n`;
    expect(parseMapping(csv, 'csv')).toEqual([
      { from_path: '/a, "x"\r\nmore', to_path: '/b', include_descendants: true },
      { page_id: PAGE_ID, to_path: '/c', create_redirect: false },
    ]);
  });

  it.each([
    ['source,to_path,create_redirect\n/a,/b,yes', 'csv', 'line 2'],
    ['source,to_path\n/a,/b\n,/c', 'csv', 'line 3'],
    ['source,to_path,extra\n/a,/b,1', 'csv', 'unknown column'],
    ['source,to_path\n"/a,/b', 'csv', 'not closed'],
    ['[{"to_path":"/b"}]', 'json', 'row 1'],
    [`[{"from_path":"/a","page_id":"${PAGE_ID}","to_path":"/b"}]`, 'json', 'exactly one'],
    ['[{"from_path":"/a","to_path":"/b","x":1}]', 'json', 'row 1'],
    ['[{"from_path":"","to_path":"/b"}]', 'json', 'must not be empty'],
    ['[{"from_path":"/a","to_path":""}]', 'json', 'must not be empty'],
    ['[]', 'json', 'empty'],
    ['source,to_path\n', 'csv', 'empty'],
    [JSON.stringify(Array(101).fill(oneMove[0])), 'json', '101 rows'],
    [`source,to_path\n${'/a,/b\n'.repeat(101)}`, 'csv', 'at most 100'],
  ] as const)('refuses %s', (text, format, message) => {
    expect(() => parseMapping(text, format)).toThrow(expect.objectContaining({ exitCode: 6, message: expect.stringContaining(message) }));
  });

  it('picks the format by extension, and by the first character on standard input', () => {
    expect(mappingFormatOf('x.CSV', '[')).toBe('csv');
    expect(mappingFormatOf('x.txt', 'source')).toBe('json');
    expect(mappingFormatOf('-', '  \n [1]')).toBe('json');
    expect(mappingFormatOf('-', '\uFEFF{')).toBe('json');
    expect(mappingFormatOf('-', 'source,to_path')).toBe('csv');
  });

  it('sends nothing for a bad table or a bad combination of inputs', async () => {
    const file = mapping();
    const argvs = [
      ['batch-move'],
      ['batch-move', file, '--reverse', OP],
      ['batch-move', '--reverse', OP, '--resume', 'x'],
      ['batch-move', file, '--print-table'],
      ['batch-move', '--resume', 'x', '--preview'],
      ['batch-move', writeInput('bad.csv', 'source,to_path\n,/b')],
      ['batch-move', join(tmpRoot, 'missing.json')],
    ];
    for (const argv of argvs) await expect(run(...argv)).rejects.toMatchObject({ exitCode: 6 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// --- AC-17 ------------------------------------------------------------------

describe('crowi batch-move — preview, confirm, execute (AC-17)', () => {
  it('sends nothing after the preview when the confirmation is declined', async () => {
    serve(reply(200, previewBody([1])));
    answers.push('n');
    await expect(run('batch-move', mapping())).rejects.toMatchObject({ message: expect.stringContaining('aborted') });
    expect(requests()).toEqual(['POST /api/pages/batch-moves/preview']);
    expect(bodyOf(0)).toEqual({ moves: oneMove });
    expect(resumeFiles()).toEqual([]);
  });

  it('runs after a yes, or without asking with --yes', async () => {
    const file = mapping();
    serve(reply(200, previewBody([1])), reply(200, resultBody()), reply(200, previewBody([1])), reply(200, resultBody()));
    answers.push('y');
    await run('batch-move', file);
    expect(questions).toHaveLength(1);
    expect(bodyOf(1)).toEqual({ moves: oneMove, previewToken: TOKEN });
    expect(headersOf(1)['idempotency-key']).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(stderrText()).toContain(`crowi batch-move --reverse ${OP}`);
    await run('batch-move', file, '--yes');
    expect(questions).toHaveLength(1);
  });

  it('only previews with --preview', async () => {
    serve(reply(200, previewBody([3])));
    await run('batch-move', mapping(), '--preview');
    expect(requests()).toHaveLength(1);
    expect(stdoutText()).toContain('(3 pages)');
  });

  it('exits 5 on a conflict, with or without --preview', async () => {
    for (const extra of [[], ['--preview']]) {
      serve(reply(200, previewBody([1], [conflict])));
      await expect(run('batch-move', mapping(), '--yes', ...extra)).rejects.toMatchObject({ exitCode: 5 });
    }
    expect(requests()).toHaveLength(2);
  });

  it('asks for --yes when there is no terminal or the output is JSON', async () => {
    const file = mapping();
    serve(reply(200, previewBody([1])), reply(200, previewBody([1])));
    await expect(run('--json', 'batch-move', file)).rejects.toMatchObject({ exitCode: 6 });
    process.stdin.isTTY = false;
    await expect(run('batch-move', file)).rejects.toMatchObject({ exitCode: 6 });
    expect(requests()).toHaveLength(2);
    expect(questions).toEqual([]);
  });

  it('puts only the result on stdout with --json --yes', async () => {
    serve(reply(200, previewBody([1])), reply(200, resultBody()));
    await run('--json', 'batch-move', mapping(), '--yes');
    expect(JSON.parse(stdoutText())).toEqual(resultBody());
  });
});

// --- AC-18 ------------------------------------------------------------------

describe('crowi batch-move — waiting for a batch that did not finish (AC-18)', () => {
  const start = () => run('batch-move', mapping(), '--yes');

  it('resends the same body and key after a 202 until it finishes, waiting until retryAt', async () => {
    useClock(new Date('2030-01-01T00:00:00Z'));
    serve(reply(200, previewBody([1])), reply(202, pendingBody('2030-01-01T00:00:05Z')), reply(200, statusBody('pending')), reply(200, resultBody()));
    const done = start();
    await sent(2);
    await jest.advanceTimersByTimeAsync(4000);
    await sent(2);
    expect(requests()).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2000);
    await done;
    expect(requests()).toEqual([
      'POST /api/pages/batch-moves/preview',
      'POST /api/pages/batch-moves',
      `GET /api/pages/batch-moves/${OP}`,
      'POST /api/pages/batch-moves',
    ]);
    expect(bodyOf(3)).toEqual(bodyOf(1));
    expect(headersOf(3)['idempotency-key']).toBe(headersOf(1)['idempotency-key']);
    expect(resumeFiles()).toEqual([]);
  });

  const expectKept = async (done: Promise<unknown>, reason = '') => {
    await expect(done).rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining(reason) });
    expect(resumeFiles()).toHaveLength(1);
    expect(stderrText()).toContain('crowi batch-move --resume');
  };

  it('stops and keeps the file when the batch cannot be resumed', async () => {
    useClock();
    serve(reply(200, previewBody([1])), reply(202, pendingBody()), reply(200, statusBody('pending', false)));
    const done = expectKept(start());
    await sent(2);
    await jest.advanceTimersByTimeAsync(1000);
    await done;
    expect(stderrText()).toContain(OP);
    expect(requests()).toHaveLength(3);
  });

  it.each([
    ['the execute waits for headers', [hang]],
    ['the execute waits for its body', [hangBody]],
    ['the status waits for headers', [reply(202, pendingBody()), hang]],
    ['the status waits for its body', [reply(202, pendingBody()), hangBody]],
    ['retryAt is after the deadline', [reply(202, pendingBody(new Date(Date.now() + 3_600_000).toISOString()))]],
  ] as Array<[string, Array<Response | Handler>]>)('gives up after ten minutes when %s', async (_name, steps) => {
    useClock();
    serve(reply(200, previewBody([1])), ...steps);
    const done = expectKept(start(), 'not finished within 10 minutes');
    await sent(2);
    await jest.advanceTimersByTimeAsync(1000);
    await sent(1 + steps.length);
    await jest.advanceTimersByTimeAsync(BATCH_MOVE_WAIT_LIMIT_MS);
    await done;
    expect(requests()).toHaveLength(1 + steps.length);
  });

  const signedIn = () =>
    upsertProfile({
      alias: 'work',
      endpoint: ENDPOINT,
      tokens: { accessToken: 'old', refreshToken: 'refresh-1', scope: 'pages:write' },
      oauth: { tokenEndpoint: `${ENDPOINT}/api/oauth/token` },
    });
  const rotated = () => reply(200, { access_token: 'new', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600, scope: 'pages:write' });
  const expired = () => error(401, 'UNAUTHENTICATED');

  it('refreshes once when the token expires while waiting, and uses the new token from then on', async () => {
    useClock();
    signedIn();
    installRefreshHook();
    serve(reply(200, previewBody([1])), reply(202, pendingBody()), expired(), rotated(), reply(200, statusBody('pending')), reply(200, resultBody()));
    const done = start();
    await sent(2);
    await jest.advanceTimersByTimeAsync(2000);
    await done;
    expect(requests().filter((request) => request.endsWith('/oauth/token'))).toHaveLength(1);
    expect([headersOf(4).Authorization, headersOf(5).Authorization]).toEqual(['Bearer new', 'Bearer new']);
    expect(fetchMock.mock.calls[3][1].signal).toBeUndefined();
  });

  it('saves the refreshed tokens even when the deadline passes during the refresh, and does not resend', async () => {
    useClock();
    signedIn();
    installRefreshHook();
    serve(reply(200, previewBody([1])), expired(), async () => {
      await new Promise((resolve) => setTimeout(resolve, BATCH_MOVE_WAIT_LIMIT_MS + 1000));
      return rotated();
    });
    const done = expectKept(start());
    await sent(3);
    await jest.advanceTimersByTimeAsync(BATCH_MOVE_WAIT_LIMIT_MS + 2000);
    await done;
    expect(requests()).toHaveLength(3);
    expect(getProfile(loadConfig(), 'work')?.tokens?.refreshToken).toBe('refresh-2');
  });
});

// --- AC-19 ------------------------------------------------------------------

describe('crowi batch-move — the resume file (AC-19)', () => {
  const start = () => run('batch-move', mapping(), '--yes');

  it('is written, readable by its owner only, before the request is sent, and removed on success', async () => {
    let seen: { mode: number; content: unknown } | undefined;
    serve(reply(200, previewBody([1])), async () => {
      const path = join(tmpRoot, resumeFiles()[0]);
      seen = { mode: statSync(path).mode & 0o777, content: JSON.parse(readFileSync(path, 'utf8')) };
      return reply(200, resultBody());
    });
    await start();
    expect(seen).toEqual({
      mode: 0o600,
      content: { version: 1, endpoint: ENDPOINT, idempotencyKey: headersOf(1)['idempotency-key'], moves: oneMove, previewToken: TOKEN },
    });
    expect(JSON.stringify(seen)).not.toContain('pat-1');
    expect(resumeFiles()).toEqual([]);
  });

  it.each([
    ['a fixed refusal of the first request', [error(400, 'BATCH_MOVE_TOO_LARGE')]],
    ['a validation refusal of the first request', [error(400, 'VALIDATION_ERROR')]],
    ['a 403 of the first request', [error(403, 'PAGE_NOT_GRANTED')]],
    ['a 404 of the first request', [error(404, 'PAGE_NOT_FOUND')]],
    ['a policy conflict of the first request', [error(409, 'POLICY_MODEL_REQUIRED')]],
    ['a failed batch', [reply(202, pendingBody()), reply(200, statusBody('failed'))]],
  ] as Array<[string, Response[]]>)('is removed after %s', async (_name, steps) => {
    useClock();
    serve(reply(200, previewBody([1])), ...steps);
    const done = expect(start()).rejects.toMatchObject({ exitCode: 1 });
    await sent(2);
    await jest.advanceTimersByTimeAsync(1000);
    await done;
    expect(resumeFiles()).toEqual([]);
  });

  it.each([
    ['an empty 200', reply(200, '')],
    ['an HTML 200', reply(200, '<html></html>')],
    ['a 200 that is not a result', reply(200, { outcome: 'succeeded' })],
    ['an unknown 400', reply(400, { error: { code: 'SOMETHING', message: 'x' } })],
    ['a 403 that is not from Crowi', reply(403, '<html></html>')],
    ['a 409 for another operation in progress', error(409, 'AUTHORIZATION_OPERATION_IN_PROGRESS')],
    ['a 500', error(500, 'INTERNAL_ERROR')],
  ])('stays after %s', async (_name, answer) => {
    serve(reply(200, previewBody([1])), answer);
    await expect(start()).rejects.toMatchObject({ exitCode: 1 });
    expect(resumeFiles()).toHaveLength(1);
  });

  it('says to preview again, not to resume, when the pages changed after the preview', async () => {
    serve(reply(200, previewBody([1])), error(409, 'PREVIEW_STALE', 'Move preview is stale'));
    await expect(start()).rejects.toMatchObject({ exitCode: 1, message: expect.stringMatching(/changed since the preview.*Run the command again/) });
    expect(resumeFiles()).toEqual([]);
    expect(stderrText()).not.toContain('--resume');
  });

  it('stays after a refusal that follows an accepted request', async () => {
    useClock();
    serve(reply(200, previewBody([1])), reply(202, pendingBody()), reply(200, statusBody('pending')), error(409, 'PREVIEW_STALE'));
    const done = expect(start()).rejects.toMatchObject({ exitCode: 1 });
    await sent(2);
    await jest.advanceTimersByTimeAsync(1000);
    await done;
    expect(resumeFiles()).toHaveLength(1);
  });

  it('stays after a failed connection, and --json names what is needed to continue', async () => {
    serve(reply(200, previewBody([1])), async () => {
      throw new Error('socket hang up');
    });
    await expect(run('--json', 'batch-move', mapping(), '--yes')).rejects.toMatchObject({ exitCode: 1 });
    const answer = JSON.parse(stdoutText());
    expect(answer).toEqual({
      outcome: 'pending',
      operationId: null,
      idempotencyKey: headersOf(1)['idempotency-key'],
      resumeFile: join(tmpRoot, resumeFiles()[0]),
    });
  });

  const saved = (extra: Record<string, unknown> = {}) => ({
    version: 1,
    endpoint: ENDPOINT,
    idempotencyKey: 'k'.repeat(22),
    moves: oneMove,
    previewToken: TOKEN,
    ...extra,
  });

  it('--resume sends the saved body and key without asking or previewing, and removes the file', async () => {
    const path = writeInput('resume.json', JSON.stringify(saved()));
    serve(reply(200, resultBody()));
    await run('batch-move', '--resume', path);
    expect(requests()).toEqual(['POST /api/pages/batch-moves']);
    expect(bodyOf(0)).toEqual({ moves: oneMove, previewToken: TOKEN });
    expect(headersOf(0)['idempotency-key']).toBe('k'.repeat(22));
    expect(questions).toEqual([]);
    expect(existsSync(path)).toBe(false);
    expect(stderrText()).toContain('--reverse run');
  });

  it('--resume keeps the file when the server refuses it', async () => {
    const path = writeInput('resume.json', JSON.stringify(saved()));
    serve(error(400, 'BATCH_MOVE_TOO_LARGE'));
    await expect(run('batch-move', '--resume', path)).rejects.toMatchObject({ exitCode: 1 });
    expect(existsSync(path)).toBe(true);
  });

  it.each([
    ['another server', saved({ endpoint: 'https://other.example.com' })],
    ['another version', saved({ version: 2 })],
    ['a missing field', saved({ previewToken: undefined })],
    ['an unknown field', saved({ token: 'x' })],
    ['no rows', saved({ moves: [] })],
    ['101 rows', saved({ moves: Array(101).fill(oneMove[0]) })],
    ['a bad row', saved({ moves: [{ to_path: '/b' }] })],
    ['a bad key', saved({ idempotencyKey: 'short' })],
    ['a bad token', saved({ previewToken: 'v1.short' })],
  ])('--resume refuses a file with %s without sending anything', async (_name, content) => {
    const path = writeInput('resume.json', JSON.stringify(content));
    await expect(run('batch-move', '--resume', path)).rejects.toMatchObject({ exitCode: 6 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
  });

  it('continues a stopped --reverse from its file without fetching the table again', async () => {
    serve(reply(200, reverseBody(1, 0)), reply(200, previewBody([1])), error(500, 'INTERNAL_ERROR'), reply(200, resultBody(OP2)));
    await expect(run('batch-move', '--reverse', OP, '--yes')).rejects.toMatchObject({ exitCode: 1 });
    await run('batch-move', '--resume', join(tmpRoot, resumeFiles()[0]));
    expect(requests().filter((request) => request.endsWith('/reverse'))).toHaveLength(1);
    expect(bodyOf(3)).toEqual(bodyOf(2));
  });
});

// --- AC-20 ------------------------------------------------------------------

describe('crowi batch-move --reverse (AC-20)', () => {
  it('explains, previews, asks and executes the reverse table', async () => {
    serve(reply(200, reverseBody(1, 0, [2])), reply(200, previewBody([2])), reply(200, resultBody(OP2)));
    answers.push('yes');
    await run('batch-move', '--reverse', OP);
    expect(requests()).toEqual([`GET /api/pages/batch-moves/${OP}/reverse`, 'POST /api/pages/batch-moves/preview', 'POST /api/pages/batch-moves']);
    expect(bodyOf(1)).toEqual({ moves: reverseBody(1, 0).moves });
    for (const part of ['comes along: /b/new -> /a/new', 'RETURNS_BELOW_ITSELF - move it back with `crowi mv`', 'notice']) {
      expect(stderrText()).toContain(part);
    }
  });

  it('does not run when the preview moves another number of pages', async () => {
    serve(reply(200, reverseBody(1, 0, [2])), reply(200, previewBody([3])));
    await expect(run('batch-move', '--reverse', OP, '--yes')).rejects.toMatchObject({ exitCode: 5 });
    expect(requests()).toHaveLength(2);
  });

  it('exits 4 when there is nothing to move back', async () => {
    serve(reply(200, reverseBody(0, 0)));
    await expect(run('batch-move', '--reverse', OP, '--yes')).rejects.toMatchObject({ exitCode: 4 });
    expect(stderrText()).toContain('left-out');
  });

  it('adds how to get past the page limit', async () => {
    serve(reply(200, reverseBody(1, 0)), error(400, 'BATCH_MOVE_TOO_LARGE', 'too many'));
    const failed = run('batch-move', '--reverse', OP, '--yes');
    await expect(failed).rejects.toMatchObject({ message: expect.stringMatching(/too many[\s\S]*--print-table[\s\S]*crowi mv --recursive/) });
  });

  it('keeps "not supported" for a 404 of the preview only', async () => {
    serve(error(404, 'PAGE_NOT_FOUND'));
    await expect(run('batch-move', '--reverse', OP)).rejects.toMatchObject({
      exitCode: 4,
      message: expect.stringContaining('you did not run it'),
    });
    serve(reply(404, '404 Not Found'));
    await expect(run('batch-move', mapping())).rejects.toMatchObject({ message: expect.stringContaining('may not support') });
  });

  it('--print-table prints a table that reads back as a mapping file', async () => {
    serve(reply(200, reverseBody(2, 3)));
    await run('batch-move', '--reverse', OP, '--print-table');
    expect(parseMapping(stdoutText(), 'json')).toEqual(reverseBody(2, 3).moves);
    expect(stderrText()).toContain('3 more rows');
    expect(requests()).toHaveLength(1);
  });

  it('--preview shows this table only', async () => {
    serve(reply(200, reverseBody(1, 5)), reply(200, previewBody([1])));
    await run('batch-move', '--reverse', OP, '--preview');
    expect(requests()).toHaveLength(2);
  });
});

// --- AC-26 ------------------------------------------------------------------

describe('crowi batch-move --reverse over more than one table (AC-26)', () => {
  const round = (rows: number, remaining: number, operationId = OP2) => [
    reply(200, reverseBody(rows, remaining)),
    reply(200, previewBody(Array(rows).fill(1))),
    reply(200, resultBody(operationId)),
  ];
  // A folder row moves as many pages as its entry reports, one here.
  const reverseArgs = ['batch-move', '--reverse', OP];

  it('runs three tables with one confirmation and a new key for each', async () => {
    serve(...round(2, 3), ...round(2, 1), ...round(1, 0));
    answers.push('y');
    await run(...reverseArgs);
    expect(questions).toEqual(['Move back 5 rows in all, 2 at a time? [y/N] ']);
    const keys = [2, 5, 8].map((call) => headersOf(call)['idempotency-key']);
    expect(new Set(keys).size).toBe(3);
    expect(stdoutText()).toContain('Returned 5 rows in total');
    expect(resumeFiles()).toEqual([]);
  });

  it('asks about a single row in the singular', async () => {
    serve(...round(1, 0));
    answers.push('n');
    await expect(run(...reverseArgs)).rejects.toMatchObject({ message: expect.stringContaining('aborted') });
    expect(questions).toEqual(['Move back 1 row? [y/N] ']);
  });

  it('ends when the server has nothing more to return', async () => {
    serve(...round(2, 1), reply(200, reverseBody(0, 0)));
    await run(...reverseArgs, '--yes');
    expect(requests()).toHaveLength(4);
  });

  it('asks again when there are more rows than announced, and stops with --yes', async () => {
    serve(...round(1, 1), reply(200, reverseBody(1, 1)), reply(200, previewBody([1])));
    await expect(run(...reverseArgs, '--yes')).rejects.toMatchObject({ exitCode: 5 });
    expect(requests()).toHaveLength(5);
    expect(stderrText()).toContain('1 row was moved back');

    fetchMock.mockClear();
    serve(...round(1, 1), reply(200, reverseBody(1, 1)), reply(200, previewBody([1])));
    answers.push('y', 'n');
    await expect(run(...reverseArgs)).rejects.toMatchObject({ message: expect.stringContaining('aborted') });
    expect(questions).toHaveLength(2);
    expect(requests()).toHaveLength(5);
  });

  it('says how to continue when a later table has a conflict', async () => {
    serve(...round(1, 1), reply(200, reverseBody(1, 0)), reply(200, previewBody([1], [conflict])));
    await expect(run(...reverseArgs, '--yes')).rejects.toMatchObject({ exitCode: 5 });
    expect(stderrText()).toContain(`1 row was moved back. Run \`crowi batch-move --reverse ${OP}\` again to continue.`);
  });
});

// --- AC-21..AC-23 -----------------------------------------------------------

const doc = (lang: 'en' | 'ja', page: string): string => readFileSync(join(__dirname, '../../../../apps/crowi-site/content/docs', lang, `${page}.mdx`), 'utf8');

/** The section under `heading`, up to the next heading of the same or a higher level. */
const section = (lang: 'en' | 'ja', page: string, heading: string): string => {
  const [, body] = doc(lang, page).split(`\n${heading}\n`);
  expect({ lang, page, heading, found: body !== undefined }).toMatchObject({ found: true });
  const level = heading.indexOf(' ');
  return body.split(new RegExp(`\\n#{1,${level}} `))[0];
};

describe('the published guides (AC-21..AC-23)', () => {
  it.each([
    [
      'en',
      '## Moving many pages at once',
      ['reorg.csv', 'cannot be opened', 'start with the newest', 'up to 100 rows', 'more than 500 pages', 'current names'],
    ],
    ['ja', '## 多くのページをまとめて移動する', ['reorg.csv', '開けず', '新しいバッチから順に', '100 行まで', '500 を超える', '今の名前']],
  ] as const)('%s guide/pages walks through reorganizing one area and moving it back', (lang, heading, words) => {
    const text = section(lang, 'guide/pages', heading);
    for (const word of [...words, '--reverse', 'crowi mv --recursive', '/a/y']) expect(text).toContain(word);
  });

  it.each(['en', 'ja'] as const)('%s names the three MCP tools and the batch-move flags', (lang) => {
    for (const page of ['guide/mcp', 'reference/api']) {
      for (const tool of ['crowi_batch_move', 'crowi_batch_move_status', 'crowi_batch_move_reverse']) expect(doc(lang, page)).toContain(`\`${tool}\``);
    }
    const guide = doc(lang, 'guide/cli');
    for (const word of ['crowi batch-move reorg.csv', '"moves"', '--preview', '--reverse', '--print-table', '--resume', '--yes']) expect(guide).toContain(word);
    const reference = doc(lang, 'reference/cli');
    for (const word of ['| `batch-move [file]` |', 'include_descendants', '--preview', '--reverse', '--print-table', '--resume', '--yes']) {
      expect(reference).toContain(word);
    }
  });

  it.each([
    ['en', '### A batch move that stopped', 'Do not use `repoint-page`'],
    ['ja', '### まとめての移動が止まったとき', '`repoint-page` を使わないでください'],
  ] as const)('%s operations/admin tells how to settle a stopped batch', (lang, heading, warning) => {
    const text = section(lang, 'operations/admin', heading);
    for (const word of [
      'recovery/sweep',
      'crowi-admin access-repair',
      'resume-operation',
      'close-unproven-operation',
      'adopt-marker',
      'crowi batch-move --reverse',
    ]) {
      expect(text).toContain(word);
    }
    expect(text).toContain(warning);
  });
});
