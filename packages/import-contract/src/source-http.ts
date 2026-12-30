/**
 * The HTTP rules shared by the adapters that fetch from a service: the key goes
 * only to the pinned origin, requests are spaced and retried, sizes are bounded,
 * and no failure carries a URL, header, body or the key.
 */
import { setTimeout as delay } from 'node:timers/promises';

import { guardBoundedJson, type JsonValue } from './canonical-json';
import { ImportBundleError } from './errors';
import { type ImportSourceFailureCode, ImportSourceFailureError } from './importer';
import {
  type ImportObserve,
  type ImportRequestEvent,
  type ImportRequestFailureReason,
  type ImportRetryCause,
  type ObservedRequestSink,
  REQUEST_EVENT_SINK,
} from './trial-report';

export interface SourceRuntime {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface SourceRoute {
  method: 'GET' | 'POST';
  /** Has to match the whole pathname. */
  path: RegExp;
  /** The declared name of this request in the diagnostic file; `other` without it. */
  label?: string;
}

export interface SourceHttpOptions {
  origin: string;
  routes: readonly SourceRoute[];
  headers: Readonly<Record<string, string>>;
  minIntervalMs: number;
  maxJsonBytes: number;
  maxJsonNodes: number;
  signal: AbortSignal;
  runtime?: SourceRuntime;
  /** Pass `request.observe` as it is: a function wrapping it gets no request events. */
  observe?: ImportObserve;
}

export interface SourceRequest {
  method?: 'GET' | 'POST';
  path: string;
  query?: URLSearchParams;
  body?: JsonValue;
  /** Keeps every number as a `NumberLiteral` of its original spelling. */
  numbers?: 'text';
}

export interface SourceFileRequest {
  url: URL;
  allowedHosts: readonly string[];
  maxBytes: number;
  expectedBytes?: number;
  /** The declared name of this request in the diagnostic file; `other` without it. */
  label?: string;
}

export interface SourceFile {
  readonly contentLength: number | null;
  /** Can be read once. */
  bytes(): AsyncIterable<Uint8Array>;
  /** Safe to call any number of times; call it in a `finally`. */
  cancel(): Promise<void>;
}

export interface SourceHttp {
  json(request: SourceRequest): Promise<unknown>;
  /** The target of a 302, which is not followed. It may be a signed URL: do not log or record it. */
  redirectLocation(request: Pick<SourceRequest, 'path' | 'query'>): Promise<URL>;
  openFile(request: SourceFileRequest): Promise<SourceFile>;
  /**
   * `json`, plus the URI reference of the first `rel="next"` link of the `Link` header (`null` without one). The
   * reference is neither resolved nor checked: the caller decides what it may follow.
   */
  jsonPage(request: SourceRequest): Promise<{ body: unknown; nextLink: string | null }>;
  /**
   * A `GET` of an allowed route of the pinned origin that answers with the bytes or with a 302. The headers of the
   * options go with it; the redirect is not followed, so they never reach another origin.
   */
  openRoute(request: SourceRouteRequest): Promise<{ kind: 'file'; file: SourceFile } | { kind: 'redirect'; location: URL }>;
}

export interface SourceRouteRequest {
  path: string;
  query?: URLSearchParams;
  maxBytes: number;
  expectedBytes?: number;
}

/** A number of a response in its original spelling. */
export class NumberLiteral {
  constructor(readonly text: string) {}
}

export class SourceHttpError extends ImportSourceFailureError {
  readonly status: number | null;

  /** Where the request failed; `null` when that is not known. */
  readonly reason: ImportRequestFailureReason | null;

  constructor(code: ImportSourceFailureCode, status: number | null, reason: ImportRequestFailureReason | null = null) {
    super(code);
    this.name = 'SourceHttpError';
    this.status = status;
    this.reason = reason;
  }
}

const API_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 300_000;
const MAX_RETRIES = 5;
const MAX_RETRY_AFTER_MS = 300_000;

const DECODED_CODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br']);
const HTTP_DATES = [/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/, /^[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/];
const ASCTIME_DATE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;

const ignore = (): void => {};

const readFailed = (status: number | null, reason: ImportRequestFailureReason): SourceHttpError =>
  new SourceHttpError('import.source.read_failed', status, reason);
const invalidResponse = (status: number | null, reason: ImportRequestFailureReason): SourceHttpError =>
  new SourceHttpError('import.source.invalid_response', status, reason);
const resultLimit = (): SourceHttpError => new SourceHttpError('import.source.result_limit', 200, 'limit');

// One link-value: `<uri>` and its `;name=value` parameters, up to the next comma outside quotes.
const LINK_VALUE = /\s*<([^>]*)>((?:\s*;\s*[^\s;,=]+(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^\s;,]*))?)*)\s*(?:,|$)/y;
const LINK_PARAMETER = /;\s*([^\s;,=]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,]*)))?/g;

/** The URI reference of the first link whose `rel` holds `next`, as written. */
function nextLinkOf(header: string | null): string | null {
  if (header === null) return null;
  LINK_VALUE.lastIndex = 0;
  for (let match = LINK_VALUE.exec(header); match; match = LINK_VALUE.exec(header)) {
    const [, reference, parameters] = match;
    for (const [, name, quoted, bare] of parameters.matchAll(LINK_PARAMETER)) {
      if (name.toLowerCase() !== 'rel') continue;
      if ((quoted ?? bare ?? '').toLowerCase().split(/\s+/).includes('next')) return reference;
      // Only the first `rel` of a link counts.
      break;
    }
  }
  return null;
}

/** The milliseconds a `Retry-After` header asks for, or `null` when there is none that can be read. */
function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null) return null;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  let date = Number.NaN;
  if (HTTP_DATES.some((form) => form.test(header))) date = Date.parse(header);
  else if (ASCTIME_DATE.test(header)) date = Date.parse(`${header} GMT`);
  return Number.isNaN(date) ? null : date - now;
}

/**
 * One call of `fetch`: its response body and its timeout, released together by
 * the single `release`. Aborting (timeout or the caller) releases too.
 */
class Attempt {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer = new AbortController();
  private response: Response | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  released = false;
  timedOut = false;
  onTimeout: (() => void) | null = null;

  constructor(caller: AbortSignal, timeoutMs: number, sleep: (ms: number, signal: AbortSignal) => Promise<void>) {
    this.signal = AbortSignal.any([caller, this.controller.signal]);
    this.signal.addEventListener('abort', this.release, { once: true });
    void (async () => {
      await sleep(timeoutMs, this.timer.signal);
      if (this.released) return;
      this.timedOut = true;
      this.onTimeout?.();
      this.controller.abort();
    })().catch(ignore);
  }

  adopt(response: Response): void {
    this.response = response;
    if (this.released) this.discard();
  }

  /** The next chunk of the body, or `null` at its end. Rejects once the attempt is aborted or released. */
  async read(): Promise<Uint8Array | null> {
    this.check();
    if (!this.reader) {
      if (!this.response?.body) return null;
      this.reader = this.response.body.getReader();
    }
    const { done, value } = await this.reader.read();
    // Cancelling a reader ends a pending read as if the body were complete.
    this.check();
    return done ? null : value;
  }

  private check(): void {
    if (this.released || this.signal.aborted) throw new Error('The attempt is over.');
  }

  private discard(): void {
    const cancelled = this.reader ? this.reader.cancel() : this.response?.body?.cancel();
    cancelled?.catch(ignore);
  }

  readonly release = (): void => {
    if (this.released) return;
    this.released = true;
    this.signal.removeEventListener('abort', this.release);
    this.discard();
    this.timer.abort();
  };
}

interface Exchange<T> {
  url: URL;
  init: RequestInit;
  timeoutMs: number;
  /** A result that keeps the attempt open and releases it itself. */
  holds?: (result: T) => boolean;
  log: RequestLog | null;
}

/**
 * The one event of a logical request, retries included: the first of `finish`, a refusal or the caller's abort decides
 * it. A request that was never sent has none.
 */
interface RequestLog {
  sent(cause: ImportRetryCause | null): void;
  status(status: number): void;
  finish(reason: ImportRequestFailureReason | null): void;
  refused(): void;
}

function createRequestLog(emit: (event: ImportRequestEvent) => void, now: () => number, signal: AbortSignal, label: () => string | undefined): RequestLog {
  let startedAt: number | null = null;
  let done = false;
  let status: number | null = null;
  const retried: ImportRequestEvent['retried'] = {};
  const report = (reason: ImportRequestFailureReason | null): void => {
    done = true;
    try {
      emit({ request: label() ?? 'other', status, durationMs: startedAt === null ? 0 : now() - startedAt, retried: { ...retried }, reason });
    } catch {
      // Observation never changes the request.
    }
  };
  const finish = (reason: ImportRequestFailureReason | null): void => {
    if (done || startedAt === null) return;
    signal.removeEventListener('abort', onAbort);
    report(reason);
  };
  const onAbort = (): void => finish('aborted');
  return {
    sent(cause) {
      status = null;
      if (startedAt === null) {
        startedAt = now();
        signal.addEventListener('abort', onAbort, { once: true });
      } else if (cause) retried[cause] = (retried[cause] ?? 0) + 1;
    },
    status(value) {
      status = value;
    },
    finish,
    refused() {
      if (!done) report('not_allowed');
    },
  };
}

export function createSourceHttp(options: SourceHttpOptions): SourceHttp {
  const { signal, minIntervalMs, maxJsonBytes, maxJsonNodes } = options;
  const now = options.runtime?.now ?? (() => Date.now());
  const sleep = options.runtime?.sleep ?? ((ms: number, abort: AbortSignal) => delay(ms, undefined, { signal: abort }));
  const injected = options.runtime?.fetch;
  const routes = options.routes.map(({ method, path, label }) => ({
    method,
    label,
    path: new RegExp(`^(?:${path.source})$`, path.flags.replace(/[gym]/g, '')),
  }));
  let nextStartAt = Number.NEGATIVE_INFINITY;
  let emit: ((event: ImportRequestEvent) => void) | undefined;
  try {
    emit = (options.observe as ObservedRequestSink | undefined)?.[REQUEST_EVENT_SINK];
  } catch {
    // Without it no request is reported.
  }
  const requestLog = (label: () => string | undefined): RequestLog | null => (emit ? createRequestLog(emit, now, signal, label) : null);

  async function pause(ms: number): Promise<void> {
    try {
      await sleep(ms, signal);
    } catch {
      signal.throwIfAborted();
      throw readFailed(null, 'transport');
    }
    signal.throwIfAborted();
  }

  async function pace(): Promise<void> {
    signal.throwIfAborted();
    const wait = nextStartAt - now();
    if (wait > 0) await pause(wait);
    nextStartAt = now() + minIntervalMs;
  }

  /** Sends with the shared spacing and retries; `consume` sees every status that is not retried. */
  async function exchange<T>({ url, init, timeoutMs, holds, log }: Exchange<T>, consume: (attempt: Attempt, response: Response) => T | Promise<T>): Promise<T> {
    let cause: ImportRetryCause | null = null;
    try {
      for (let retry = 0; ; retry++) {
        await pace();
        // The caller can abort between the end of the wait and here.
        signal.throwIfAborted();
        const attempt = new Attempt(signal, timeoutMs, sleep);
        let status: number | null = null;
        let asked: number | null = null;
        let held = false;
        let failure: ImportRequestFailureReason = 'status';
        try {
          log?.sent(cause);
          const response = await (injected ?? globalThis.fetch)(url.href, { ...init, redirect: 'manual', signal: attempt.signal });
          status = response.status;
          log?.status(status);
          attempt.adopt(response);
          if (status !== 429 && (status < 500 || status > 599)) {
            const result = await consume(attempt, response);
            held = holds?.(result) === true;
            if (!held) log?.finish(null);
            else if (log) {
              // The body is read by the caller: its end, `cancel`, the timeout or an abort finishes the request.
              if (attempt.timedOut) log.finish('timeout');
              attempt.onTimeout = () => log.finish('timeout');
            }
            return result;
          }
          cause = status === 429 ? 'rate_limited' : 'server_error';
          asked = retryAfterMs(response.headers.get('retry-after'), now());
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof SourceHttpError) throw error;
          // Anything else is the transport or the timeout. The original is dropped: it can quote a header.
          cause = attempt.timedOut ? 'timeout' : 'transport';
          failure = attempt.timedOut ? 'timeout' : status === null ? 'transport' : 'body';
        } finally {
          if (!held) attempt.release();
        }
        signal.throwIfAborted();
        if (asked !== null && asked > MAX_RETRY_AFTER_MS) throw readFailed(status, 'retry_after');
        if (retry === MAX_RETRIES) throw readFailed(status, failure);
        await pause(Math.max(asked ?? 1000 * 2 ** retry, minIntervalMs));
      }
    } catch (error) {
      // No-op when the request was never sent or is already finished.
      log?.finish(signal.aborted ? 'aborted' : ((error as Partial<SourceHttpError> | null)?.reason ?? 'transport'));
      throw error;
    }
  }

  /** The URL of an API request the routes allow. Everything else is refused before anything is sent. */
  function apiUrl(method: string, path: string, query: URLSearchParams | undefined): { url: URL; log: RequestLog | null } {
    const refuse = (): SourceHttpError => {
      requestLog(() => undefined)?.refused();
      return invalidResponse(null, 'not_allowed');
    };
    const base = URL.parse(options.origin);
    if (base?.protocol !== 'https:' || base.origin !== options.origin || !path.startsWith('/')) throw refuse();
    const url = URL.parse(path, base.href);
    // A path that resolving rewrites (`..`, `\`, `?`, `//host`) is not the path that was asked for.
    if (url?.origin !== base.origin || url.pathname !== path || url.username !== '' || url.password !== '') throw refuse();
    const route = routes.find((allowed) => allowed.method === method && allowed.path.test(path));
    if (!route) throw refuse();
    if (query) url.search = query.toString();
    return { url, log: requestLog(() => route.label) };
  }

  /** Refuses any status but `expected`. */
  function expectStatus(status: number, expected: number): void {
    if (status === expected) return;
    if (status === 401 || status === 403) throw new SourceHttpError('import.source.access_denied', status, 'status');
    throw readFailed(status, 'status');
  }

  function parseJson(bytes: Uint8Array, numbers: 'text' | undefined): unknown {
    try {
      const text = guardBoundedJson(bytes, maxJsonBytes, maxJsonNodes);
      if (numbers !== 'text') return JSON.parse(text);
      return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
        if (typeof value !== 'number') return value;
        if (context?.source === undefined) throw invalidResponse(200, 'json');
        return new NumberLiteral(context.source);
      });
    } catch (error) {
      if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw resultLimit();
      throw invalidResponse(200, 'json');
    }
  }

  async function jsonPage({ method = 'GET', path, query, body, numbers }: SourceRequest): Promise<{ body: unknown; nextLink: string | null }> {
    signal.throwIfAborted();
    const { url, log } = apiUrl(method, path, query);
    const headers = body === undefined ? { ...options.headers } : { ...options.headers, 'Content-Type': 'application/json' };
    const init: RequestInit = { method, headers, body: body === undefined ? undefined : JSON.stringify(body) };
    return exchange({ url, init, timeoutMs: API_TIMEOUT_MS, log }, async (attempt, response) => {
      expectStatus(response.status, 200);
      const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') throw invalidResponse(200, 'content_type');
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let chunk = await attempt.read(); chunk; chunk = await attempt.read()) {
        total += chunk.byteLength;
        if (total > maxJsonBytes) throw resultLimit();
        chunks.push(chunk);
      }
      return { body: parseJson(Buffer.concat(chunks), numbers), nextLink: nextLinkOf(response.headers.get('link')) };
    });
  }

  const json = async (request: SourceRequest): Promise<unknown> => (await jsonPage(request)).body;

  async function redirectLocation({ path, query }: Pick<SourceRequest, 'path' | 'query'>): Promise<URL> {
    signal.throwIfAborted();
    const { url, log } = apiUrl('GET', path, query);
    const init: RequestInit = { method: 'GET', headers: { ...options.headers } };
    return exchange({ url, init, timeoutMs: API_TIMEOUT_MS, log }, (_attempt, response) => {
      expectStatus(response.status, 302);
      const location = response.headers.get('location');
      const target = location ? URL.parse(location, url.href) : null;
      if (!target) throw readFailed(302, 'redirect');
      return target;
    });
  }

  function sourceFile(
    attempt: Attempt,
    contentLength: number | null,
    { maxBytes, expectedBytes }: Pick<SourceFileRequest, 'maxBytes' | 'expectedBytes'>,
    log: RequestLog | null,
  ): SourceFile {
    let taken = false;
    return {
      contentLength,
      async *bytes() {
        signal.throwIfAborted();
        if (taken || attempt.released) throw readFailed(200, 'body');
        taken = true;
        try {
          if (contentLength !== null && contentLength > maxBytes) throw resultLimit();
          let total = 0;
          for (let chunk = await attempt.read(); chunk; chunk = await attempt.read()) {
            total += chunk.byteLength;
            if (total > maxBytes) throw resultLimit();
            if (expectedBytes !== undefined && total > expectedBytes) throw readFailed(200, 'file_length');
            yield chunk;
          }
          if ((expectedBytes !== undefined && total !== expectedBytes) || (contentLength !== null && total !== contentLength)) {
            throw readFailed(200, 'file_length');
          }
        } catch (error) {
          signal.throwIfAborted();
          const failure = error instanceof SourceHttpError ? error : readFailed(200, 'body');
          log?.finish(attempt.timedOut ? 'timeout' : failure.reason);
          throw failure;
        } finally {
          attempt.release();
          // The end of the body, or the caller stopping the iteration.
          log?.finish(null);
        }
      },
      async cancel() {
        attempt.release();
        log?.finish(null);
      },
    };
  }

  /** The length the body has to have according to the headers; refuses a response whose truncation could not be seen. */
  function declaredLength(headers: Headers, expectedBytes: number | undefined): number | null {
    const coding = headers.get('content-encoding')?.trim().toLowerCase();
    if (coding !== undefined && coding !== 'identity') {
      // `fetch` ends a truncated compressed body normally, so the real size has to be known.
      if (!DECODED_CODINGS.has(coding) || expectedBytes === undefined) throw readFailed(200, 'file_headers');
      return null;
    }
    const written = headers.get('content-length');
    if (written !== null) {
      const length = Number(written);
      if (!/^\d+$/.test(written) || !Number.isSafeInteger(length)) throw readFailed(200, 'file_headers');
      if (expectedBytes !== undefined && length !== expectedBytes) throw readFailed(200, 'file_headers');
      return length;
    }
    const chunked = headers.get('transfer-encoding')?.split(',').at(-1)?.trim().toLowerCase() === 'chunked';
    if (expectedBytes === undefined && !chunked) throw readFailed(200, 'file_headers');
    return null;
  }

  async function openFile(request: SourceFileRequest): Promise<SourceFile> {
    signal.throwIfAborted();
    const url = URL.parse(request.url.href);
    const log = requestLog(() => request.label);
    if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || !request.allowedHosts.includes(url.hostname)) {
      log?.refused();
      throw readFailed(null, 'not_allowed');
    }
    // Never `options.headers`: the key stays with the API, even on the same origin.
    const init: RequestInit = { method: 'GET', headers: { 'Accept-Encoding': 'identity' } };
    return exchange({ url, init, timeoutMs: FILE_TIMEOUT_MS, holds: () => true, log }, (attempt, response) => {
      if (response.status !== 200) throw readFailed(response.status, 'status');
      return sourceFile(attempt, declaredLength(response.headers, request.expectedBytes), request, log);
    });
  }

  async function openRoute(request: SourceRouteRequest): ReturnType<SourceHttp['openRoute']> {
    signal.throwIfAborted();
    const { url, log } = apiUrl('GET', request.path, request.query);
    const headers: Record<string, string> = Object.fromEntries(
      Object.entries(options.headers).filter(([name]) => !['accept', 'accept-encoding'].includes(name.toLowerCase())),
    );
    const init: RequestInit = { method: 'GET', headers: { ...headers, Accept: '*/*', 'Accept-Encoding': 'identity' } };
    return exchange<Awaited<ReturnType<SourceHttp['openRoute']>>>(
      { url, init, timeoutMs: FILE_TIMEOUT_MS, holds: (result) => result.kind === 'file', log },
      (attempt, response) => {
        if (response.status === 302) {
          const location = response.headers.get('location');
          const target = location ? URL.parse(location, url.href) : null;
          if (!target) throw readFailed(302, 'redirect');
          return { kind: 'redirect', location: target };
        }
        expectStatus(response.status, 200);
        return { kind: 'file', file: sourceFile(attempt, declaredLength(response.headers, request.expectedBytes), request, log) };
      },
    );
  }

  // Closures only: neither the key nor a URL is a property that inspection or serialization would show.
  return { json, jsonPage, redirectLocation, openFile, openRoute };
}
