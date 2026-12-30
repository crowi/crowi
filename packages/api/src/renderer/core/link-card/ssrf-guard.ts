import type { LookupAddress } from 'node:dns';
import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * SSRF guard for the link-card OGP fetch. Rejects any target whose
 * hostname resolves (or is literally) a private / loopback /
 * link-local / unique-local / metadata address, per spec §"SSRF ガード".
 *
 * The check covers every address the name resolves to and returns them, and the
 * caller connects to exactly those (`util/pinned-fetch.ts`): resolving the name
 * again for the connection could give a different answer than the one checked.
 */

/** Resolves a hostname to all of its addresses. */
export type DnsLookupFn = (hostname: string) => Promise<LookupAddress[]>;

const defaultDnsLookup: DnsLookupFn = (hostname) => nodeDnsLookup(hostname, { all: true });

export type SsrfCheckResult = { allowed: true; addresses: LookupAddress[] } | { allowed: false; reason: string };

/**
 * Validate a hostname is safe to connect to — used for the initial
 * `@[card](url)` target AND for every redirect hop's `Location` host
 * (spec: "各 hop で同じ IP 検証をやり直す"). `dnsLookup` is injectable so
 * tests can simulate DNS-based / redirect-induced SSRF without touching
 * real DNS; production code omits it and gets `node:dns/promises`.
 *
 * `hostname` is normalized (bracket-stripped — see {@link stripBrackets})
 * before the literal-IP check, since callers pass WHATWG `URL.hostname`
 * verbatim, which keeps the `[…]` wrapper for IPv6 literals
 * (`new URL('http://[::1]/x').hostname === '[::1]'`). Without this,
 * `net.isIP('[::1]')` returns 0 (not recognised as a literal) and a
 * legitimate public IPv6 URL falls through to a DNS lookup of the
 * literal bracketed string and fails closed.
 */
export async function checkHostnameSsrf(hostname: string, dnsLookup: DnsLookupFn = defaultDnsLookup): Promise<SsrfCheckResult> {
  const normalized = stripBrackets(hostname);
  const literalFamily = isIP(normalized);
  if (literalFamily !== 0) {
    return isBlockedAddress(normalized, literalFamily)
      ? { allowed: false, reason: `address literal is in a blocked range: ${normalized}` }
      : { allowed: true, addresses: [{ address: normalized, family: literalFamily }] };
  }

  let resolved: LookupAddress[];
  try {
    resolved = await dnsLookup(normalized);
  } catch {
    return { allowed: false, reason: `DNS lookup failed for hostname: ${normalized}` };
  }

  if (resolved.length === 0) return { allowed: false, reason: `DNS lookup returned no address for hostname: ${normalized}` };
  const blocked = resolved.find(({ address, family }) => isBlockedAddress(address, family));
  return blocked ? { allowed: false, reason: `resolved address is in a blocked range: ${blocked.address}` } : { allowed: true, addresses: resolved };
}

/** Strip a `[…]` bracket wrapper (WHATWG `URL.hostname`'s IPv6 literal shape) down to the bare address. A no-op for anything else (plain hostnames, already-unbracketed literals). */
function stripBrackets(hostname: string): string {
  return hostname.length > 2 && hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** Dispatch to the IPv4 / IPv6 range checker for the family `node:net.isIP` (or `dns.lookup`) reported. */
export function isBlockedAddress(address: string, family: number): boolean {
  return family === 6 ? isBlockedIPv6(address) : isBlockedIPv4(address);
}

/**
 * IPv4 private/reserved ranges: RFC 1918 private space, loopback,
 * link-local (incl. the `169.254.169.254` cloud metadata address),
 * CGNAT, IETF special-purpose / documentation / benchmarking blocks,
 * multicast, and reserved/broadcast. Malformed input fails closed
 * (treated as blocked).
 */
function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 carrier-grade NAT
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  return false;
}

/**
 * IPv6 ranges that are not publicly routable, plus the forms that carry an IPv4
 * address inside: those reach that IPv4 host, so the embedded address is judged
 * by the IPv4 rules above. They are not refused as a whole because an IPv6-only
 * network reaches every IPv4 site through NAT64. Malformed input fails closed.
 */
function isBlockedIPv6(ip: string): boolean {
  const groups = expandIPv6(ip);
  if (!groups) return true;
  const startsWith = (...prefix: number[]): boolean => prefix.every((group, i) => groups[i] === group);
  const isBlockedEmbeddedIPv4 = (at: number): boolean =>
    isBlockedIPv4([groups[at] >> 8, groups[at] & 0xff, groups[at + 1] >> 8, groups[at + 1] & 0xff].join('.'));

  if (startsWith(0, 0, 0, 0, 0, 0xffff)) return isBlockedEmbeddedIPv4(6); // ::ffff:0:0/96 IPv4-mapped
  if (startsWith(0, 0, 0, 0, 0, 0)) return isBlockedEmbeddedIPv4(6); // ::/96 IPv4-compatible; `::` and `::1` read as 0.0.0.0/8, blocked
  if (startsWith(0x64, 0xff9b, 0, 0, 0, 0)) return isBlockedEmbeddedIPv4(6); // 64:ff9b::/96 NAT64
  if (startsWith(0x64, 0xff9b, 1)) {
    // 64:ff9b:1::/48 local-use NAT64. Where the IPv4 address sits depends on the prefix length the network
    // picked, which the address does not tell; only the /96 at the start of the block is unambiguous.
    return !startsWith(0x64, 0xff9b, 1, 0, 0, 0) || isBlockedEmbeddedIPv4(6);
  }
  if (startsWith(0x2002)) return isBlockedEmbeddedIPv4(1); // 2002::/16 6to4
  if (startsWith(0x2001, 0)) return true; // 2001::/32 Teredo
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Expand a (possibly `::`-compressed, possibly IPv4-mapped-tailed) IPv6
 * literal into its 8 16-bit groups as numbers. Returns `null` for
 * anything that doesn't parse as a syntactically valid IPv6 address —
 * callers treat that as "blocked" (fail closed).
 */
function expandIPv6(address: string): number[] | null {
  const zoneIdx = address.indexOf('%');
  const clean = zoneIdx === -1 ? address : address.slice(0, zoneIdx);
  const parts = clean.split('::');
  if (parts.length > 2) return null;

  const parseGroupList = (s: string): string[] => (s.length === 0 ? [] : s.split(':'));

  // The last group of either half may be an embedded IPv4 literal
  // (`::ffff:127.0.0.1`) — expand it into its two hex-group equivalent.
  const expandV4Tail = (groups: string[]): string[] | null => {
    if (groups.length === 0) return groups;
    const last = groups[groups.length - 1];
    if (!last.includes('.')) return groups;
    if (isIP(last) !== 4) return null;
    const octets = last.split('.').map(Number);
    const g1 = ((octets[0] << 8) | octets[1]).toString(16);
    const g2 = ((octets[2] << 8) | octets[3]).toString(16);
    return [...groups.slice(0, -1), g1, g2];
  };

  const head = expandV4Tail(parseGroupList(parts[0]));
  const tail = parts.length === 2 ? expandV4Tail(parseGroupList(parts[1])) : [];
  if (head === null || tail === null) return null;

  const total = head.length + tail.length;
  let fullGroups: string[];
  if (parts.length === 1) {
    if (total !== 8) return null;
    fullGroups = head;
  } else {
    if (total > 8) return null;
    fullGroups = [...head, ...Array(8 - total).fill('0'), ...tail];
  }

  if (fullGroups.length !== 8) return null;
  const nums = fullGroups.map((g) => (g === '' ? Number.NaN : Number.parseInt(g, 16)));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}
