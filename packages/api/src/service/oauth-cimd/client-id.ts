/** Which `client_id` strings are Client ID Metadata Document URLs (RFC-0022 §5). */
import { isIP } from 'node:net';

/** Bounds what a request can push into a database lookup, a log line or a cache key. */
export const CIMD_CLIENT_ID_MAX_BYTES = 512;

export interface CimdClientId {
  clientId: string;
  url: URL;
  /** `url.hostname`; lower case because only normalized spellings are accepted. */
  host: string;
}

/** The URL rules every hop of a metadata fetch must satisfy, redirects included. */
export function isCimdFetchableUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.port !== '') return false;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  // `search` / `hash` are empty for a bare trailing `?` or `#`.
  if (url.href.includes('?') || url.href.includes('#')) return false;
  return isIP(url.hostname.replace(/^\[|\]$/g, '')) === 0;
}

export function parseCimdClientId(raw: string): CimdClientId | null {
  if (Buffer.byteLength(raw, 'utf8') > CIMD_CLIENT_ID_MAX_BYTES) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Identity is an exact string match, so a spelling that normalizes into another one is refused.
  if (url.href !== raw || !isCimdFetchableUrl(url) || url.pathname === '/') return null;
  return { clientId: raw, url, host: url.hostname };
}
