import { checkHostnameSsrf } from './ssrf-guard';

describe('checkHostnameSsrf — IP literal hostnames', () => {
  it.each([
    ['10.0.0.1', 'RFC1918 10.0.0.0/8'],
    ['172.16.0.1', 'RFC1918 172.16.0.0/12 (low end)'],
    ['172.31.255.255', 'RFC1918 172.16.0.0/12 (high end)'],
    ['192.168.1.1', 'RFC1918 192.168.0.0/16'],
    ['127.0.0.1', 'loopback'],
    ['127.53.0.1', 'loopback (127.0.0.0/8, not just .1)'],
    ['169.254.169.254', 'cloud metadata address'],
    ['169.254.1.1', 'link-local'],
    ['0.0.0.0', '"this network"'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['192.0.2.1', 'TEST-NET-1'],
    ['198.51.100.1', 'TEST-NET-2'],
    ['203.0.113.1', 'TEST-NET-3'],
    ['198.18.0.1', 'benchmarking'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
  ])('blocks IPv4 %s (%s)', async (ip) => {
    const result = await checkHostnameSsrf(ip);
    expect(result.allowed).toBe(false);
  });

  it.each([
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['fe80::abcd:1234', 'link-local (non-trivial suffix)'],
    ['fc00::1', 'unique-local (fc00::/7 low end)'],
    ['fd12:3456:789a::1', 'unique-local (fd00::/8, common operator range)'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:10.0.0.1', 'IPv4-mapped RFC1918'],
    ['::ffff:169.254.169.254', 'IPv4-mapped cloud metadata'],
    ['64:ff9b::10.0.0.1', 'NAT64 of RFC1918'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 of link-local, hex form'],
    ['64:ff9b:1::127.0.0.1', 'local-use NAT64 of loopback'],
    ['64:ff9b:1:a00:0:100::', 'local-use NAT64 under another prefix length'],
    ['2002:c0a8:101::1', '6to4 of RFC1918'],
    ['2002:7f00:1::', '6to4 of loopback'],
    ['::10.0.0.1', 'IPv4-compatible RFC1918'],
    ['fec0::1', 'site-local (low end)'],
    ['feff::1', 'site-local (high end)'],
    ['ff02::1', 'multicast'],
    ['2001::1', 'Teredo'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo (full form)'],
  ])('blocks IPv6 %s (%s)', async (ip) => {
    const result = await checkHostnameSsrf(ip);
    expect(result.allowed).toBe(false);
  });

  it.each([
    ['8.8.8.8', 'public IPv4'],
    ['93.184.216.34', 'public IPv4 (example.com-class)'],
    ['2001:4860:4860::8888', 'public IPv6'],
    ['2606:4700::1111', 'public IPv6'],
    ['64:ff9b::8.8.8.8', 'NAT64 of a public IPv4'],
    ['64:ff9b::808:808', 'NAT64 of a public IPv4, hex form'],
    ['64:ff9b:1::8.8.8.8', 'local-use NAT64 of a public IPv4'],
    ['2002:808:808::1', '6to4 of a public IPv4'],
    ['::ffff:8.8.8.8', 'IPv4-mapped public IPv4'],
  ])('allows public address literal %s (%s)', async (ip) => {
    const result = await checkHostnameSsrf(ip);
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.addresses).toEqual([{ address: ip, family: ip.includes(':') ? 6 : 4 }]);
  });
});

describe('checkHostnameSsrf — DNS-resolved hostnames (rebinding vector)', () => {
  it('blocks a hostname whose DNS lookup resolves to a private IPv4 address', async () => {
    const fakeLookup = jest.fn().mockResolvedValue([{ address: '10.1.2.3', family: 4 }]);
    const result = await checkHostnameSsrf('internal.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
    expect(fakeLookup).toHaveBeenCalledWith('internal.example.test');
  });

  it('blocks a hostname whose DNS lookup resolves to the cloud metadata address', async () => {
    const fakeLookup = jest.fn().mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const result = await checkHostnameSsrf('metadata.internal.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
  });

  it('blocks a hostname whose DNS lookup resolves to an IPv6 loopback address', async () => {
    const fakeLookup = jest.fn().mockResolvedValue([{ address: '::1', family: 6 }]);
    const result = await checkHostnameSsrf('sneaky.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
  });

  it('allows a hostname whose DNS lookup resolves to a public address', async () => {
    const fakeLookup = jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const result = await checkHostnameSsrf('example.test', fakeLookup);
    expect(result.allowed).toBe(true);
  });

  it('returns every address of a hostname, across both families', async () => {
    const addresses = [
      { address: '2606:4700::1111', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ];
    const result = await checkHostnameSsrf('dual.example.test', jest.fn().mockResolvedValue(addresses));
    expect(result).toEqual({ allowed: true, addresses });
  });

  it('blocks a hostname when any one of its addresses is private', async () => {
    const fakeLookup = jest.fn().mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]);
    const result = await checkHostnameSsrf('mixed.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
  });

  it('blocks a hostname that resolves to no address', async () => {
    const result = await checkHostnameSsrf('empty.example.test', jest.fn().mockResolvedValue([]));
    expect(result.allowed).toBe(false);
  });

  it('fails closed (blocked) when the DNS lookup itself rejects', async () => {
    const fakeLookup = jest.fn().mockRejectedValue(new Error('ENOTFOUND'));
    const result = await checkHostnameSsrf('does-not-resolve.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
  });

  it('does not consult DNS at all for an IP literal (private ranges are rejected purely syntactically)', async () => {
    const fakeLookup = jest.fn();
    const result = await checkHostnameSsrf('127.0.0.1', fakeLookup);
    expect(result.allowed).toBe(false);
    expect(fakeLookup).not.toHaveBeenCalled();
  });
});

describe('checkHostnameSsrf — bracketed IPv6 literals (WHATWG `URL.hostname` shape)', () => {
  it('allows a bracketed public IPv6 literal (e.g. `new URL(...).hostname`) without a DNS lookup', async () => {
    const fakeLookup = jest.fn();
    const result = await checkHostnameSsrf('[2001:4860:4860::8888]', fakeLookup);
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.addresses).toEqual([{ address: '2001:4860:4860::8888', family: 6 }]);
    expect(fakeLookup).not.toHaveBeenCalled();
  });

  it('blocks a bracketed loopback IPv6 literal', async () => {
    const result = await checkHostnameSsrf('[::1]');
    expect(result.allowed).toBe(false);
  });

  it('blocks a bracketed IPv4-mapped metadata IPv6 literal', async () => {
    const result = await checkHostnameSsrf('[::ffff:169.254.169.254]');
    expect(result.allowed).toBe(false);
  });
});

describe('checkHostnameSsrf — malformed input fails closed', () => {
  it('blocks a syntactically invalid IPv6-looking literal', async () => {
    // `net.isIP` returns 0 for this (not recognised as a literal), so it
    // falls through to the DNS path; a malformed "address" a lookup
    // shouldn't plausibly return is treated as blocked defensively.
    const fakeLookup = jest.fn().mockResolvedValue([{ address: 'not-an-ip', family: 4 }]);
    const result = await checkHostnameSsrf('weird.example.test', fakeLookup);
    expect(result.allowed).toBe(false);
  });
});
