import { parseTrustedRange, resolveClientIp } from './client-ip';

const NOT_ELIGIBLE = { ip: null, bucketEligible: false };
const resolve = (peer: string | null, forwardedFor: string | undefined, trustedCidrs: string[]) => resolveClientIp({ peer, forwardedFor, trustedCidrs });

describe('resolveClientIp', () => {
  it('reads nothing when no proxy is trusted', () => {
    expect(resolve('203.0.113.9', '198.51.100.1', [])).toEqual(NOT_ELIGIBLE);
  });

  it('takes an untrusted peer as the client and ignores its forwarding header', () => {
    expect(resolve('203.0.113.9', '198.51.100.1', ['10.0.0.0/8'])).toEqual({ ip: '203.0.113.9', bucketEligible: true });
  });

  it('walks the forwarding header from the right past trusted hops', () => {
    expect(resolve('10.0.0.1', '198.51.100.1, 203.0.113.7, 10.0.0.2', ['10.0.0.0/8'])).toEqual({ ip: '203.0.113.7', bucketEligible: true });
  });

  it('skips entries that are not addresses', () => {
    expect(resolve('10.0.0.1', '198.51.100.1, unknown', ['10.0.0.0/8'])).toEqual({ ip: '198.51.100.1', bucketEligible: true });
  });

  it('is not eligible when every hop is trusted or the header is missing', () => {
    expect(resolve('10.0.0.1', '10.0.0.3, 10.0.0.2', ['10.0.0.0/8'])).toEqual(NOT_ELIGIBLE);
    expect(resolve('10.0.0.1', undefined, ['10.0.0.0/8'])).toEqual(NOT_ELIGIBLE);
    expect(resolve(null, '198.51.100.1', ['10.0.0.0/8'])).toEqual(NOT_ELIGIBLE);
  });

  it('matches IPv4-mapped and IPv6 addresses', () => {
    expect(resolve('::ffff:10.0.0.1', '::ffff:198.51.100.1', ['10.0.0.0/8'])).toEqual({ ip: '198.51.100.1', bucketEligible: true });
    expect(resolve('fd00::1', '2001:db8::5', ['fd00::/8'])).toEqual({ ip: '2001:db8::5', bucketEligible: true });
  });
});

describe('parseTrustedRange', () => {
  it('accepts an address or a prefix in range and nothing else', () => {
    expect(parseTrustedRange('192.168.1.5')).toEqual({ address: '192.168.1.5', prefix: null, family: 'ipv4' });
    expect(parseTrustedRange('fd00::/8')).toEqual({ address: 'fd00::', prefix: 8, family: 'ipv6' });
    for (const entry of ['example.com', '10.0.0.0/33', 'fd00::/129', '10.0.0.0/', '10.0.0.0/8/1', '10.0.0.0/-1', '']) {
      expect(parseTrustedRange(entry)).toBeNull();
    }
  });
});
