// @vitest-environment node
import { NextRequest } from 'next/server';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from './proxy';

// `server-only` is not resolvable under Vitest (see the artifact relay's route.test.ts).
const publicEnv = vi.hoisted(() => ({ runtime: {} as Record<string, string>, buildTime: {} as Record<string, string> }));
vi.mock('@/lib/public-runtime-env', () => ({ readPublicRuntimeEnv: () => publicEnv.runtime }));
vi.mock('@/lib/runtime-env', () => ({ env: (key: string) => publicEnv.buildTime[key] }));

// The header the proxy answers with.
const CSP_HEADER = 'content-security-policy';

const call = async (headers: Record<string, string>) => {
  const res = await proxy(new NextRequest('http://localhost/admin', { headers }));
  return res;
};
const forwarded = (res: Response) => res.headers.get('x-middleware-request-x-paraglide-locale');

describe('proxy locale resolution', () => {
  it('uses Accept-Language and sets the cookie when none exists', async () => {
    const res = await call({ 'accept-language': 'en-US,en' });
    expect(forwarded(res)).toBe('en');
    expect(res.headers.get('set-cookie')).toContain('PARAGLIDE_LOCALE=en');
  });

  it('keeps the cookie locale regardless of Accept-Language and does not re-set it', async () => {
    const res = await call({ cookie: 'PARAGLIDE_LOCALE=ja', 'accept-language': 'en-US,en' });
    expect(forwarded(res)).toBe('ja');
    expect(res.headers.get('set-cookie') ?? '').not.toContain('PARAGLIDE_LOCALE');
  });

  it('falls back to baseLocale when Accept-Language has no supported language', async () => {
    const res = await call({ 'accept-language': 'fr-FR' });
    expect(forwarded(res)).toBe('ja');
  });
});

describe('proxy framing denial', () => {
  const at = (path: string) => proxy(new NextRequest(`http://localhost${path}`));
  const denied = (res: Response) => res.headers.get('x-frame-options') === 'DENY';
  const untouched = (res: Response) => res.headers.get(CSP_HEADER) === null && res.headers.get('x-frame-options') === null;
  const hasCsp = (res: Response) => res.headers.get(CSP_HEADER)?.includes("frame-ancestors 'none'") === true;

  const DENIED = [
    '/',
    '/admin/security',
    '/login',
    '/login?continue=%2Foauth%2Fauthorize%3Fclient_id%3Dcrowi-cli',
    '/oauth/authorize',
    '/oauth/authorize?client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmcp-oauth-client-metadata',
    '/_edit',
    '/_history',
    '/some/wiki/page',
    '/_ARTIFACT-FRAME',
    '/_Artifact-Frame/',
    '/API',
    '/Api/x',
    '/files',
    '/files/a/b',
    '/.well-known',
    '/.well-known/foo',
    '/apiary',
    '/_artifact-frame/nested',
    '/_artifact-frame-lookalike',
    '/logo-guide',
    '/images/wiki',
    '/favicon.ico/wiki',
    '/_next/static/x',
    '/_next/image',
  ];
  const EXEMPT = ['/api', '/api/x', '/_artifact-frame', '/_artifact-frame/'];
  // Rewritten to the API, which owns the attachment policy; framing is still denied here.
  const ATTACHMENT = ['/files/x', '/files/65f000000000000000000000'];

  it.each(DENIED)('sends the app policy and denies framing on %s', async (path) => {
    const res = await at(path);
    expect(denied(res)).toBe(true);
    expect(hasCsp(res)).toBe(true);
  });

  it.each(ATTACHMENT)('denies framing on %s without the app policy', async (path) => {
    const res = await at(path);
    expect(denied(res)).toBe(true);
    expect(res.headers.get(CSP_HEADER)).toBeNull();
    expect(res.headers.get('x-middleware-request-x-nonce')).toBeNull();
    expect(res.headers.get('x-middleware-request-content-security-policy')).toBeNull();
  });

  it.each(EXEMPT)('leaves %s to its own framing policy', async (path) => {
    expect(untouched(await at(path))).toBe(true);
  });

  it('decides on the pathname only, not the query', async () => {
    expect(untouched(await at('/api/x?a=/b'))).toBe(true);
    expect(denied(await at('/page?next=/api/x'))).toBe(true);
  });

  it.each([...DENIED, ...ATTACHMENT, ...EXEMPT])('the real matcher runs the proxy on %s', (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost${path}` })).toBe(true);
  });

  it('keeps the locale cookie and forwarded header alongside the framing headers', async () => {
    const res = await proxy(new NextRequest('http://localhost/admin', { headers: { 'accept-language': 'en' } }));
    expect(denied(res)).toBe(true);
    expect(forwarded(res)).toBe('en');
    expect(res.headers.get('set-cookie')).toContain('PARAGLIDE_LOCALE=en');
  });
});

describe('proxy content security policy', () => {
  const send = (headers: Record<string, string> = { host: 'localhost:4304' }) => proxy(new NextRequest('http://localhost/admin', { headers }));
  const nonceOf = (res: Response) => res.headers.get(CSP_HEADER)?.match(/'nonce-([^']+)'/)?.[1];
  const directive = (res: Response, name: string) =>
    res.headers
      .get(CSP_HEADER)
      ?.split('; ')
      .find((entry) => entry.startsWith(`${name} `));

  beforeEach(() => {
    publicEnv.runtime = {};
    publicEnv.buildTime = {};
  });

  it('issues a new nonce per request and forwards the one in the response', async () => {
    const [first, second] = [await send(), await send()];
    expect(nonceOf(first)).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(nonceOf(first)).not.toBe(nonceOf(second));
    expect(first.headers.get('x-middleware-request-x-nonce')).toBe(nonceOf(first));
  });

  it('answers with the enforcing header only', async () => {
    const res = await send();
    expect(res.headers.get('content-security-policy')).not.toBeNull();
    expect(res.headers.get('content-security-policy-report-only')).toBeNull();
  });

  it('forwards the policy with the same nonce on the request for Next to read', async () => {
    const res = await send();
    expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(res.headers.get(CSP_HEADER));
    expect(res.headers.get('x-middleware-request-content-security-policy')).toContain(`'nonce-${res.headers.get('x-middleware-request-x-nonce')}'`);
  });

  it('takes the Host-derived websocket sources from the Host header', async () => {
    const res = await send();
    expect(directive(res, 'connect-src')).toBe("connect-src 'self' ws://localhost:4304 wss://localhost:4304");
  });

  it.each<Record<string, string>>([{ host: 'x;frame-ancestors' }, { host: '*' }, {}])('emits no Host-derived source for headers %j', async (headers) => {
    const res = await send(headers);
    expect(directive(res, 'connect-src')).toBe("connect-src 'self'");
    expect(res.headers.get(CSP_HEADER)).not.toContain('x;frame-ancestors');
    expect(res.headers.get(CSP_HEADER)).not.toContain(' * ');
  });

  it('prefers the runtime env and falls back to the build-time value', async () => {
    publicEnv.buildTime = { NEXT_PUBLIC_API_URL: 'http://built.example.com', NEXT_PUBLIC_COLLAB_URL: 'ws://built-collab.example.com' };
    expect(directive(await send(), 'connect-src')).toContain('http://built.example.com');
    expect(directive(await send(), 'connect-src')).toContain('ws://built-collab.example.com');

    publicEnv.runtime = { NEXT_PUBLIC_API_URL: 'http://runtime.example.com' };
    const res = await send();
    expect(directive(res, 'connect-src')).toContain('http://runtime.example.com');
    expect(res.headers.get(CSP_HEADER)).not.toContain('http://built.example.com');
  });
});

describe('proxy framing denial when paraglide short-circuits', () => {
  it('applies the headers to a response the callback never produced', async () => {
    vi.resetModules();
    vi.doMock('@paraglide/server.js', () => ({
      paraglideMiddleware: async () => new Response(null, { status: 307, headers: { location: '/elsewhere' } }),
    }));
    try {
      const { proxy: shortCircuited } = await import('./proxy');
      const res = await shortCircuited(new NextRequest('http://localhost/page'));
      expect(res.status).toBe(307);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get(CSP_HEADER)).toContain("frame-ancestors 'none'");
    } finally {
      vi.doUnmock('@paraglide/server.js');
      vi.resetModules();
    }
  });
});
