// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { type AppCspInput, buildAppContentSecurityPolicy, normalizeCspHost, normalizeCspOrigin } from './csp';

const base: AppCspInput = { nonce: 'bm9uY2U=', host: 'localhost:4304', apiUrl: null, collabUrl: null, isDev: false };

const directive = (policy: string, name: string) => policy.split('; ').find((entry) => entry.startsWith(`${name} `));

describe('buildAppContentSecurityPolicy', () => {
  it('returns the same-origin directive set in a fixed order', () => {
    expect(buildAppContentSecurityPolicy(base)).toBe(
      "default-src 'self'; script-src 'self' 'nonce-bm9uY2U=' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https: http:; media-src 'self'; connect-src 'self' ws://localhost:4304 wss://localhost:4304; frame-src 'self' https:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  it('adds the api origin and the api / collab websocket hosts in a split-origin setup', () => {
    const policy = buildAppContentSecurityPolicy({
      ...base,
      apiUrl: 'https://api.example.com/crowi?x=1',
      collabUrl: 'wss://collab.example.com:8443/collab',
    });
    const api = 'https://api.example.com';

    for (const name of ['style-src', 'font-src', 'img-src', 'media-src', 'connect-src', 'frame-src']) {
      expect(directive(policy, name)?.split(' ')).toContain(api);
    }
    expect(directive(policy, 'connect-src')).toBe(
      "connect-src 'self' ws://localhost:4304 wss://localhost:4304 https://api.example.com ws://api.example.com wss://api.example.com ws://collab.example.com:8443 wss://collab.example.com:8443",
    );
    expect(directive(policy, 'script-src')).not.toContain(api);
  });

  it('lists a host shared by the three inputs once', () => {
    const policy = buildAppContentSecurityPolicy({ ...base, apiUrl: 'http://localhost:4304', collabUrl: 'ws://localhost:4304' });
    expect(directive(policy, 'connect-src')).toBe("connect-src 'self' ws://localhost:4304 wss://localhost:4304 http://localhost:4304");
  });

  it('emits no Host-derived websocket source without a validated host', () => {
    expect(directive(buildAppContentSecurityPolicy({ ...base, host: null }), 'connect-src')).toBe("connect-src 'self'");
  });

  it("adds 'unsafe-eval' to script-src only in development", () => {
    expect(directive(buildAppContentSecurityPolicy({ ...base, isDev: true }), 'script-src')).toContain("'unsafe-eval'");
    expect(buildAppContentSecurityPolicy(base)).not.toContain("'unsafe-eval'");
  });

  it('drops broken env values instead of throwing', () => {
    expect(buildAppContentSecurityPolicy({ ...base, apiUrl: 'not a url', collabUrl: 'ftp://x' })).toBe(buildAppContentSecurityPolicy(base));
  });

  it("restricts form-action to 'self' and is deterministic", () => {
    expect(directive(buildAppContentSecurityPolicy(base), 'form-action')).toBe("form-action 'self'");
    expect(buildAppContentSecurityPolicy(base)).toBe(buildAppContentSecurityPolicy(base));
  });
});

describe('normalizeCspHost', () => {
  it.each([
    'x;frame-ancestors',
    'evil.com;script-src*',
    'good.com;sandbox',
    '*',
    'a,b',
    "a'b",
    'a; frame-ancestors *',
    '[::1]:3000',
    '',
    null,
    undefined,
  ])('rejects %j', (value) => {
    expect(normalizeCspHost(value)).toBeNull();
  });

  it.each([
    ['localhost:4304', 'localhost:4304'],
    ['127.0.0.1:4291', '127.0.0.1:4291'],
    ['wiki.example.com:8443', 'wiki.example.com:8443'],
    ['Wiki.Example.COM', 'wiki.example.com'],
  ])('accepts %s', (value, expected) => {
    expect(normalizeCspHost(value)).toBe(expected);
  });
});

describe('normalizeCspOrigin', () => {
  it('returns only the origin', () => {
    expect(normalizeCspOrigin('https://user:pass@api.example.com/path?q=1#f')).toBe('https://api.example.com');
    expect(normalizeCspOrigin('ws://localhost:4290/collab')).toBe('ws://localhost:4290');
  });

  it.each(['', null, undefined, '/api', 'javascript:alert(1)', 'data:text/plain,x', 'http://a;b', 'http://*'])('rejects %j', (value) => {
    expect(normalizeCspOrigin(value)).toBeNull();
  });
});
