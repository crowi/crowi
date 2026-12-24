import type Crowi from 'src/crowi';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';

import { reportPasskeyCapabilityAtBoot, resolvePasskeyCapability, resolvePublicPasskeyCapability } from './passkey-capability';

const resolve = (webUrl: string | null, nodeEnv = 'production') =>
  resolvePasskeyCapability({
    node_env: nodeEnv,
    getFederatedAuthPublicUrls: () => (webUrl ? { webUrl, apiUrl: webUrl } : null),
  } as Pick<Crowi, 'node_env' | 'getFederatedAuthPublicUrls'>);

describe('passkey capability', () => {
  it.each([
    ['https://Wiki.Example.com', 'wiki.example.com', 'https://wiki.example.com'],
    ['https://wiki.example.com:8443', 'wiki.example.com', 'https://wiki.example.com:8443'],
    ['https://wiki', 'wiki', 'https://wiki'],
    ['https://bücher.example', 'xn--bcher-kva.example', 'https://xn--bcher-kva.example'],
  ])('accepts %s', (url, rpId, origin) => {
    expect(resolve(url)).toEqual({ available: true, rpId, origin });
  });

  it('accepts http on localhost in development only', () => {
    expect(resolve('http://localhost:4300', 'development')).toEqual({ available: true, rpId: 'localhost', origin: 'http://localhost:4300' });
    expect(resolve('http://localhost:4300')).toEqual({ available: false, reason: 'INSECURE_ORIGIN' });
    expect(resolve('http://wiki.example.com', 'development')).toEqual({ available: false, reason: 'INSECURE_ORIGIN' });
  });

  it.each([
    [null, 'PUBLIC_URL_UNAVAILABLE'],
    ['not a url', 'PUBLIC_URL_UNAVAILABLE'],
    ['https://192.0.2.1', 'INVALID_RP_ID'],
    ['https://[2001:db8::1]', 'INVALID_RP_ID'],
    ['https://wiki.example.com.', 'INVALID_RP_ID'],
    ['https://wiki..example.com', 'INVALID_RP_ID'],
    ['https://-wiki.example.com', 'INVALID_RP_ID'],
    ['https://wiki_team.example.com', 'INVALID_RP_ID'],
  ])('refuses %s', (url, reason) => {
    expect(resolve(url)).toEqual({ available: false, reason });
  });

  it('reports the sign-in settings only to the public function', () => {
    const previous = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = { webUrl: 'https://wiki.example.com', apiUrl: 'https://wiki.example.com' };
    crowi.getConfig().crowi['auth:disablePasswordAuth'] = true;
    try {
      expect(resolvePasskeyCapability(crowi)).toMatchObject({ available: true });
      expect(resolvePublicPasskeyCapability(crowi)).toEqual({ available: false, reason: 'LOCAL_SIGN_IN_DISABLED' });
    } finally {
      crowi.getConfig().crowi['auth:disablePasswordAuth'] = false;
      crowi.federatedAuthPublicUrls = previous;
    }
  });

  it('logs the outcome at boot, warns how many accounts hold keys of another RP, and never throws', async () => {
    const info = jest.fn();
    const warn = jest.fn();
    const spy = jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ info, warn, debug: jest.fn(), error: jest.fn() });
    const previous = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = { webUrl: 'https://new.example.com', apiUrl: 'https://new.example.com' };
    try {
      await crowi.model('User').collection.insertOne({ email: 'rp@example.com', username: 'rp-move', mfa: { passkeys: [{ rpId: 'old.example.com' }] } });
      await reportPasskeyCapabilityAtBoot(crowi);
      expect(info).toHaveBeenCalledWith('passkey availability', { available: true, rpId: 'new.example.com', origin: 'https://new.example.com' });
      expect(warn).toHaveBeenCalledWith(expect.any(String), { accounts: 1 });
      crowi.federatedAuthPublicUrls = null;
      await reportPasskeyCapabilityAtBoot(crowi);
      expect(info).toHaveBeenLastCalledWith('passkey availability', { available: false, reason: 'PUBLIC_URL_UNAVAILABLE' });
      const config = jest.spyOn(crowi, 'getConfig').mockImplementation(() => {
        throw new Error('no config');
      });
      crowi.federatedAuthPublicUrls = { webUrl: 'https://new.example.com', apiUrl: 'https://new.example.com' };
      await expect(reportPasskeyCapabilityAtBoot(crowi)).resolves.toBeUndefined();
      config.mockRestore();
    } finally {
      spy.mockRestore();
      crowi.federatedAuthPublicUrls = previous;
    }
  });
});
