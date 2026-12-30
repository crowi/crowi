// No test here waits on the real clock or leaves the machine: time is a hand-driven
// clock, and the servers of the integration tests listen on loopback.
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

import { ImportSourceFailureError } from './importer';
import {
  createSourceHttp,
  NumberLiteral,
  type SourceFile,
  type SourceFileRequest,
  type SourceHttp,
  SourceHttpError,
  type SourceHttpOptions,
  type SourceRuntime,
} from './source-http';
import { type ImportObserve, type ImportRequestEvent, REQUEST_EVENT_SINK } from './trial-report';

const ORIGIN = 'https://api.example.test';
const KEY = 'MARKER-KEY-7f3a';
const FILE_URL = 'https://files.example.test/blob?X-Amz-Signature=MARKER-SIGNED-91';
const BODY_MARKER = 'MARKER-BODY-22';

// --- clock and fetch ---------------------------------------------------------

function manualClock() {
  let time = 1_000_000;
  const pending: { due: number; wake(): void }[] = [];
  const slept: number[] = [];
  return {
    now: () => time,
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      slept.push(ms);
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('aborted'));
        const entry = { due: time + ms, wake: resolve };
        pending.push(entry);
        signal.addEventListener(
          'abort',
          () => {
            const at = pending.indexOf(entry);
            if (at >= 0) pending.splice(at, 1);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
    },
    pending: () => pending.length,
    slept,
    advance(ms: number): void {
      time += ms;
      for (const entry of pending.filter((e) => e.due <= time)) {
        pending.splice(pending.indexOf(entry), 1);
        entry.wake();
      }
    },
    next(): number | null {
      return pending.length === 0 ? null : Math.min(...pending.map((e) => e.due)) - time;
    },
  };
}
type Clock = ReturnType<typeof manualClock>;

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Settles `work`, jumping the clock to the next pending sleep whenever nothing else can move. */
async function drive<T>(clock: Clock, work: Promise<T>): Promise<T> {
  let settled = false;
  work.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (let turn = 0; turn < 200 && !settled; turn++) {
    await flush();
    const next = settled ? null : clock.next();
    if (next !== null) clock.advance(next);
  }
  if (!settled) throw new Error('the work never settled');
  return work;
}

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => {
      throw new Error('expected a failure');
    },
    (error) => error,
  );

interface BodyState {
  drained: boolean;
  cancelled: boolean;
  errored: boolean;
}

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  chunks?: (string | Uint8Array)[];
  /** After the chunks: end normally, fail like a broken connection, or never send more. */
  end?: 'close' | 'break' | 'stall';
  cancelRejects?: boolean;
}

type Responder = Reply | 'network' | 'hang' | ((init: RequestInit) => Reply);

function fakeFetch(clock: Clock, responders: Responder[]) {
  const calls: { url: string; init: RequestInit; at: number }[] = [];
  const bodies: BodyState[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, at: clock.now() });
    let responder = responders[Math.min(calls.length, responders.length) - 1];
    const signal = init.signal as AbortSignal;
    if (responder === 'network') throw new TypeError(`fetch failed ${KEY} ${url}`);
    if (responder === 'hang') {
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    if (typeof responder === 'function') responder = responder(init);
    const { status = 200, headers = {}, chunks = [], end = 'close', cancelRejects } = responder;
    const state: BodyState = { drained: false, cancelled: false, errored: false };
    bodies.push(state);
    const queue = [...chunks];
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          signal.addEventListener(
            'abort',
            () => {
              if (state.drained || state.cancelled || state.errored) return;
              state.errored = true;
              controller.error(signal.reason);
            },
            { once: true },
          );
        },
        pull(controller) {
          const chunk = queue.shift();
          if (chunk !== undefined) return controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          if (end === 'stall') return new Promise<void>(() => {});
          if (end === 'break') {
            state.errored = true;
            return controller.error(new TypeError(`terminated ${BODY_MARKER}`));
          }
          state.drained = true;
          controller.close();
        },
        cancel() {
          state.cancelled = true;
          if (cancelRejects) return Promise.reject(new Error(`cancel ${KEY}`));
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, { status, headers });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, bodies };
}

const json = (value: string, extra: Partial<Reply> = {}): Reply => ({
  headers: { 'content-type': 'application/json' },
  chunks: [value],
  ...extra,
});

const file = (chunks: string[], extra: Partial<Reply> = {}): Reply => ({
  headers: { 'content-length': String(chunks.join('').length) },
  chunks,
  ...extra,
});

function setup(responders: Responder[], overrides: Partial<SourceHttpOptions> = {}) {
  const clock = manualClock();
  const fake = fakeFetch(clock, responders);
  const abort = new AbortController();
  const http = createSourceHttp({
    origin: ORIGIN,
    routes: [
      { method: 'GET', path: /\/v1\/items(\/[^/]+)?/ },
      { method: 'POST', path: /^\/v1\/search$/ },
    ],
    headers: { Authorization: `Bearer ${KEY}` },
    minIntervalMs: 100,
    maxJsonBytes: 1000,
    maxJsonNodes: 100,
    signal: abort.signal,
    runtime: { fetch: fake.fetch, now: clock.now, sleep: clock.sleep },
    ...overrides,
  });
  return { http, clock, abort, ...fake };
}

const get = (http: SourceHttp) => http.json({ path: '/v1/items' });

const open = (http: SourceHttp, request: Partial<SourceFileRequest> = {}) =>
  http.openFile({ url: new URL(FILE_URL), allowedHosts: ['files.example.test'], maxBytes: 100, ...request });

async function collect(source: SourceFile): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source.bytes()) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

const download = async (http: SourceHttp, request: Partial<SourceFileRequest> = {}) => collect(await open(http, request));

const expectFailure = (error: unknown, code: string, status: number | null) => {
  expect(error).toBeInstanceOf(SourceHttpError);
  expect(error).toBeInstanceOf(ImportSourceFailureError);
  expect(error).toMatchObject({ code: `import.source.${code}`, status });
};

/** Every body was read to its end, cancelled or broken, and no sleep is left. */
function expectNothingLeft(context: { bodies: BodyState[]; clock: Clock }): void {
  for (const body of context.bodies) expect(body.drained || body.cancelled || body.errored).toBe(true);
  expect(context.clock.pending()).toBe(0);
}

// --- requests ----------------------------------------------------------------

describe('API requests', () => {
  test('sends an allowed request with the given headers, query and JSON body', async () => {
    const t = setup([json('{}')]);
    await drive(t.clock, t.http.json({ path: '/v1/items/a%20b', query: new URLSearchParams({ q: 'x y', p: '//other' }) }));
    await drive(t.clock, t.http.json({ method: 'POST', path: '/v1/search', body: { q: 1 } }));

    expect(t.calls[0].url).toBe(`${ORIGIN}/v1/items/a%20b?q=x+y&p=%2F%2Fother`);
    expect(t.calls[0].init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: `Bearer ${KEY}` } });
    expect(t.calls[0].init.body).toBeUndefined();
    expect(t.calls[1].init).toMatchObject({ method: 'POST', body: '{"q":1}', headers: { 'Content-Type': 'application/json' } });
  });

  test.each([
    ['POST', '/v1/items'],
    ['GET', '/v1/search'],
    ['GET', '/v2/items'],
    ['GET', '/v1/items/a/b'],
    ['GET', '/x/v1/items'],
    ['GET', '/v1/itemsx'],
    ['GET', 'v1/items'],
    ['GET', '/v1/items/..'],
    ['GET', '/v1/items/%2e%2e'],
    ['GET', '/v1/./items'],
    ['GET', '/v1/items?x=1'],
    ['GET', '/v1/items#x'],
    ['GET', '//other.example.test/v1/items'],
    ['GET', '//api.example.test/v1/items'],
    ['GET', '//u:p@api.example.test/v1/items'],
    ['GET', '/\\other.example.test/v1/items'],
    ['GET', '\\\\other.example.test/v1/items'],
    ['GET', '/v1\\items'],
    ['GET', '/v1/it\tems'],
    ['GET', 'https://other.example.test/v1/items'],
    ['GET', `${ORIGIN}/v1/items`],
  ] as const)('does not send %s %j', async (method, path) => {
    const t = setup([json('{}')]);
    expectFailure(await failureOf(t.http.json({ method, path })), 'invalid_response', null);
    expect(t.calls).toHaveLength(0);
  });

  test.each([
    'http://api.example.test',
    'https://api.example.test/',
    'https://api.example.test/base',
    'https://api.example.test?x=1',
    'https://u@api.example.test',
    'https://API.example.test',
    'api.example.test',
  ])('does not send to the origin %j', async (origin) => {
    const t = setup([json('{}')], { origin });
    expectFailure(await failureOf(get(t.http)), 'invalid_response', null);
    expect(t.calls).toHaveLength(0);
  });
});

// --- responses ---------------------------------------------------------------

describe('API responses', () => {
  test.each(['application/json', 'Application/JSON; charset=utf-8'])('reads a %j response', async (type) => {
    const t = setup([{ headers: { 'content-type': type }, chunks: ['{"a":', '1.5}'] }]);
    await expect(drive(t.clock, get(t.http))).resolves.toEqual({ a: 1.5 });
    expectNothingLeft(t);
  });

  test.each([
    ['another media type', { headers: { 'content-type': 'text/html' }, chunks: ['{}'] }],
    ['no media type', { chunks: [new Uint8Array([123, 125])] }],
    ['invalid UTF-8', json('', { chunks: [new Uint8Array([34, 0xff, 34])] })],
    ['invalid grammar', json('{"a":}')],
    ['a duplicate key', json('{"a":1,"\\u0061":2}')],
  ] as const)('refuses %s', async (_name, reply) => {
    const t = setup([reply as Reply]);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'invalid_response', 200);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  const nested = (depth: number) => `${'['.repeat(depth - 1)}1${']'.repeat(depth - 1)}`;
  test.each([
    ['bytes', '"123456"', '"1234567"', { maxJsonBytes: 8 }],
    ['nodes', '[1,2]', '[1,2,3]', { maxJsonNodes: 3 }],
    ['depth', nested(64), nested(65), {}],
  ])('takes %s up to the limit and no more', async (_name, atLimit, over, limits) => {
    const accepted = setup([json(atLimit)], limits);
    await expect(drive(accepted.clock, get(accepted.http))).resolves.toEqual(JSON.parse(atLimit));
    const refused = setup([json(over, { end: 'close' })], limits);
    expectFailure(await failureOf(drive(refused.clock, get(refused.http))), 'result_limit', 200);
    expectNothingLeft(refused);
  });

  test('stops reading once the byte limit is passed', async () => {
    const t = setup([json('', { chunks: ['[1,2,3,4,', '5,6,7,8,9]'], end: 'stall' })], { maxJsonBytes: 10 });
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'result_limit', 200);
    expectNothingLeft(t);
  });

  test('keeps every spelling of a number when asked', async () => {
    const text = '{"a":1.50,"b":1e3,"c":12345678901234567890,"d":[-0],"e":"2"}';
    const t = setup([json(text)]);
    const literal = (spelled: string) => new NumberLiteral(spelled);
    const value = await drive(t.clock, t.http.json({ path: '/v1/items', numbers: 'text' }));
    expect(value).toEqual({ a: literal('1.50'), b: literal('1e3'), c: literal('12345678901234567890'), d: [literal('-0')], e: '2' });
    expect((value as { a: unknown }).a).toBeInstanceOf(NumberLiteral);
    await expect(drive(t.clock, get(t.http))).resolves.toMatchObject({ a: 1.5, b: 1000 });
  });

  test.each([
    ['https://files.example.test/x?sig=1', 'https://files.example.test/x?sig=1'],
    ['/v1/other?a=1', `${ORIGIN}/v1/other?a=1`],
    ['next', `${ORIGIN}/v1/next`],
  ])('returns where a 302 to %j points without following it', async (location, expected) => {
    const t = setup([{ status: 302, headers: { location }, chunks: ['moved'] }]);
    await expect(drive(t.clock, t.http.redirectLocation({ path: '/v1/items' }))).resolves.toEqual(new URL(expected));
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test.each([
    ['no Location', { status: 302 }, 302],
    ['an unreadable Location', { status: 302, headers: { location: 'https://[' } }, 302],
    ['a 200', json('{}'), 200],
    ['a 301', { status: 301, headers: { location: '/x' } }, 301],
  ])('refuses %s as a redirect', async (_name, reply, status) => {
    const t = setup([reply]);
    expectFailure(await failureOf(drive(t.clock, t.http.redirectLocation({ path: '/v1/items' }))), 'read_failed', status);
    expectNothingLeft(t);
  });
});

// --- spacing, timeouts and retries -------------------------------------------

describe('spacing, timeouts and retries', () => {
  test('spaces the starts of API requests and file fetches', async () => {
    const t = setup([json('{}'), file(['ab']), json('{}')], { minIntervalMs: 1000 });
    await drive(t.clock, get(t.http));
    t.clock.advance(400);
    await drive(t.clock, download(t.http));
    t.clock.advance(2000);
    await drive(t.clock, get(t.http));

    expect(t.calls[1].at - t.calls[0].at).toBe(1000);
    expect(t.calls[2].at - t.calls[1].at).toBe(2000);
  });

  const gaps = (calls: { at: number }[]) => calls.slice(1).map((call, i) => call.at - calls[i].at);

  test('backs off 1, 2, 4, 8 and 16 seconds, then gives up', async () => {
    const t = setup([{ status: 529, chunks: ['busy'] }]);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'read_failed', 529);
    expect(gaps(t.calls)).toEqual([1000, 2000, 4000, 8000, 16000]);
    expectNothingLeft(t);
  });

  test.each([429, 500, 503, 599, 'network'] as const)('tries again after %s', async (kind) => {
    const t = setup([kind === 'network' ? kind : { status: kind }, json('[1]')]);
    await expect(drive(t.clock, get(t.http))).resolves.toEqual([1]);
    expect(t.calls).toHaveLength(2);
    expectNothingLeft(t);
  });

  test('tries again when the body breaks off', async () => {
    const t = setup([json('[1', { end: 'break' }), json('[1]')]);
    await expect(drive(t.clock, get(t.http))).resolves.toEqual([1]);
    expectNothingLeft(t);
  });

  const httpDate = (at: number) => new Date(at).toUTCString();
  test.each([
    ['seconds', () => '7', 7000],
    ['zero seconds', () => '0', 100],
    ['an HTTP date', () => httpDate(1_000_000 + 9000), 9000],
    ['a past date', () => httpDate(0), 100],
    ['the longest wait', () => '300', 300_000],
    ['a negative number', () => '-5', 1000],
    ['a fraction', () => '1.5', 1000],
    ['a word', () => 'soon', 1000],
  ])('waits as Retry-After says with %s', async (_name, value, wait) => {
    const t = setup([{ status: 429, headers: { 'retry-after': value() } }, json('{}')]);
    await drive(t.clock, get(t.http));
    expect(gaps(t.calls)).toEqual([wait]);
  });

  test.each(['301', new Date(1_000_000 + 301_000).toUTCString()])('fails without waiting when Retry-After is %j', async (value) => {
    const t = setup([{ status: 503, headers: { 'retry-after': value } }]);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'read_failed', 503);
    expect(t.calls).toHaveLength(1);
    expect(t.clock.slept).toEqual([30_000]);
    expectNothingLeft(t);
  });

  test.each([
    ['waiting for the response', 'hang' as const, null],
    ['reading the body', json('[1', { end: 'stall' }), 200],
  ])('times an API attempt out after 30 seconds while %s', async (_name, responder, status) => {
    const t = setup([responder]);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'read_failed', status);
    expect(t.calls).toHaveLength(6);
    expect(gaps(t.calls)[0]).toBe(31_000);
    expectNothingLeft(t);
  });

  test('times a file attempt out after 300 seconds and tries again before the body is handed out', async () => {
    const t = setup(['hang', file(['ab'])]);
    await expect(drive(t.clock, download(t.http))).resolves.toBe('ab');
    expect(gaps(t.calls)).toEqual([301_000]);
    expectNothingLeft(t);
  });

  test('does not try again when the file times out inside bytes()', async () => {
    const t = setup([file(['ab'], { headers: { 'content-length': '4' }, end: 'stall' })]);
    expectFailure(await failureOf(drive(t.clock, download(t.http))), 'read_failed', 200);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test('releases a file nobody reads when its time is up', async () => {
    const t = setup([file(['ab'])]);
    const source = await drive(t.clock, open(t.http));
    t.clock.advance(300_000);
    await flush();
    expectNothingLeft(t);
    expectFailure(await failureOf(collect(source)), 'read_failed', 200);
  });
});

// --- failures and abort ------------------------------------------------------

describe('failures and abort', () => {
  test.each([
    [401, 'access_denied'],
    [403, 'access_denied'],
    [404, 'read_failed'],
    [301, 'read_failed'],
    [302, 'read_failed'],
    [201, 'read_failed'],
  ] as const)('fails at once on an API status %i', async (status, code) => {
    const t = setup([{ status }]);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), code, status);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test('has no status when there never was a response', async () => {
    const t = setup(['network']);
    expectFailure(await failureOf(drive(t.clock, get(t.http))), 'read_failed', null);
    expect(t.calls).toHaveLength(6);
    expectNothingLeft(t);
  });

  const reason = new Error('stop');

  test('does not call fetch when already aborted', async () => {
    const t = setup([json('{}')]);
    t.abort.abort(reason);
    await expect(get(t.http)).rejects.toBe(reason);
    await expect(t.http.redirectLocation({ path: '/v1/items' })).rejects.toBe(reason);
    await expect(open(t.http)).rejects.toBe(reason);
    expect(t.calls).toHaveLength(0);
  });

  test.each([
    ['the spacing wait', [json('{}')], true],
    ['the retry wait', [{ status: 500 }], false],
    ['the request', ['hang' as const], false],
    ['the body', [json('[1', { end: 'stall' })], false],
  ])('stops with the reason when aborted during %s', async (_name, responders, warmUp) => {
    const t = setup(responders, { minIntervalMs: 1000 });
    if (warmUp) await drive(t.clock, get(t.http));
    const work = failureOf(get(t.http));
    await flush();
    await flush();
    const calls = t.calls.length;
    t.abort.abort(reason);
    await expect(work).resolves.toBe(reason);
    expect(t.calls).toHaveLength(calls);
    await flush();
    expectNothingLeft(t);
  });

  test.each(['before the first read', 'between reads', 'during a read'])('stops a file with the reason when aborted %s', async (moment) => {
    const t = setup([file(['ab'], { headers: { 'content-length': '4' }, end: 'stall' })]);
    const source = await drive(t.clock, open(t.http));
    const iterator = source.bytes()[Symbol.asyncIterator]();
    if (moment !== 'before the first read') await iterator.next();
    const pending = moment === 'during a read' ? failureOf(iterator.next()) : null;
    await flush();
    t.abort.abort(reason);
    await expect(pending ?? failureOf(iterator.next())).resolves.toBe(reason);
    expectNothingLeft(t);
  });
});

// --- files -------------------------------------------------------------------

describe('file destinations', () => {
  test.each([
    'https://other.example.test/a',
    'https://sub.files.example.test/a',
    'https://files.example.test./a',
    'https://files.example.test.evil.test/a',
    'https://files.example.test:8443/a',
    'https://u@files.example.test/a',
    'https://u:p@files.example.test/a',
    'https://files.example.test@evil.test/a',
    'http://files.example.test/a',
    'file:///etc/hosts',
  ])('does not fetch %j', async (url) => {
    const t = setup([file(['a'])]);
    expectFailure(await failureOf(open(t.http, { url: new URL(url) })), 'read_failed', null);
    expect(t.calls).toHaveLength(0);
  });

  test.each([FILE_URL, `${ORIGIN}/v1/items`])('sends only Accept-Encoding to %j', async (url) => {
    const t = setup([file(['a'])]);
    await drive(t.clock, download(t.http, { url: new URL(url), allowedHosts: ['files.example.test', 'api.example.test'] }));
    expect(t.calls[0].init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(t.calls[0].init.headers).toEqual({ 'Accept-Encoding': 'identity' });
  });

  test.each([206, 301, 302, 401, 403, 404])('fails at once on a status %i', async (status) => {
    const t = setup([{ status, headers: { location: 'https://files.example.test/b' }, chunks: ['x'] }]);
    expectFailure(await failureOf(drive(t.clock, open(t.http))), 'read_failed', status);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test('tries again before the body, then gives up', async () => {
    const t = setup([{ status: 503 }]);
    expectFailure(await failureOf(drive(t.clock, open(t.http))), 'read_failed', 503);
    expect(t.calls).toHaveLength(6);
    expectNothingLeft(t);
  });
});

describe('file length and coding', () => {
  const chunked = (chunks: string[], extra: Partial<Reply> = {}): Reply => ({ headers: { 'transfer-encoding': 'chunked' }, chunks, ...extra });
  const coded = (coding: string, chunks: string[]): Reply => ({ headers: { 'content-encoding': coding, 'content-length': '999' }, chunks });

  test.each([
    ['a length', file(['ab', 'cd']), {}, 4, 'abcd'],
    ['identity', { headers: { 'content-encoding': 'Identity', 'content-length': '2' }, chunks: ['ab'] }, {}, 2, 'ab'],
    ['chunked', chunked(['ab']), {}, null, 'ab'],
    ['only an expected size', { chunks: ['ab'] }, { expectedBytes: 2 }, null, 'ab'],
    ['zero bytes', file([]), { expectedBytes: 0 }, 0, ''],
    ['gzip', coded('gzip', ['ab']), { expectedBytes: 2 }, null, 'ab'],
    ['x-gzip', coded(' X-GZIP ', ['ab']), { expectedBytes: 2 }, null, 'ab'],
    ['deflate', coded('deflate', ['ab']), { expectedBytes: 2 }, null, 'ab'],
    ['br', coded('br', ['ab']), { expectedBytes: 2 }, null, 'ab'],
    ['exactly the largest size', file(['abcd']), { maxBytes: 4 }, 4, 'abcd'],
  ] as const)('reads a body with %s', async (_name, reply, request, contentLength, expected) => {
    const t = setup([reply as unknown as Reply]);
    const source = await drive(t.clock, open(t.http, request));
    expect(source.contentLength).toBe(contentLength);
    await expect(drive(t.clock, collect(source))).resolves.toBe(expected);
    await source.cancel();
    expectNothingLeft(t);
  });

  test.each([
    ['gzip without an expected size', coded('gzip', ['ab']), {}],
    ['an unknown coding', coded('zstd', ['ab']), { expectedBytes: 2 }],
    ['several codings', coded('gzip, br', ['ab']), { expectedBytes: 2 }],
    ['an empty coding', coded('', ['ab']), { expectedBytes: 2 }],
    ['no length and no chunking', { chunks: ['ab'] }, {}],
    ['an unreadable length', { headers: { 'content-length': '2, 2' }, chunks: ['ab'] }, {}],
    ['an unsafe length', { headers: { 'content-length': '99999999999999999999' }, chunks: ['ab'] }, {}],
    ['a length other than expected', file(['ab']), { expectedBytes: 3 }],
  ] as const)('refuses a response with %s', async (_name, reply, request) => {
    const t = setup([reply as unknown as Reply]);
    expectFailure(await failureOf(drive(t.clock, open(t.http, request))), 'read_failed', 200);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test.each([
    ['shorter than its length', file(['ab'], { headers: { 'content-length': '3' } }), {}, 'ab', 'read_failed'],
    ['longer than its length', file(['ab', 'c'], { headers: { 'content-length': '2' } }), {}, 'abc', 'read_failed'],
    ['shorter than expected', chunked(['ab']), { expectedBytes: 3 }, 'ab', 'read_failed'],
    ['longer than expected', chunked(['ab', 'cd']), { expectedBytes: 3 }, 'ab', 'read_failed'],
    ['over the limit', chunked(['ab', 'cd']), { maxBytes: 3 }, 'ab', 'result_limit'],
    ['declared over the limit', file(['abcd']), { maxBytes: 3 }, '', 'result_limit'],
    ['broken off', chunked(['ab'], { end: 'break' }), {}, 'ab', 'read_failed'],
  ] as const)('fails bytes() for a body %s', async (_name, reply, request, handedOut, code) => {
    const t = setup([reply as unknown as Reply]);
    const source = await drive(t.clock, open(t.http, request));
    const seen: Uint8Array[] = [];
    const error = await failureOf(
      (async () => {
        for await (const chunk of source.bytes()) seen.push(chunk);
      })(),
    );
    expectFailure(error, code, 200);
    // A body longer than its own header hands the chunks on: the header is checked at the end.
    expect(Buffer.concat(seen).toString()).toBe(handedOut);
    expect(t.calls).toHaveLength(1);
    expectNothingLeft(t);
  });

  test('reads once, and not after cancel', async () => {
    const t = setup([file(['ab'])]);
    const first = await drive(t.clock, open(t.http));
    await expect(collect(first)).resolves.toBe('ab');
    expectFailure(await failureOf(collect(first)), 'read_failed', 200);

    const second = await drive(t.clock, open(t.http));
    await second.cancel();
    await second.cancel();
    expectFailure(await failureOf(collect(second)), 'read_failed', 200);
    expectNothingLeft(t);
  });

  test.each(['between reads', 'during a read'])('fails rather than ends when cancelled %s', async (moment) => {
    const t = setup([file(['ab'], { headers: { 'content-length': '2' }, end: 'stall' })]);
    const source = await drive(t.clock, open(t.http));
    const iterator = source.bytes()[Symbol.asyncIterator]();
    await iterator.next();
    const pending = moment === 'during a read' ? failureOf(iterator.next()) : null;
    await flush();
    await source.cancel();
    expectFailure(await (pending ?? failureOf(iterator.next())), 'read_failed', 200);
    expectNothingLeft(t);
  });

  test('releases the body when the caller stops reading', async () => {
    const t = setup([file(['ab', 'cd'])]);
    const source = await drive(t.clock, open(t.http));
    for await (const _chunk of source.bytes()) break;
    expectNothingLeft(t);
  });

  test('keeps the original failure when cancelling the body rejects', async () => {
    const t = setup([file(['ab', 'cd'], { cancelRejects: true })]);
    expectFailure(await failureOf(drive(t.clock, download(t.http, { maxBytes: 3 }))), 'result_limit', 200);
    const source = await drive(t.clock, open(t.http));
    await expect(source.cancel()).resolves.toBeUndefined();
    const api = setup([json('{}', { status: 404, cancelRejects: true })]);
    expectFailure(await failureOf(drive(api.clock, get(api.http))), 'read_failed', 404);
    await flush();
    expectNothingLeft(t);
    expectNothingLeft(api);
  });
});

// --- secrets -----------------------------------------------------------------

describe('secrets', () => {
  const written: string[] = [];
  beforeEach(() => {
    written.length = 0;
    const record = (...args: unknown[]) => {
      written.push(inspect(args));
      return true;
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) jest.spyOn(console, method).mockImplementation(record);
    jest.spyOn(process.stdout, 'write').mockImplementation(record);
    jest.spyOn(process.stderr, 'write').mockImplementation(record);
  });
  afterEach(() => jest.restoreAllMocks());

  const shown = (value: unknown) => `${inspect(value, { showHidden: true, depth: 10, getters: true })}\n${JSON.stringify(value)}`;

  const marked = (reply: Reply): Reply => ({
    ...reply,
    headers: { 'x-echo': KEY, location: FILE_URL, ...reply.headers },
    chunks: reply.chunks ?? [BODY_MARKER],
  });

  const redirect = (http: SourceHttp) => http.redirectLocation({ path: '/v1/items' });

  const scenarios: [string, Responder, (http: SourceHttp) => Promise<unknown>, Partial<SourceHttpOptions>?][] = [
    ['a refused path', marked({}), (http) => http.json({ path: `/nope/${BODY_MARKER}` })],
    ['401', marked({ status: 401 }), get],
    ['404', marked({ status: 404 }), get],
    ['retries used up', marked({ status: 500 }), get],
    ['a long Retry-After', marked({ status: 429, headers: { 'retry-after': '999' } }), get],
    ['a network failure', 'network', get],
    ['a timeout', 'hang', get],
    ['a broken body', marked({ headers: { 'content-type': 'application/json' }, end: 'break' }), get],
    ['a wrong content type', marked({ headers: { 'content-type': `text/${KEY}` } }), get],
    ['bad JSON', marked(json(`{"${BODY_MARKER}":`)), get],
    ['too many bytes', marked(json(`"${BODY_MARKER.repeat(100)}"`)), get],
    ['too many nodes', marked(json(`[${'0,'.repeat(100)}"${BODY_MARKER}"]`)), get],
    ['a bad redirect', marked({ status: 302, headers: { location: `https://[${KEY}` } }), redirect],
    ['a refused file host', marked({}), (http) => open(http, { allowedHosts: [] })],
    ['a file status', marked({ status: 403 }), open],
    ['a file network failure', 'network', open],
    ['a file timeout', 'hang', open],
    ['a bad file header', marked({ headers: { 'content-encoding': KEY } }), open],
    ['a short file', marked({ headers: { 'content-length': '999' } }), download],
    ['a large file', marked({ headers: { 'transfer-encoding': 'chunked' } }), (http) => download(http, { maxBytes: 1 })],
    ['a broken file', marked({ headers: { 'transfer-encoding': 'chunked' }, end: 'break' }), download],
    ['a stalled file', marked({ headers: { 'transfer-encoding': 'chunked' }, end: 'stall' }), download],
    ['a method the routes lack', marked({}), (http) => http.json({ method: 'POST', path: '/v1/items' })],
    ['a redirect that is not one', marked({ status: 200 }), redirect],
    ['a redirect without a target', marked({ status: 302, headers: { location: '' } }), redirect],
    ['file retries used up', marked({ status: 503 }), open],
    ['a long Retry-After on a file', marked({ status: 429, headers: { 'retry-after': '999' } }), open],
    ['a redirected file', marked({ status: 302 }), open],
    ['a file of another size than expected', marked({ headers: { 'content-length': '999' } }), (http) => open(http, { expectedBytes: 1 })],
    ['a file without a length', marked({}), open],
    ['a file longer than expected', marked({ headers: { 'transfer-encoding': 'chunked' } }), (http) => download(http, { expectedBytes: 1 })],
    ['a file declared too large', marked({ headers: { 'content-length': '999' } }), download],
    [
      'a file read twice',
      marked({ headers: { 'transfer-encoding': 'chunked' } }),
      async (http) => {
        const source = await open(http);
        await collect(source);
        return collect(source);
      },
    ],
    ['a refused origin', marked({}), get, { origin: `${ORIGIN}/${BODY_MARKER}` }],
    ['invalid UTF-8', marked(json('', { chunks: [Buffer.concat([Buffer.from(`"${BODY_MARKER}`), Buffer.from([0xff, 0x22])])] })), get],
    ['a duplicate key', marked(json(`{"${BODY_MARKER}":1,"${BODY_MARKER}":2}`)), get],
    ['too deep a document', marked(json(`${'['.repeat(64)}"${BODY_MARKER}"${']'.repeat(64)}`)), get],
    ['a timeout while reading the body', marked({ headers: { 'content-type': 'application/json' }, end: 'stall' }), get],
    [
      'a file cancelled during a read',
      marked({ headers: { 'transfer-encoding': 'chunked' }, end: 'stall' }),
      async (http) => {
        const source = await open(http);
        const iterator = source.bytes()[Symbol.asyncIterator]();
        await iterator.next();
        // Not awaited before cancel(): the clock must not get a turn to time the file out first.
        const pending = failureOf(iterator.next());
        await source.cancel();
        throw await pending;
      },
    ],
    [
      'a cancelled file',
      marked({ headers: { 'transfer-encoding': 'chunked' } }),
      async (http) => {
        const source = await open(http);
        await source.cancel();
        return collect(source);
      },
    ],
  ];

  // The overrides are a rest parameter: jest would pass `done` for a named one that a row leaves out.
  test.each(scenarios)('says nothing about them after %s', async (_name, responder, act, ...[overrides]) => {
    const t = setup([responder], overrides);
    const error = (await failureOf(drive(t.clock, act(t.http)))) as SourceHttpError;
    expect(error).toBeInstanceOf(SourceHttpError);
    expect(error.message).toBe('The source reported a failure.');
    expect('cause' in error).toBe(false);
    expect(`${shown(error)}\n${error.stack}\n${shown(t.http)}`).not.toContain('MARKER');
    expect(written.join('')).not.toContain('MARKER');
    expectNothingLeft(t);
  });

  test('does not show them on a client or an open file', async () => {
    const t = setup([marked(file(['ab']))]);
    const source = await drive(t.clock, open(t.http));
    expect(`${shown(t.http)}${shown(source)}`).not.toContain('MARKER');
    await source.cancel();
  });

  test('drops the message of fetch about an invalid header, which quotes the key', async () => {
    const headers = { Authorization: `Bearer ${KEY}\nx` };
    // Refused while the request is built, so nothing is connected.
    const realFetch = () => globalThis.fetch('http://127.0.0.1:1/', { headers });
    await expect(realFetch()).rejects.toThrow(KEY);
    const t = setup([], { headers });
    const http = createSourceHttp({
      origin: ORIGIN,
      routes: [{ method: 'GET', path: /\/v1\/items/ }],
      headers,
      minIntervalMs: 0,
      maxJsonBytes: 10,
      maxJsonNodes: 10,
      signal: t.abort.signal,
      runtime: { fetch: (_url, init) => globalThis.fetch('http://127.0.0.1:1/', init), now: t.clock.now, sleep: t.clock.sleep },
    });
    const error = (await failureOf(drive(t.clock, get(http)))) as SourceHttpError;
    expectFailure(error, 'read_failed', null);
    expect(`${shown(error)}\n${error.stack}`).not.toContain('MARKER');
    expect(written.join('')).not.toContain('MARKER');
  });
});

// --- a real fetch against loopback servers -----------------------------------

describe('with a real fetch', () => {
  interface Listener {
    server: Server;
    base: string;
    seen: { path: string; headers: IncomingHttpHeaders }[];
  }
  let handle: (path: string, response: ServerResponse) => void;
  let pinned: Listener;
  let other: Listener;

  async function listen(respond: (path: string, response: ServerResponse) => void): Promise<Listener> {
    const seen: Listener['seen'] = [];
    const server = createServer((request, response) => {
      seen.push({ path: request.url ?? '', headers: request.headers });
      respond(request.url ?? '', response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, seen, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  beforeAll(async () => {
    pinned = await listen((path, response) => handle(path, response));
    other = await listen((_path, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
  });
  afterAll(async () => {
    for (const { server } of [pinned, other]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  beforeEach(() => {
    pinned.seen.length = 0;
    other.seen.length = 0;
  });

  /** Only the destination is swapped: the pinned origin is one server, every other host the other. */
  function client(): { http: SourceHttp; clock: Clock; abort: AbortController } {
    const clock = manualClock();
    const abort = new AbortController();
    const fetch = ((input: string, init: RequestInit) => {
      const url = new URL(input);
      const base = url.origin === ORIGIN ? pinned.base : other.base;
      return globalThis.fetch(`${base}${url.pathname}${url.search}`, init);
    }) as typeof globalThis.fetch;
    const runtime: SourceRuntime = { fetch, now: clock.now, sleep: clock.sleep };
    const http = createSourceHttp({
      origin: ORIGIN,
      routes: [{ method: 'GET', path: /.*/ }],
      headers: { Authorization: `Bearer ${KEY}`, 'X-Api-Key': KEY },
      minIntervalMs: 0,
      maxJsonBytes: 1000,
      maxJsonNodes: 100,
      signal: abort.signal,
      runtime,
    });
    return { http, clock, abort };
  }

  const openAt = (http: SourceHttp, url: string, request: Partial<SourceFileRequest> = {}) =>
    open(http, { url: new URL(url), allowedHosts: ['files.example.test', 'api.example.test'], ...request });

  test.each([301, 302, 303, 307, 308])('never hands the key to the target of a %i', async (status) => {
    handle = (_path, response) => response.writeHead(status, { location: `${other.base}/stolen` }).end();
    const { http } = client();
    await expect(get(http)).rejects.toMatchObject({ status });
    await expect(openAt(http, `${ORIGIN}/file`)).rejects.toMatchObject({ status });
    const location = status === 302 ? await http.redirectLocation({ path: '/v1/items' }) : null;
    expect(location?.href ?? null).toBe(status === 302 ? `${other.base}/stolen` : null);
    expect(other.seen).toEqual([]);
  });

  test('fetches the target of a 302 without the key', async () => {
    handle = (_path, response) => response.writeHead(302, { location: 'https://files.example.test/signed?sig=1' }).end();
    const { http } = client();
    const location = await http.redirectLocation({ path: '/v1/items' });
    const source = await openAt(http, location.href);
    await expect(collect(source)).resolves.toBe('{}');

    expect(pinned.seen[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(other.seen.map((request) => request.path)).toEqual(['/signed?sig=1']);
    expect(JSON.stringify(other.seen)).not.toContain(KEY);
    expect(other.seen[0].headers['accept-encoding']).toBe('identity');
  });

  test('keeps the key from a file request, whatever the host', async () => {
    handle = (_path, response) => response.writeHead(200, { 'content-length': '1' }).end('a');
    const { http } = client();
    for (const url of [`${ORIGIN}/file`, 'https://API.EXAMPLE.TEST/file', 'https://files.example.test/file']) {
      await (await openAt(http, url)).cancel();
    }
    expect(pinned.seen).toHaveLength(2);
    expect(JSON.stringify([pinned.seen, other.seen])).not.toContain(KEY);
  });

  test('sends nothing at all for a path or URL that names someone else', async () => {
    handle = (_path, response) => response.end();
    const { http } = client();
    for (const path of [
      '//other.example.test/x',
      '//api.example.test./x',
      '//API.EXAMPLE.TEST/x',
      '//u@api.example.test/x',
      '/\\other.example.test/x',
      '\\\\other.example.test/x',
      '/\t/other.example.test/x',
      'https://api.example.test./x',
    ]) {
      await expect(http.json({ path })).rejects.toMatchObject({ code: 'import.source.invalid_response' });
      await expect(http.redirectLocation({ path })).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    }
    for (const url of ['https://u:p@files.example.test/x', 'https://files.example.test./x', 'https://api.example.test.other.test/x']) {
      await expect(openAt(http, url)).rejects.toMatchObject({ code: 'import.source.read_failed' });
    }
    expect([...pinned.seen, ...other.seen]).toEqual([]);
  });

  test.each([
    ['a length', { 'content-length': '10' }],
    ['chunking', {}],
  ])('notices a body cut off despite %s', async (_name, headers) => {
    handle = (_path, response) => {
      response.writeHead(200, headers);
      response.write('abc', () => response.socket?.destroy());
    };
    const { http } = client();
    const source = await openAt(http, `${ORIGIN}/file`);
    await expect(collect(source)).rejects.toMatchObject({ code: 'import.source.read_failed', status: 200 });
  });

  const content = 'compressible '.repeat(5);
  test.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ])('checks a %s body against the expected size', async (coding, compress) => {
    const whole = compress(content);
    handle = (path, response) => {
      const body = path === '/whole' ? whole : whole.subarray(0, whole.length >> 1);
      response.writeHead(200, { 'content-encoding': coding, 'content-length': String(body.length) }).end(body);
    };
    const { http } = client();
    const request = { expectedBytes: content.length, maxBytes: 1000 };
    await expect(collect(await openAt(http, `${ORIGIN}/whole`, request))).resolves.toBe(content);
    await expect(collect(await openAt(http, `${ORIGIN}/cut`, request))).rejects.toMatchObject({ code: 'import.source.read_failed' });
  });

  type Ending = (context: ReturnType<typeof client>) => Promise<unknown>;
  const held = async (http: SourceHttp, request: Partial<SourceFileRequest> = {}) => openAt(http, `${ORIGIN}/file`, request);
  const json200 = { 'content-type': 'application/json' };

  test.each<[string, number, Record<string, string>, Ending]>([
    ['a file that is cancelled', 200, { 'content-length': '100' }, async ({ http }) => (await held(http)).cancel()],
    [
      'a file that times out',
      200,
      { 'content-length': '100' },
      async ({ http, clock }) => {
        const source = await held(http);
        clock.advance(300_000);
        await expect(collect(source)).rejects.toMatchObject({ code: 'import.source.read_failed' });
      },
    ],
    [
      'a file that is aborted',
      200,
      { 'content-length': '100' },
      async ({ http, abort }) => {
        const source = await held(http);
        const read = failureOf(collect(source));
        abort.abort('stop');
        await expect(read).resolves.toBe('stop');
      },
    ],
    [
      'a file over the limit',
      200,
      { 'content-length': '100' },
      async ({ http }) => expect(collect(await held(http, { maxBytes: 1 }))).rejects.toMatchObject({ code: 'import.source.result_limit' }),
    ],
    [
      'a file with a bad header',
      200,
      { 'content-encoding': 'zstd' },
      async ({ http }) => expect(held(http)).rejects.toMatchObject({ code: 'import.source.read_failed' }),
    ],
    [
      'JSON over the limit',
      200,
      json200,
      async ({ http }) => expect(http.json({ path: '/v1/items' })).rejects.toMatchObject({ code: 'import.source.result_limit' }),
    ],
    [
      'a response of another type',
      200,
      { 'content-type': 'text/html' },
      async ({ http }) => expect(get(http)).rejects.toMatchObject({ code: 'import.source.invalid_response' }),
    ],
    ['an error status', 404, {}, async ({ http }) => expect(get(http)).rejects.toMatchObject({ status: 404 })],
  ])('closes the connection and drops the timer of %s', async (_name, status, headers, end) => {
    let closed: Promise<unknown> | undefined;
    handle = (_path, response) => {
      closed = new Promise((resolve) => response.once('close', resolve));
      // Never ended: only the client closing the connection settles `closed`.
      response.writeHead(status, headers);
      response.write('x'.repeat(headers === json200 ? 2000 : 3));
    };
    const context = client();
    await end(context);
    await closed;
    expect(closed).toBeDefined();
    expect(context.clock.pending()).toBe(0);
  });
});

// --- loading -----------------------------------------------------------------

test('calls neither fetch nor a timer when loaded', () => {
  const spies = [
    jest.spyOn(globalThis, 'fetch'),
    jest.spyOn(globalThis, 'setTimeout'),
    jest.spyOn(globalThis, 'setInterval'),
    jest.spyOn(require('node:timers/promises') as typeof import('node:timers/promises'), 'setTimeout'),
  ];
  jest.isolateModules(() => {
    require('./index');
  });
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

// --- request events ----------------------------------------------------------

/** An `observe` with the private route `createSourceHttp` reports requests on. */
function recorder(fail = false) {
  const events: ImportRequestEvent[] = [];
  const observe = Object.assign((() => undefined) as ImportObserve, {
    [REQUEST_EVENT_SINK]: (event: ImportRequestEvent) => {
      events.push(event);
      if (fail) throw new Error('observer');
    },
  });
  return { events, observe };
}

const ROUTES: SourceHttpOptions['routes'] = [{ method: 'GET', path: /\/v1\/items(\/[^/]+)?/, label: 'items.list' }];

function observed(responders: Responder[], overrides: Partial<SourceHttpOptions> = {}, fail = false) {
  const log = recorder(fail);
  return { ...setup(responders, { routes: ROUTES, observe: log.observe, ...overrides }), events: log.events };
}

describe('request events', () => {
  test('one event per success, with the label and no retry', async () => {
    const t = observed([json('{}')]);
    await drive(t.clock, get(t.http));
    expect(t.events).toEqual([{ request: 'items.list', status: 200, durationMs: 0, retried: {}, reason: null }]);
  });

  test('counts the retries by cause in one event that spans the waits', async () => {
    const t = observed([{ status: 429 }, { status: 500 }, 'network', 'hang', json('{}')]);
    await drive(t.clock, get(t.http));
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({
      status: 200,
      reason: null,
      retried: { rate_limited: 1, server_error: 1, transport: 1, timeout: 1 },
    });
    expect(t.events[0].durationMs).toBeGreaterThanOrEqual(30_000);
  });

  test.each<[string, Responder[], (http: SourceHttp) => Promise<unknown>, Partial<ImportRequestEvent>]>([
    ['a status', [{ status: 404 }], get, { reason: 'status', status: 404 }],
    ['a denied request', [{ status: 401 }], get, { reason: 'status', status: 401 }],
    ['a long Retry-After', [{ status: 429, headers: { 'retry-after': '301' } }], get, { reason: 'retry_after', status: 429 }],
    ['server errors to the end', [{ status: 503 }], get, { reason: 'status', status: 503, retried: { server_error: 5 } }],
    ['the transport', ['network'], get, { reason: 'transport', status: null, retried: { transport: 5 } }],
    ['the timeout', ['hang'], get, { reason: 'timeout', status: null, retried: { timeout: 5 } }],
    ['a broken body', [json('[', { end: 'break' })], get, { reason: 'body', status: 200 }],
    ['a media type', [{ headers: { 'content-type': 'text/html' }, chunks: ['{}'] }], get, { reason: 'content_type' }],
    ['JSON', [json('{')], get, { reason: 'json' }],
    ['the size limit', [json(`"${'x'.repeat(1100)}"`)], get, { reason: 'limit' }],
    ['a redirect without a target', [{ status: 302 }], (http) => http.redirectLocation({ path: '/v1/items' }), { reason: 'redirect', status: 302 }],
    ['a file status', [{ status: 404 }], (http) => open(http), { reason: 'status', request: 'other' }],
    ['file headers', [{ chunks: ['ab'] }], (http) => open(http), { reason: 'file_headers' }],
    ['a file length', [file(['ab'], { headers: { 'content-length': '3' } })], (http) => download(http), { reason: 'file_length' }],
    ['a file over its size', [file(['ab'])], (http) => download(http, { maxBytes: 1 }), { reason: 'limit' }],
    ['a broken file', [file(['ab'], { headers: { 'content-length': '4' }, end: 'break' })], (http) => download(http), { reason: 'body' }],
    ['a route that is not allowed', [json('{}')], (http) => http.json({ path: '/v2/items' }), { reason: 'not_allowed', status: null, request: 'other' }],
    ['a file host that is not allowed', [file(['a'])], (http) => open(http, { allowedHosts: [] }), { reason: 'not_allowed' }],
  ])('%s is one event', async (_name, responders, act, expected) => {
    const t = observed(responders);
    await failureOf(drive(t.clock, act(t.http)));
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject(expected);
  });

  test('labels a file request and uses `other` without a label', async () => {
    const t = observed([file(['ab'])]);
    await drive(t.clock, download(t.http, { label: 'file.download' }));
    await drive(t.clock, download(t.http));
    expect(t.events.map((event) => event.request)).toEqual(['file.download', 'other']);
  });

  test('no event before the first request is sent, one once it is', async () => {
    const spacing = observed([json('{}')], { minIntervalMs: 1000 });
    await drive(spacing.clock, get(spacing.http));
    const waiting = failureOf(get(spacing.http));
    await flush();
    spacing.abort.abort();
    await waiting;
    expect(spacing.events).toHaveLength(1);

    const retrying = observed([{ status: 500 }]);
    const work = failureOf(get(retrying.http));
    await flush();
    await flush();
    retrying.abort.abort();
    await work;
    expect(retrying.events).toEqual([expect.objectContaining({ reason: 'aborted', retried: {} })]);
  });

  test('an abort right after the call sends nothing and is no event', async () => {
    const t = observed([json('{}')]);
    const work = failureOf(get(t.http));
    t.abort.abort();
    await work;
    expect([t.calls.length, t.events]).toEqual([0, []]);
  });

  test('a file nobody reads finishes when its time is up', async () => {
    const t = observed([file(['ab'])]);
    await drive(t.clock, open(t.http));
    expect(t.events).toEqual([]);
    t.clock.advance(300_000);
    await flush();
    expect(t.events).toEqual([expect.objectContaining({ reason: 'timeout', status: 200 })]);
  });

  test('a caller abort finishes an open file at once', async () => {
    const t = observed([file(['ab'], { headers: { 'content-length': '4' }, end: 'stall' })]);
    await drive(t.clock, open(t.http));
    t.abort.abort();
    expect(t.events).toEqual([expect.objectContaining({ reason: 'aborted' })]);
  });

  test.each(['the iteration is stopped', 'it is cancelled during a read'])('a file is a success when %s', async (moment) => {
    const t = observed([file(['ab'], { headers: { 'content-length': '4' }, end: 'stall' })]);
    const source = await drive(t.clock, open(t.http));
    const iterator = source.bytes()[Symbol.asyncIterator]();
    await iterator.next();
    if (moment === 'the iteration is stopped') await iterator.return?.();
    else {
      const pending = failureOf(iterator.next());
      await flush();
      await source.cancel();
      await pending;
    }
    expect(t.events).toEqual([expect.objectContaining({ reason: null })]);
  });

  test('a route that throws changes neither the result nor the failure', async () => {
    const ok = observed([json('{"a":1}')], {}, true);
    await expect(drive(ok.clock, get(ok.http))).resolves.toEqual({ a: 1 });
    const bad = observed([{ status: 404 }], {}, true);
    expectFailure(await failureOf(drive(bad.clock, get(bad.http))), 'read_failed', 404);
    expect([ok.events.length, bad.events.length]).toEqual([1, 1]);
  });

  test('an observe without the private route changes nothing', async () => {
    const t = setup([json('{}')], { observe: () => undefined });
    await expect(drive(t.clock, get(t.http))).resolves.toEqual({});
  });
});

// --- the next page link and the pinned-origin route that may redirect ----------

describe('jsonPage', () => {
  test.each([
    ['no header', undefined, null],
    ['a next link', '<https://api.example.test/v1/items?cursor=a>; rel="next"', 'https://api.example.test/v1/items?cursor=a'],
    ['a relative next link with other links', '</v1/items?cursor=p>; rel=prev, </v1/items?cursor=n,1>; title="a, b"; rel="next"', '/v1/items?cursor=n,1'],
    ['a next among several relations', '</v1/a>; rel="last next"', '/v1/a'],
    ['a next link after an escaped quote', '</v1/a>; title="a \\"2\\", b"; rel="next"', '/v1/a'],
    ['no next relation', '</v1/a>; rel="prev"', null],
    ['an unreadable header', 'not a link', null],
  ])('returns the URI reference of %s', async (_name, link, expected) => {
    const t = setup([json('{"results":[]}', { headers: { 'content-type': 'application/json', ...(link && { link }) } })]);
    await expect(drive(t.clock, t.http.jsonPage({ path: '/v1/items' }))).resolves.toEqual({ body: { results: [] }, nextLink: expected });
  });

  test('checks the response as json does', async () => {
    const t = setup([{ headers: { 'content-type': 'text/html' }, chunks: ['{}'] }]);
    expectFailure(await failureOf(drive(t.clock, t.http.jsonPage({ path: '/v1/items' }))), 'invalid_response', 200);
  });
});

describe('openRoute', () => {
  function observed(responders: Responder[]) {
    const events: ImportRequestEvent[] = [];
    const observe = (() => undefined) as ImportObserve & { [REQUEST_EVENT_SINK]?: (event: ImportRequestEvent) => void };
    observe[REQUEST_EVENT_SINK] = (event) => {
      events.push(event);
    };
    const t = setup(responders, {
      observe,
      routes: [{ method: 'GET', path: /\/v1\/items(\/[^/]+)?/, label: 'item.open' }],
      headers: { Authorization: `Bearer ${KEY}`, accept: 'application/json' },
    });
    return { ...t, events };
  }
  const route = (http: SourceHttp) => http.openRoute({ path: '/v1/items/a', query: new URLSearchParams({ v: '1' }), maxBytes: 10, expectedBytes: 2 });

  test('sends the key only to the pinned origin, asking for identity bytes', async () => {
    const t = observed([file(['ab'])]);
    const result = await drive(t.clock, route(t.http));
    expect(t.calls[0].url).toBe(`${ORIGIN}/v1/items/a?v=1`);
    expect(t.calls[0].init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(t.calls[0].init.headers).toEqual({ Authorization: `Bearer ${KEY}`, Accept: '*/*', 'Accept-Encoding': 'identity' });
    expect(result.kind).toBe('file');
    expect(t.events).toHaveLength(0);
    if (result.kind !== 'file') throw new Error('not a file');
    await expect(drive(t.clock, collect(result.file))).resolves.toBe('ab');
    expect(t.events).toEqual([expect.objectContaining({ request: 'item.open', status: 200, reason: null })]);
    expectNothingLeft(t);
  });

  test('ends the request of a cancelled file once', async () => {
    const t = observed([file(['ab'])]);
    const result = await drive(t.clock, route(t.http));
    if (result.kind !== 'file') throw new Error('not a file');
    await result.file.cancel();
    await result.file.cancel();
    expect(t.events).toHaveLength(1);
    expectNothingLeft(t);
  });

  test.each(['timeout', 'aborted'])('ends the request of an open file once when it is %s', async (reason) => {
    const t = observed([file(['ab'], { headers: { 'content-length': '4' }, end: 'stall' })]);
    const result = await drive(t.clock, t.http.openRoute({ path: '/v1/items/a', maxBytes: 10 }));
    expect(result.kind).toBe('file');
    expect(t.events).toEqual([]);
    if (reason === 'timeout') t.clock.advance(300_000);
    else t.abort.abort();
    await flush();
    expect(t.events).toEqual([expect.objectContaining({ request: 'item.open', status: 200, reason })]);
  });

  test('ends the attempt and the request of a 302 at once, without following it', async () => {
    const t = observed([{ status: 302, headers: { location: 'https://files.example.test/b?sig=1' }, chunks: ['x'] }]);
    const result = await drive(t.clock, route(t.http));
    expect(result).toEqual({ kind: 'redirect', location: new URL('https://files.example.test/b?sig=1') });
    expect(t.calls).toHaveLength(1);
    expect(t.events).toEqual([expect.objectContaining({ status: 302, reason: null })]);
    expectNothingLeft(t);
  });

  test.each([
    [401, 'access_denied'],
    [403, 'access_denied'],
    [404, 'read_failed'],
    [206, 'read_failed'],
  ])('fails on a status %i with %s', async (status, code) => {
    const t = observed([{ status, chunks: ['x'] }]);
    expectFailure(await failureOf(drive(t.clock, route(t.http))), code, status);
    expect(t.events).toEqual([expect.objectContaining({ status, reason: 'status' })]);
    expectNothingLeft(t);
  });

  test('fails on a 302 without a target', async () => {
    const t = observed([{ status: 302 }]);
    expectFailure(await failureOf(drive(t.clock, route(t.http))), 'read_failed', 302);
    expect(t.events).toEqual([expect.objectContaining({ reason: 'redirect' })]);
    expectNothingLeft(t);
  });

  test.each(['/v2/other', '//other.example.test/v1/items', 'https://other.example.test/v1/items'])('refuses %j before anything is sent', async (path) => {
    const t = observed([file(['ab'])]);
    expectFailure(await failureOf(t.http.openRoute({ path, maxBytes: 10 })), 'invalid_response', null);
    expect(t.calls).toHaveLength(0);
  });
});
