/**
 * Fetch of a client metadata document. The target is chosen by whoever sends an
 * authorization request, so the connection is pinned to addresses that were
 * checked here: the name is never resolved a second time.
 */
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';

import Debug from 'debug';

import { isBlockedAddress } from '../../renderer/core/link-card/ssrf-guard';
import { type CimdClientId, isCimdFetchableUrl } from './client-id';

const debug = Debug('crowi:service:oauth-cimd:fetch');

/** One deadline for the whole fetch: name resolution and every redirect hop. */
export const CIMD_FETCH_TIMEOUT_MS = 5000;
export const CIMD_MAX_REDIRECTS = 3;
export const CIMD_MAX_BODY_BYTES = 16384;

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const KEPT_HEADERS = ['cache-control', 'expires', 'date', 'age', 'etag', 'last-modified'] as const;

export type CimdResponseHeaders = Partial<Record<(typeof KEPT_HEADERS)[number], string>>;

export type CimdFetchErrorCode = 'blocked' | 'redirect' | 'timeout' | 'too-large' | 'http-error' | 'bad-content' | 'network';

type CimdFetchError = { kind: 'error'; code: CimdFetchErrorCode; httpStatus?: number };

export type CimdFetchResult =
  | { kind: 'ok'; document: Record<string, unknown>; headers: CimdResponseHeaders }
  | { kind: 'not-modified'; headers: CimdResponseHeaders }
  | CimdFetchError;

export interface CimdFetchDeps {
  resolveAll(host: string): Promise<LookupAddress[]>;
  request: typeof https.request;
}

export interface CimdFetchOptions {
  /** Validators of a stored document; sending any allows a `not-modified` answer. */
  validators?: { etag?: string; lastModified?: string };
  deps?: Partial<CimdFetchDeps>;
}

type HopResult = CimdFetchResult | { kind: 'redirect'; location: string };

const failure = (code: CimdFetchErrorCode, httpStatus?: number): CimdFetchError => ({
  kind: 'error',
  code,
  ...(httpStatus === undefined ? {} : { httpStatus }),
});

const keptHeaders = (response: IncomingMessage): CimdResponseHeaders => {
  const headers: CimdResponseHeaders = {};
  for (const name of KEPT_HEADERS) {
    const value = response.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
};

/** Hands the socket only the checked addresses. */
const pinnedLookup =
  (addresses: LookupAddress[]): LookupFunction =>
  (_hostname, options, callback) => {
    // Deferred like a real lookup: the socket's error listeners are attached after `connect` returns.
    setImmediate(() => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };

const parseDocument = (body: Buffer, headers: CimdResponseHeaders): CimdFetchResult => {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return failure('bad-content');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return failure('bad-content');
  return { kind: 'ok', document: value as Record<string, unknown>, headers };
};

const readResponse = (response: IncomingMessage, revalidating: boolean, settle: (result: HopResult) => void): void => {
  const status = response.statusCode ?? 0;
  const { location, 'content-encoding': encoding, 'content-length': length } = response.headers;
  const headers = keptHeaders(response);

  if (REDIRECT_STATUSES.includes(status) && location) return settle({ kind: 'redirect', location });
  if (status === 304 && revalidating) return settle({ kind: 'not-modified', headers });
  if (status !== 200) return settle(failure('http-error', status));
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') return settle(failure('bad-content'));
  if (Number(length) > CIMD_MAX_BODY_BYTES) return settle(failure('too-large'));

  const chunks: Buffer[] = [];
  let received = 0;
  response.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received > CIMD_MAX_BODY_BYTES) settle(failure('too-large'));
    else chunks.push(chunk);
  });
  response.on('end', () => settle(parseDocument(Buffer.concat(chunks), headers)));
  // A connection dropped mid-body closes without `end`.
  response.on('close', () => settle(failure('network')));
};

const requestOnce = (
  request: typeof https.request,
  url: URL,
  addresses: LookupAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<HopResult> =>
  new Promise((resolve) => {
    let outgoing: ClientRequest | undefined;
    let settled = false;
    const settle = (result: HopResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
      // Nothing past the answer is wanted: drop the rest of the body and the socket.
      outgoing?.destroy();
    };
    try {
      outgoing = request(
        {
          hostname: url.hostname,
          servername: url.hostname,
          port: 443,
          path: url.pathname,
          method: 'GET',
          lookup: pinnedLookup(addresses),
          agent: false,
          signal,
          headers,
        },
        (response) => {
          response.on('error', () => settle(failure('network')));
          readResponse(response, 'if-none-match' in headers || 'if-modified-since' in headers, settle);
        },
      );
      outgoing.on('error', () => settle(failure('network')));
      outgoing.end();
    } catch {
      settle(failure('network'));
    }
  });

export async function fetchClientMetadataDocument(target: CimdClientId, options: CimdFetchOptions = {}): Promise<CimdFetchResult> {
  const resolveAll = options.deps?.resolveAll ?? ((host: string) => lookup(host, { all: true, order: 'verbatim' }));
  const request = options.deps?.request ?? https.request;
  const { etag, lastModified } = options.validators ?? {};
  const headers: Record<string, string> = {
    accept: 'application/json',
    'accept-encoding': 'identity',
    'user-agent': 'Crowi-CIMD/1',
    ...(etag ? { 'if-none-match': etag } : {}),
    ...(lastModified ? { 'if-modified-since': lastModified } : {}),
  };

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<CimdFetchError>((resolve) => {
    timer = setTimeout(() => {
      // Resolved before aborting, so the abort's own error cannot win the race.
      resolve(failure('timeout'));
      controller.abort();
    }, CIMD_FETCH_TIMEOUT_MS);
  });

  const follow = async (): Promise<CimdFetchResult> => {
    let url = target.url;
    for (let redirects = 0; ; redirects += 1) {
      // `dns.lookup` takes no abort signal, so a hung resolution is abandoned, not cancelled.
      const addresses = await Promise.race([resolveAll(url.hostname).catch(() => failure('network')), deadline]);
      if (!Array.isArray(addresses)) return addresses;
      if (addresses.length === 0 || addresses.some(({ address, family }) => isBlockedAddress(address, family))) return failure('blocked');

      const result = await Promise.race([requestOnce(request, url, addresses, headers, controller.signal), deadline]);
      if (result.kind !== 'redirect') return result;
      if (redirects >= CIMD_MAX_REDIRECTS) return failure('redirect');
      let next: URL;
      try {
        next = new URL(result.location, url);
      } catch {
        return failure('redirect');
      }
      if (!isCimdFetchableUrl(next) || next.hostname !== target.host) return failure('redirect');
      url = next;
    }
  };

  try {
    const result = await follow();
    if (result.kind === 'error') debug('fetch from %s failed: %s', target.host, result.code);
    return result;
  } finally {
    clearTimeout(timer);
  }
}
