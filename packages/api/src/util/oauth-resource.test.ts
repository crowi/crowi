import {
  buildIssuer,
  buildMcpBinding,
  buildMcpResource,
  buildProtectedResourceMetadataUrl,
  canonicalizeResource,
  DEV_CLIENT_BASE_URL,
  resolveRequestedResource,
} from './oauth-resource';

const src = (base: string | undefined, nodeEnv = 'test') => ({ getBaseUrl: () => base as string, node_env: nodeEnv });
const WIKI = src('https://wiki.example.com');

describe('resolveRequestedResource (table R)', () => {
  const mcp = 'https://wiki.example.com/api/mcp';
  it.each([
    [undefined, { kind: 'none' }],
    [mcp, { kind: 'mcp', resource: mcp }],
    ['HTTPS://Wiki.Example.COM/api/mcp', { kind: 'mcp', resource: mcp }],
    ['https://wiki.example.com:443/api/mcp', { kind: 'mcp', resource: mcp }],
    ['https://wiki.example.com:8443/api/mcp', { kind: 'invalid' }],
    ['http://wiki.example.com/api/mcp', { kind: 'invalid' }],
    ['https://wiki.example.com/api/mcp/', { kind: 'invalid' }],
    ['https://wiki.example.com/API/mcp', { kind: 'invalid' }],
    ['https://wiki.example.com/api/./mcp', { kind: 'invalid' }],
    ['https://wiki.example.com/api/x/../mcp', { kind: 'invalid' }],
    ['https://wiki.example.com/api/%6Dcp', { kind: 'invalid' }],
    ['https://wiki.example.com/api/mcp#', { kind: 'invalid' }],
    ['https://wiki.example.com/api/mcp#frag', { kind: 'invalid' }],
    ['https://wiki.example.com/api/mcp?x=1', { kind: 'invalid' }],
    ['https://user@wiki.example.com/api/mcp', { kind: 'invalid' }],
    ['https://wiki.example.com\\api\\mcp', { kind: 'invalid' }],
    ['ftp://wiki.example.com/api/mcp', { kind: 'invalid' }],
    ['not a url', { kind: 'invalid' }],
    ['', { kind: 'invalid' }],
    ['  ', { kind: 'invalid' }],
    [['a', 'b'], { kind: 'invalid' }],
    [123, { kind: 'invalid' }],
    [null, { kind: 'invalid' }],
  ])('%j -> %j', (raw, expected) => {
    expect(resolveRequestedResource(WIKI, raw)).toEqual(expected);
  });

  it('is invalid in production when CLIENT_URL is unset', () => {
    expect(resolveRequestedResource(src(undefined, 'production'), mcp)).toEqual({ kind: 'invalid' });
  });
});

describe('canonicalizeResource', () => {
  it('returns null for rewritten paths and keeps a bare origin', () => {
    expect(canonicalizeResource('https://a.example.com/x/../y')).toBeNull();
    expect(canonicalizeResource('HTTP://A.example.com:80')).toBe('http://a.example.com');
  });
});

describe('buildIssuer / buildMcpResource / buildMcpBinding', () => {
  it.each([
    ['https://wiki.example.com', 'https://wiki.example.com', 'https://wiki.example.com/api/mcp'],
    ['HTTPS://Wiki.Example.COM', 'https://wiki.example.com', 'https://wiki.example.com/api/mcp'],
    ['https://wiki.example.com:443', 'https://wiki.example.com', 'https://wiki.example.com/api/mcp'],
    ['https://wiki.example.com/', 'https://wiki.example.com', 'https://wiki.example.com/api/mcp'],
    ['https://example.com/wiki/', 'https://example.com/wiki', 'https://example.com/wiki/api/mcp'],
    ['http://localhost:4302', 'http://localhost:4302', 'http://localhost:4302/api/mcp'],
  ])('CLIENT_URL %s', (base, issuer, resource) => {
    expect(buildIssuer(src(base))).toBe(issuer);
    expect(buildMcpResource(src(base))).toBe(resource);
    expect(buildMcpBinding(src(base))).toEqual({ issuer, resource });
  });

  it('falls back to the dev origin outside production and returns null in production when unset', () => {
    expect(buildIssuer(src(undefined))).toBe(DEV_CLIENT_BASE_URL);
    expect(buildMcpBinding(src(undefined))?.resource).toBe(`${DEV_CLIENT_BASE_URL}/api/mcp`);
    expect(buildIssuer(src(undefined, 'production'))).toBeNull();
    expect(buildMcpBinding(src(undefined, 'production'))).toBeNull();
    expect(buildMcpResource(src(undefined, 'production'))).toBeNull();
  });

  it.each([
    'https://wiki.example.com?x=1',
    'https://wiki.example.com#f',
    'https://u:p@wiki.example.com',
    'ftp://wiki.example.com',
    'garbage',
  ])('invalid CLIENT_URL %s yields null even outside production', (base) => {
    expect(buildIssuer(src(base))).toBeNull();
    expect(buildMcpBinding(src(base))).toBeNull();
  });

  it.each([
    'https://a.example.com/x/./y',
    'https://a.example.com/x/%2e/y',
    'https://a.example.com/with space',
    'http://[::1]:8080',
    'http://a.example.com:80',
  ])('round-trips the resource for CLIENT_URL %s', (base) => {
    const binding = buildMcpBinding(src(base));
    expect(binding).not.toBeNull();
    expect(canonicalizeResource(binding?.resource)).toBe(binding?.resource);
  });
});

describe('buildProtectedResourceMetadataUrl', () => {
  it('sits at the origin root of the MCP URL, and is null when the MCP resource cannot be built', () => {
    expect(buildProtectedResourceMetadataUrl(WIKI)).toBe('https://wiki.example.com/.well-known/oauth-protected-resource');
    expect(buildProtectedResourceMetadataUrl(src(undefined, 'production'))).toBeNull();
    expect(buildProtectedResourceMetadataUrl(src('garbage'))).toBeNull();
  });
});
