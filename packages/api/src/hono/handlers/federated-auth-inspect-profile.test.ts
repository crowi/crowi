import type { OAuth2AuthDriver } from '@crowi/plugin-api';
import Debug from 'debug';
import { createHonoApp } from 'src/hono/app';
import { registerFederatedAuthRoutes } from 'src/hono/handlers/federated-auth';
import { fakeAuthDriver, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createFederatedAuthStateUtil, generateLinkStateValue, generateSignInStateValue, linkCookieNameFor } from 'src/util/federated-auth-state';

const TEST_URLS = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };
const REJECT_REASON = 'secret-rejection-reason-inspect';

describe('a driver with inspectProfile', () => {
  const fetchProfile = jest.fn<ReturnType<OAuth2AuthDriver['fetchProfile']>, Parameters<OAuth2AuthDriver['fetchProfile']>>();
  const inspectProfile = jest.fn<ReturnType<NonNullable<OAuth2AuthDriver['inspectProfile']>>, [unknown]>();
  const resolve = jest.fn(async (_input: unknown) => ({ kind: 'redirect_error' as const, code: 'registration_unavailable' as const }));
  let savedUrls: { apiUrl: string; webUrl: string } | null;
  let userId: string;
  let logs: string[];
  const originalLog = Debug.log;
  const originalFetch = globalThis.fetch;
  const originalNamespaces = Debug.disable();

  beforeAll(async () => {
    Debug.enable(originalNamespaces);
    savedUrls = crowi.federatedAuthPublicUrls;
    crowi.federatedAuthPublicUrls = TEST_URLS;
    userId = (await createTestUser({ name: 'Inspect User', username: 'inspectUser', email: 'inspect-user@example.com' })).user._id.toString();
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = savedUrls;
  });

  beforeEach(() => {
    fetchProfile.mockReset();
    inspectProfile.mockReset();
    resolve.mockClear();
    logs = [];
    Debug.enable('crowi:hono:handlers:federatedAuth');
    Debug.log = (...args: unknown[]) => {
      logs.push(args.join(' '));
    };
    useAuthRegistry(crowi, {
      inspected: fakeAuthDriver({ getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }), fetchProfile, inspectProfile }),
    });
    globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'token' }), { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Debug.log = originalLog;
    Debug.enable(originalNamespaces);
    jest.restoreAllMocks();
  });

  const stateUtil = () => createFederatedAuthStateUtil(crowi);
  const app = () => registerFederatedAuthRoutes(createHonoApp(), crowi, { terminal: { resolve } });

  async function signInCallback() {
    const state = generateSignInStateValue();
    const cookie = stateUtil().issue({ state, provider: 'inspected', continuePath: '/', handoffJkt: 'jkt' });
    return app().request(`/auth/providers/inspected/callback?code=abc&state=${state}`, { headers: { cookie: `crowi.oauthState=${cookie}` } });
  }

  async function linkCallback() {
    const state = generateLinkStateValue();
    const cookie = stateUtil().issueLink({ flow: 'link', state, provider: 'inspected', userId, authVersion: 0, continuePath: '/' }, Date.now());
    return app().request(`/auth/providers/inspected/callback?code=abc&state=${state}`, { headers: { cookie: `${linkCookieNameFor(state)}=${cookie}` } });
  }

  const locationOf = (res: Response) => new URL(res.headers.get('location') as string);

  it('is asked once instead of fetchProfile, and its result is what signs the user in or links', async () => {
    inspectProfile.mockResolvedValue({ result: { ok: true, profile: { providerUserId: 'inspected-1' } } });

    await signInCallback();
    expect(inspectProfile).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ profile: expect.objectContaining({ providerUserId: 'inspected-1' }) }));

    inspectProfile.mockClear();
    const linked = await linkCallback();
    expect(inspectProfile).toHaveBeenCalledTimes(1);
    expect(locationOf(linked).searchParams.get('link_completion')).toBeTruthy();
    expect(fetchProfile).not.toHaveBeenCalled();
  });

  it('rejects as profile_rejected without logging the reason', async () => {
    inspectProfile.mockResolvedValue({ result: { ok: false, reason: REJECT_REASON } });

    expect(locationOf(await signInCallback()).searchParams.get('error')).toBe('profile_rejected');
    expect(locationOf(await linkCallback()).searchParams.get('link')).toBe('link_failed');

    inspectProfile.mockRejectedValue(new Error(REJECT_REASON));
    expect(locationOf(await signInCallback()).searchParams.get('error')).toBe('profile_rejected');

    expect(fetchProfile).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('provider=');
    expect(logs.join('\n')).not.toContain(REJECT_REASON);
  });
});
