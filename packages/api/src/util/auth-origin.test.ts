import type Crowi from 'src/crowi';

import { isAllowedAuthOrigin } from './auth-origin';

const stub = (nodeEnv: string, clientUrl: string | null = null, webUrl?: string) =>
  ({
    node_env: nodeEnv,
    getBaseUrl: () => clientUrl,
    getFederatedAuthPublicUrls: () => (webUrl ? { apiUrl: 'https://api.example.com', webUrl } : null),
  }) as unknown as Crowi;

const allowed = (crowi: Crowi, origin: string | undefined, host: string | undefined) => isAllowedAuthOrigin(crowi, { origin, host });

describe('isAllowedAuthOrigin', () => {
  describe('same origin, outside development and production', () => {
    const crowi = stub('test');

    it('accepts an Origin naming the Host it arrived on, without CLIENT_URL', () => {
      expect(allowed(crowi, 'http://wiki.corp', 'wiki.corp')).toBe(true);
      expect(allowed(crowi, 'https://Wiki.Corp', 'wiki.CORP')).toBe(true);
      expect(allowed(crowi, 'http://wiki.corp:8080', 'wiki.corp:8080')).toBe(true);
    });

    it('rejects another host, another port and a rewritten Host', () => {
      expect(allowed(crowi, 'http://evil.example', 'wiki.corp')).toBe(false);
      expect(allowed(crowi, 'http://wiki.corp:8080', 'wiki.corp')).toBe(false);
      expect(allowed(crowi, 'https://wiki.corp', 'api:3000')).toBe(false);
    });

    it('accepts a rewritten Host when CLIENT_URL or the federated web URL names the Origin', () => {
      expect(allowed(stub('test', 'https://wiki.corp'), 'https://wiki.corp', 'api:3000')).toBe(true);
      expect(allowed(stub('test', null, 'https://wiki.corp'), 'https://wiki.corp', 'api:3000')).toBe(true);
    });

    it('rejects a missing, null, empty or unreadable Origin', () => {
      for (const origin of [undefined, 'null', '', 'not a url', 'ftp://wiki.corp']) {
        expect(allowed(crowi, origin, 'wiki.corp')).toBe(false);
      }
    });

    it('does not extend the development loopback allowance', () => {
      expect(allowed(crowi, 'http://localhost:4301', 'api:3000')).toBe(false);
    });
  });

  it('allows loopback origins in development only over http', () => {
    const crowi = stub('development');
    expect(allowed(crowi, 'http://localhost:4301', 'api:3000')).toBe(true);
    expect(allowed(crowi, 'http://127.0.0.1:4302', 'api:3000')).toBe(true);
    expect(allowed(crowi, 'http://192.168.0.2:4301', 'api:3000')).toBe(false);
    expect(allowed(crowi, 'http://wiki.corp:8080', 'wiki.corp:8080')).toBe(true);
  });

  it('requires https in production, for the same origin and for CLIENT_URL alike', () => {
    expect(allowed(stub('production'), 'https://wiki.corp', 'wiki.corp')).toBe(true);
    expect(allowed(stub('production'), 'http://wiki.corp', 'wiki.corp')).toBe(false);
    expect(allowed(stub('production', 'http://wiki.corp'), 'http://wiki.corp', 'api:3000')).toBe(false);
    expect(allowed(stub('production', 'https://wiki.corp'), 'https://wiki.corp', 'api:3000')).toBe(true);
  });
});
