/**
 * GET for a URL chosen by a user, connecting only to addresses the caller has
 * already checked. The name is never resolved a second time, so the address
 * that was checked is the address that is used.
 */
import type { LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';

export interface PinnedFetchInit {
  /** Non-empty; every entry must have been checked. The socket tries them in turn, across both families. */
  addresses: LookupAddress[];
  headers: Record<string, string>;
  /** Also stops the body: abort it once the response is no longer wanted, or its socket stays open. */
  signal: AbortSignal;
}

export type PinnedFetch = (url: string, init: PinnedFetchInit) => Promise<Response>;

/** Hands the socket only the checked addresses. */
export const pinnedLookup =
  (addresses: LookupAddress[]): LookupFunction =>
  (_hostname, options, callback) => {
    // Deferred like a real lookup: the socket's error listeners are attached after `connect` returns.
    setImmediate(() => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };

/** The Fetch standard's "bad ports", which the global `fetch` refuses and `node:http` does not. */
const BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const NULL_BODY_STATUSES: readonly number[] = [204, 205, 304];

const createDecoder = (encoding: string | undefined) => {
  switch (encoding?.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
};

const toWebStream = (body: Readable): ReadableStream<Uint8Array> => {
  // An abort can fail the body while nobody is reading it; a reader still gets the error from the iterator.
  body.on('error', () => undefined);
  const chunks = body.iterator();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      body.destroy();
    },
  });
};

const toResponse = (incoming: IncomingMessage): Response => {
  const status = incoming.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, values] of Object.entries(incoming.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  if (NULL_BODY_STATUSES.includes(status)) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  // Asked for `identity`, but some servers compress regardless.
  const decoder = createDecoder(incoming.headers['content-encoding']);
  const body = decoder ? pipeline(incoming, decoder, () => undefined) : incoming;
  return new Response(toWebStream(body), { status, headers });
};

/** Redirects are returned, never followed: the caller has to check the next address first. */
export const pinnedFetch: PinnedFetch = (input, { addresses, headers, signal }) =>
  new Promise((resolve, reject) => {
    const url = new URL(input);
    if (url.username || url.password) throw new TypeError('URL must not contain credentials');
    if (BAD_PORTS.has(Number(url.port))) throw new TypeError('Port is not allowed');

    // TLS verifies the certificate against the URL's hostname, which stays the request's host; only the address is replaced.
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: 'GET', headers: { 'accept-encoding': 'identity', ...headers }, lookup: pinnedLookup(addresses), agent: false, signal },
      (incoming) => {
        try {
          resolve(toResponse(incoming));
        } catch (err) {
          incoming.destroy();
          reject(err);
        }
      },
    );
    request.on('error', reject);
    // A protocol switch (101) closes the request with neither a response nor an error.
    request.on('close', () => reject(new Error('Connection closed without a response')));
    request.end();
  });
