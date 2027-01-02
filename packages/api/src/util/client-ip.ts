/** Resolves the client IP behind the reverse proxies an operator has declared trusted. */
import { BlockList, isIP } from 'node:net';

export interface TrustedRange {
  address: string;
  /** `null` for a single address. */
  prefix: number | null;
  family: 'ipv4' | 'ipv6';
}

/** An IP address or `address/prefix`, or `null` when the entry is neither. */
export function parseTrustedRange(entry: string): TrustedRange | null {
  const [address, prefixText, ...rest] = entry.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) return null;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (prefixText === undefined) return { address, prefix: null, family };
  if (!/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  return prefix <= (version === 4 ? 32 : 128) ? { address, prefix, family } : null;
}

/** A dual-stack socket reports an IPv4 peer as `::ffff:a.b.c.d`. */
function normalizeAddress(candidate: string): string | null {
  const address = candidate.trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped !== undefined && isIP(mapped) === 4) return mapped;
  return isIP(address) === 0 ? null : address;
}

const NOT_ELIGIBLE = { ip: null, bucketEligible: false } as const;

export function resolveClientIp(input: { peer: string | null; forwardedFor: string | undefined; trustedCidrs: readonly string[] }): {
  ip: string | null;
  bucketEligible: boolean;
} {
  // Without a trusted list the forwarding header is never read, and a proxy's own address would be a shared bucket.
  if (input.trustedCidrs.length === 0) return NOT_ELIGIBLE;
  const peer = input.peer === null ? null : normalizeAddress(input.peer);
  if (peer === null) return NOT_ELIGIBLE;

  const trusted = new BlockList();
  for (const range of input.trustedCidrs.map((entry) => parseTrustedRange(entry))) {
    if (range === null) continue;
    if (range.prefix === null) trusted.addAddress(range.address, range.family);
    else trusted.addSubnet(range.address, range.prefix, range.family);
  }
  const isTrusted = (address: string) => trusted.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');

  if (!isTrusted(peer)) return { ip: peer, bucketEligible: true };

  const hops = (input.forwardedFor ?? '').split(',');
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = normalizeAddress(hops[i]);
    if (hop !== null && !isTrusted(hop)) return { ip: hop, bucketEligible: true };
  }
  return NOT_ELIGIBLE;
}
