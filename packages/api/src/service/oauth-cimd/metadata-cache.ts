/**
 * Validated client metadata, cached per exact `client_id` as long as HTTP
 * freshness allows (RFC-0022 §5.2). Per process. It only ever answers what a
 * document says: policy and client status are decided elsewhere.
 */
import type { CimdClientId } from './client-id';
import * as cimdFetch from './fetch';
import { type ValidatedClientMetadata, validateClientMetadataDocument } from './validate';

export const CIMD_CACHE_MAX_ENTRIES = 256;
export const CIMD_CACHE_MAX_FRESHNESS_SEC = 86400;

export type CimdMetadataResult =
  | { kind: 'ok'; metadata: ValidatedClientMetadata; fetchedAt: Date }
  /** The document or the way it is served is wrong; retrying will not help. */
  | { kind: 'invalid' }
  /** A temporary failure of the remote host or the network. */
  | { kind: 'unavailable' };

interface CacheEntry {
  metadata: ValidatedClientMetadata;
  fetchedAt: Date;
  freshUntil: number;
  etag?: string;
  lastModified?: string;
}

const cache = new Map<string, CacheEntry>();

export function clearClientMetadataCache(): void {
  cache.clear();
}

const cacheDirectives = (value: string | undefined): Map<string, string> =>
  new Map(
    (value ?? '').split(',').map((part) => {
      const [name, argument = ''] = part.split('=');
      return [name.trim().toLowerCase(), argument.trim().replace(/^"|"$/g, '')];
    }),
  );

const freshnessSeconds = (headers: cimdFetch.CimdResponseHeaders, directives: Map<string, string>, now: number): number => {
  if (directives.has('no-cache')) return 0;
  const maxAge = directives.get('max-age');
  let seconds = 0;
  if (maxAge !== undefined) {
    seconds = Number(maxAge) - (Number(headers.age) || 0);
  } else if (headers.expires !== undefined) {
    const date = Date.parse(headers.date ?? '');
    seconds = (Date.parse(headers.expires) - (Number.isNaN(date) ? now : date)) / 1000;
  }
  // An unreadable value counts as already stale.
  return Number.isFinite(seconds) ? Math.min(seconds, CIMD_CACHE_MAX_FRESHNESS_SEC) : 0;
};

const store = (clientId: string, headers: cimdFetch.CimdResponseHeaders, entry: Omit<CacheEntry, 'freshUntil'>): void => {
  // Deleted first so a replaced entry counts as newly inserted.
  cache.delete(clientId);
  const directives = cacheDirectives(headers['cache-control']);
  if (directives.has('no-store')) return;
  const now = Date.now();
  const seconds = freshnessSeconds(headers, directives, now);
  if (seconds <= 0 && !entry.etag && !entry.lastModified) return;
  cache.set(clientId, { ...entry, freshUntil: now + seconds * 1000 });
  if (cache.size > CIMD_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
};

const classifyFailure = ({ code, httpStatus = 0 }: { code: cimdFetch.CimdFetchErrorCode; httpStatus?: number }): CimdMetadataResult => {
  const temporary = code === 'timeout' || code === 'network' || (code === 'http-error' && (httpStatus === 429 || httpStatus >= 500));
  return { kind: temporary ? 'unavailable' : 'invalid' };
};

export async function getValidatedClientMetadata(target: CimdClientId): Promise<CimdMetadataResult> {
  const { clientId } = target;
  const entry = cache.get(clientId);
  if (entry && Date.now() < entry.freshUntil) return { kind: 'ok', metadata: entry.metadata, fetchedAt: entry.fetchedAt };

  const validators = entry && (entry.etag || entry.lastModified) ? { etag: entry.etag, lastModified: entry.lastModified } : undefined;
  const result = await cimdFetch.fetchClientMetadataDocument(target, { validators });

  // A stale entry is never served in place of a failed refetch.
  const reject = (outcome: CimdMetadataResult): CimdMetadataResult => {
    cache.delete(clientId);
    return outcome;
  };

  if (result.kind === 'error') return reject(classifyFailure(result));

  const fetchedAt = new Date();
  const { etag, 'last-modified': lastModified } = result.headers;
  if (result.kind === 'not-modified') {
    if (!entry) return reject({ kind: 'invalid' });
    const { metadata } = entry;
    store(clientId, result.headers, { metadata, fetchedAt, etag: etag ?? entry.etag, lastModified: lastModified ?? entry.lastModified });
    return { kind: 'ok', metadata, fetchedAt };
  }

  const validated = validateClientMetadataDocument(target, result.document);
  if (!validated.ok) return reject({ kind: 'invalid' });
  store(clientId, result.headers, { metadata: validated.metadata, fetchedAt, etag, lastModified });
  return { kind: 'ok', metadata: validated.metadata, fetchedAt };
}
