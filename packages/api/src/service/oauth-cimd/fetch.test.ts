import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';

import { type CimdClientId, parseCimdClientId } from './client-id';
import { CIMD_FETCH_TIMEOUT_MS, CIMD_MAX_BODY_BYTES, type CimdFetchDeps, type CimdFetchOptions, fetchClientMetadataDocument } from './fetch';

const CLIENT_ID = 'https://claude.ai/oauth/client.json';
const target = parseCimdClientId(CLIENT_ID) as CimdClientId;
const PUBLIC_V4 = { address: '93.184.216.34', family: 4 };
const PUBLIC_V6 = { address: '2606:2800:220:1::1946', family: 6 };

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  delayMs?: number;
  dropped?: boolean;
}

/** A `https.request` stand-in; `reply` returning null never answers. */
const fakeRequest = (reply: (hop: number) => Reply | null) => {
  const calls: RequestOptions[] = [];
  const request = (options: RequestOptions, callback: (response: PassThrough) => void) => {
    calls.push(options);
    const outgoing = Object.assign(new EventEmitter(), {
      destroy: () => {},
      end: () => {
        const answer = reply(calls.length);
        if (!answer) return;
        const respond = () => {
          const response = Object.assign(new PassThrough(), { statusCode: answer.status ?? 200, headers: answer.headers ?? {} });
          callback(response);
          if (answer.dropped) {
            response.write('{');
            response.destroy();
          } else {
            response.end(answer.body ?? '{"client_id":"x"}');
          }
        };
        if (answer.delayMs) setTimeout(respond, answer.delayMs);
        else process.nextTick(respond);
      },
    });
    return outgoing;
  };
  return { calls, request: request as unknown as CimdFetchDeps['request'] };
};

const redirectTo = (location: string, status = 302): Reply => ({ status, headers: { location } });

const run = (reply: (hop: number) => Reply | null, options: CimdFetchOptions = {}, addresses = [PUBLIC_V4]) => {
  const fake = fakeRequest(reply);
  const resolveAll = jest.fn(async () => addresses);
  const result = fetchClientMetadataDocument(target, { ...options, deps: { resolveAll, request: fake.request } });
  return { result, calls: fake.calls, resolveAll };
};

const lookupWith = (options: RequestOptions, all: boolean) =>
  new Promise<unknown[]>((resolve) => {
    const lookup = options.lookup as unknown as (host: string, opts: { all: boolean }, callback: (...args: unknown[]) => void) => void;
    lookup('claude.ai', { all }, (...args) => resolve(args));
  });

describe('pins the validated address, re-validates same-host redirects and enforces the limits', () => {
  beforeEach(() => {
    // Streams need the real `nextTick` / `setImmediate`; only the deadline is faked.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('connects only to the checked addresses under the original host name', async () => {
    const ok = run(() => ({ headers: { 'cache-control': 'max-age=60', etag: '"a"', 'set-cookie': 'x' }, body: '{"client_id":"x"}' }), {}, [
      PUBLIC_V4,
      PUBLIC_V6,
    ]);
    expect(await ok.result).toEqual({ kind: 'ok', document: { client_id: 'x' }, headers: { 'cache-control': 'max-age=60', etag: '"a"' } });
    expect(jest.getTimerCount()).toBe(0);

    const [options] = ok.calls;
    expect(options).toMatchObject({ hostname: 'claude.ai', servername: 'claude.ai', port: 443, path: '/oauth/client.json', method: 'GET', agent: false });
    expect(options).not.toHaveProperty('autoSelectFamily');
    expect(options).not.toHaveProperty('rejectUnauthorized');
    expect(options.headers).toEqual({ accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'Crowi-CIMD/1' });
    expect(await lookupWith(options, true)).toEqual([null, [PUBLIC_V4, PUBLIC_V6]]);
    expect(await lookupWith(options, false)).toEqual([null, PUBLIC_V4.address, PUBLIC_V4.family]);
    expect(ok.resolveAll).toHaveBeenCalledTimes(1);
  });

  it('refuses a name with any non-public address without sending a request', async () => {
    for (const blocked of [[PUBLIC_V4, { address: '10.0.0.1', family: 4 }], [{ address: '::1', family: 6 }], []]) {
      const attempt = run(() => ({}), {}, blocked);
      expect(await attempt.result).toEqual({ kind: 'error', code: 'blocked' });
      expect(attempt.calls).toHaveLength(0);
    }
  });

  it('follows three same-host redirects, re-resolving each hop, and no further or elsewhere', async () => {
    const three = run((hop) => (hop <= 3 ? redirectTo(`/hop/${hop}`, [301, 303, 308][hop - 1]) : {}));
    expect((await three.result).kind).toBe('ok');
    expect(three.calls.map((call) => call.path)).toEqual(['/oauth/client.json', '/hop/1', '/hop/2', '/hop/3']);
    expect(three.resolveAll).toHaveBeenCalledTimes(4);

    const four = run((hop) => redirectTo(`/hop/${hop}`, 307));
    expect(await four.result).toEqual({ kind: 'error', code: 'redirect' });
    expect(four.calls).toHaveLength(4);

    for (const location of ['https://api.claude.ai/x', 'http://claude.ai/x', 'https://claude.ai:8443/x', '/x?y=1']) {
      const elsewhere = run(() => redirectTo(location));
      expect([location, await elsewhere.result]).toEqual([location, { kind: 'error', code: 'redirect' }]);
      expect(elsewhere.calls).toHaveLength(1);
    }
  });

  it('classifies statuses and content', async () => {
    const cases: Array<[string, Reply, object]> = [
      ['too large', { body: `"${'a'.repeat(CIMD_MAX_BODY_BYTES)}"` }, { kind: 'error', code: 'too-large' }],
      ['declared too large', { headers: { 'content-length': '999999' } }, { kind: 'error', code: 'too-large' }],
      ['compressed', { headers: { 'content-encoding': 'gzip' } }, { kind: 'error', code: 'bad-content' }],
      ['identity', { headers: { 'content-encoding': 'identity' } }, { kind: 'ok', document: { client_id: 'x' }, headers: {} }],
      ['array', { body: '[1]' }, { kind: 'error', code: 'bad-content' }],
      ['null', { body: 'null' }, { kind: 'error', code: 'bad-content' }],
      ['not json', { body: '<html>' }, { kind: 'error', code: 'bad-content' }],
      ['not found', { status: 404 }, { kind: 'error', code: 'http-error', httpStatus: 404 }],
      ['unsolicited 304', { status: 304 }, { kind: 'error', code: 'http-error', httpStatus: 304 }],
      ['dropped body', { dropped: true }, { kind: 'error', code: 'network' }],
    ];
    for (const [label, reply, expected] of cases) {
      expect([label, await run(() => reply).result]).toEqual([label, expected]);
    }

    const revalidation = run(() => ({ status: 304, headers: { etag: '"b"' } }), { validators: { etag: '"a"', lastModified: 'yesterday' } });
    expect(await revalidation.result).toEqual({ kind: 'not-modified', headers: { etag: '"b"' } });
    expect(revalidation.calls[0].headers).toMatchObject({ 'if-none-match': '"a"', 'if-modified-since': 'yesterday' });

    const unresolved = fetchClientMetadataDocument(target, {
      deps: { resolveAll: async () => Promise.reject(new Error('ENOTFOUND')), request: fakeRequest(() => ({})).request },
    });
    expect(await unresolved).toEqual({ kind: 'error', code: 'network' });
  });

  it('applies one deadline across hops and to a resolution that never returns', async () => {
    const timeout = { kind: 'error', code: 'timeout' };

    const slow = run((hop) => (hop === 1 ? { ...redirectTo('/next'), delayMs: 3000 } : { delayMs: 3000 }));
    const settled = jest.fn();
    void slow.result.then(settled);
    await jest.advanceTimersByTimeAsync(CIMD_FETCH_TIMEOUT_MS - 1);
    expect(slow.calls).toHaveLength(2);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(await slow.result).toEqual(timeout);
    expect(slow.calls[0].signal?.aborted).toBe(true);

    const hung = fetchClientMetadataDocument(target, {
      deps: { resolveAll: () => new Promise(() => {}), request: fakeRequest(() => ({})).request },
    });
    await jest.advanceTimersByTimeAsync(CIMD_FETCH_TIMEOUT_MS);
    expect(await hung).toEqual(timeout);
  });
});
