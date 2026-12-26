import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `env()` is the next-runtime-env runtime reader. Mock it so the test can
// change its return value *between calls* — that is exactly what distinguishes
// a runtime read (correct) from a module-scope freeze (the bug this guards).
const envMock = vi.fn<(key: string) => string | undefined>();
vi.mock('./runtime-env', () => ({ env: (key: string) => envMock(key) }));

import { apiBaseUrl, apiFetch, apiFetchForPasskeys, apiFetchWithTimeout, apiOrigin, resolveApiUrl } from './api-client';
import { setEditorOwner } from './editor-reauth-account';
import { mkAccessToken, mkToken } from './test-utils/mocks';
import { subscribeTokenRefreshed } from './token-refresh-notifier';

describe('api base resolution', () => {
  beforeEach(() => {
    envMock.mockReset();
  });

  it('defaults to same-origin (relative) when NEXT_PUBLIC_API_URL is unset', () => {
    envMock.mockReturnValue(undefined);
    expect(apiOrigin()).toBe('');
    expect(apiBaseUrl()).toBe('/api');
  });

  it('reads NEXT_PUBLIC_API_URL at call time, not at module load (cross-origin)', () => {
    // Simulate the real timing: the module evaluated while window.__ENV was
    // still empty (env() -> undefined), then PublicEnvScript populated it. A
    // module-scope `const API_BASE_URL = env(...)` would stay '' forever; the
    // call-time read must reflect the now-injected cross-origin origin.
    envMock.mockReturnValue(undefined);
    expect(apiBaseUrl()).toBe('/api');

    envMock.mockReturnValue('https://api.example.com');
    expect(apiOrigin()).toBe('https://api.example.com');
    expect(apiBaseUrl()).toBe('https://api.example.com/api');
  });

  it('strips a trailing slash so the base is never `…//api`', () => {
    envMock.mockReturnValue('https://api.example.com/');
    expect(apiOrigin()).toBe('https://api.example.com');
    expect(apiBaseUrl()).toBe('https://api.example.com/api');
  });
});

/**
 * `resolveApiUrl` — shared by `apiFetch` (request URLs) and
 * `RendererStylesheets` (`<link href>` values, feature-renderer-plugin-
 * boundary Phase 1). Same call-time-read + relative-when-empty-origin rule
 * as `apiOrigin`/`apiBaseUrl` above, exercised directly here instead of
 * only indirectly through a fetch call.
 */
describe('resolveApiUrl', () => {
  beforeEach(() => {
    envMock.mockReset();
  });

  it('returns the path unchanged (relative) when NEXT_PUBLIC_API_URL is unset', () => {
    envMock.mockReturnValue(undefined);
    expect(resolveApiUrl('/api/plugins/@crowi/plugin-renderer-katex/katex.css')).toBe('/api/plugins/@crowi/plugin-renderer-katex/katex.css');
  });

  it('prepends the runtime API origin, read at call time', () => {
    envMock.mockReturnValue(undefined);
    expect(resolveApiUrl('/api/app/info')).toBe('/api/app/info');

    envMock.mockReturnValue('https://api.example.com');
    expect(resolveApiUrl('/api/app/info')).toBe('https://api.example.com/api/app/info');
  });
});

/**
 * feature-auth-cookie-fallback-scope AC-3 — `apiFetch` must never send a
 * token-missing (headerless) request that would otherwise depend on the
 * (now attachment-delivery-only) `crowi.accessToken` cookie fallback. It
 * recovers a token through the existing single-flight refresh first, and
 * falls to the existing auth-invalidation path (`clearTokens` +
 * `auth:session-expired`) when that can't resolve one — without ever
 * sending the original request.
 */
describe('apiFetch — token-missing send-avoidance', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  beforeEach(() => {
    envMock.mockReset();
    envMock.mockReturnValue(undefined); // same-origin — relative URLs, keeps mock-URL matching simple.
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('sends the request headerless when both tokens are absent (public routes, e.g. /auth/login, keep working)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    const res = await apiFetch('/api/auth/login', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it('recovers the access token via the existing refresh path before sending, and never sends the request headerless', async () => {
    localStorage.setItem('refreshToken', 'refresh-1');
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ accessToken: 'fresh-access', refreshToken: 'refresh-2', expiresIn: 3600 })) // /auth/refresh
      .mockResolvedValueOnce(jsonResponse({ ok: true })); // the actual target request, now carrying a header

    const res = await apiFetch('/api/pages', { method: 'GET' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [refreshUrl] = fetchMock.mock.calls[0] as [unknown];
    expect(String(refreshUrl)).toContain('/auth/refresh');

    const [, targetInit] = fetchMock.mock.calls[1] as [unknown, RequestInit];
    expect(new Headers(targetInit.headers).get('authorization')).toBe('Bearer fresh-access');
    expect(localStorage.getItem('accessToken')).toBe('fresh-access');
  });

  /**
   * NEEDS_WORK round 3 — the refresh-endpoint check must be an EXACT
   * pathname match too, not `urlString.includes(REFRESH_PATH)`: a protected
   * endpoint whose query string happens to contain `/auth/refresh` (e.g. a
   * `path` filter value) must not be mistaken for the refresh call itself,
   * or it would skip the token-missing send-avoidance guard entirely and go
   * out headerless.
   */
  it('does NOT treat a protected request carrying "/auth/refresh" in its query string as the refresh endpoint', async () => {
    // Both tokens absent, not a public path — must short-circuit locally
    // without ever calling fetch, exactly like any other protected route.
    const res = await apiFetch('/api/pages?path=/auth/refresh', { method: 'GET' });

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed — no headerless send — when refresh cannot recover a token, falling to the existing auth-invalidation path', async () => {
    localStorage.setItem('refreshToken', 'refresh-1');
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 401)); // /auth/refresh itself fails

    const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
    const res = await apiFetch('/api/pages', { method: 'GET' });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required' } });
    // Only the refresh call happened — the original target request was never sent.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(dispatchSpy.mock.calls.some(([e]) => (e as CustomEvent).type === 'auth:session-expired')).toBe(true);
  });

  describe('when the refresh gets no verdict on the session', () => {
    const expired = () => jsonResponse({ error: { code: 'AUTHENTICATION_REQUIRED' } }, 401);
    let expiredEvents: number;
    const onExpired = () => {
      expiredEvents += 1;
    };

    beforeEach(() => {
      expiredEvents = 0;
      window.addEventListener('auth:session-expired', onExpired);
      localStorage.setItem('accessToken', 'old-access');
      localStorage.setItem('refreshToken', 'refresh-1');
    });
    afterEach(() => window.removeEventListener('auth:session-expired', onExpired));

    const expectStillSignedIn = () => {
      expect(localStorage.getItem('accessToken')).toBe('old-access');
      expect(localStorage.getItem('refreshToken')).toBe('refresh-1');
      expect(expiredEvents).toBe(0);
    };

    it('keeps the session and fails like any lost connection when the network drops', async () => {
      fetchMock.mockResolvedValueOnce(expired()).mockRejectedValueOnce(new TypeError('Failed to fetch'));

      await expect(apiFetch('/api/auth/me')).rejects.toThrow('Failed to fetch');
      expectStillSignedIn();
    });

    it.each([
      [404, 503],
      [429, 503],
      [502, 502],
      [503, 503],
    ])('keeps the session on a %i and reports %i to the caller', async (status, reported) => {
      fetchMock.mockResolvedValueOnce(expired()).mockResolvedValueOnce(new Response('<html>unavailable</html>', { status }));

      expect((await apiFetch('/api/auth/me')).status).toBe(reported);
      expectStillSignedIn();
    });

    it('reports it the same way to a call with its own timeout', async () => {
      fetchMock.mockResolvedValueOnce(expired()).mockResolvedValueOnce(new Response('', { status: 503 }));

      expect((await apiFetchWithTimeout(60_000)('/api/auth/me')).status).toBe(503);
      expectStillSignedIn();
    });

    it('keeps the session when something other than the API answers 200', async () => {
      fetchMock.mockResolvedValueOnce(expired()).mockResolvedValueOnce(new Response('<html>sign in to this Wi-Fi</html>', { status: 200 }));

      expect((await apiFetch('/api/auth/me')).status).toBe(502);
      expectStillSignedIn();
    });

    it('renews in the background once the API is back, and tells the realtime sockets', async () => {
      vi.useFakeTimers();
      const refreshed = vi.fn();
      const unsubscribe = subscribeTokenRefreshed(refreshed);
      try {
        fetchMock
          .mockResolvedValueOnce(expired())
          .mockResolvedValueOnce(new Response('', { status: 503 }))
          .mockRejectedValueOnce(new TypeError('Failed to fetch'))
          .mockResolvedValueOnce(jsonResponse({ accessToken: 'fresh-access', refreshToken: 'refresh-2', expiresIn: 3600 }));

        await apiFetch('/api/auth/me');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(refreshed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15_000);

        expect(refreshed).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem('accessToken')).toBe('fresh-access');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(4);
      } finally {
        unsubscribe();
        vi.useRealTimers();
      }
    });

    it.each([
      ['a success', () => jsonResponse({ accessToken: 'a-2', refreshToken: 'a-refresh-2', expiresIn: 3600 })],
      ['a refusal', () => jsonResponse({ error: { code: 'INVALID_TOKEN' } }, 401)],
    ])('ignores %s that arrives after another account signed in', async (_name, answer) => {
      fetchMock
        .mockResolvedValueOnce(expired())
        .mockImplementationOnce(async () => {
          localStorage.setItem('accessToken', 'b-access');
          localStorage.setItem('refreshToken', 'b-refresh');
          return answer();
        })
        .mockResolvedValueOnce(jsonResponse({ ok: true }));

      await apiFetch('/api/auth/me');
      expect(localStorage.getItem('accessToken')).toBe('b-access');
      expect(localStorage.getItem('refreshToken')).toBe('b-refresh');
      expect(expiredEvents).toBe(0);
    });

    it('refreshes again on the next request', async () => {
      fetchMock
        .mockResolvedValueOnce(expired())
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(expired())
        .mockResolvedValueOnce(jsonResponse({ accessToken: 'fresh-access', refreshToken: 'refresh-2', expiresIn: 3600 }))
        .mockResolvedValueOnce(jsonResponse({ ok: true }));

      await apiFetch('/api/auth/me');
      expect((await apiFetch('/api/auth/me')).status).toBe(200);
      expect(localStorage.getItem('accessToken')).toBe('fresh-access');
    });
  });

  it('sends the Bearer header directly when an access token is already present (unchanged behaviour)', async () => {
    localStorage.setItem('accessToken', 'existing-access');
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    const res = await apiFetch('/api/pages', { method: 'GET' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer existing-access');
  });

  /**
   * NEEDS_WORK round 2 — `isPublicPath` must be an EXACT pathname match, not
   * a substring one: `/oauth/device` (public) and `/oauth/device/verify` /
   * `/oauth/device/authorize` (a different, protected / a different, public
   * route respectively) share a path prefix.
   */
  it('does NOT treat /oauth/device/verify as public just because /oauth/device is (substring-match regression)', async () => {
    // Both tokens absent, not one of the public paths — must short-circuit
    // locally without ever calling fetch.
    const res = await apiFetch('/api/oauth/device/verify', { method: 'POST' });

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats /oauth/device/authorize as public (device grant start, no session yet)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ device_code: 'x', user_code: 'y' }));

    const res = await apiFetch('/api/oauth/device/authorize', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it('treats /installer/createAdmin as public (pre-install, no user exists yet)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok' }));

    const res = await apiFetch('/api/installer/createAdmin', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it.each([
    '/api/auth/providers',
    '/api/auth/handoff',
    '/api/auth/federated-registration/tok-1',
    '/api/auth/federated-registration/tok-1/logout',
  ])('sends the federated sign-in route %s while fully logged out', async (path) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));

    const res = await apiFetch(path);

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['/api/auth/providers/identities', '/api/auth/federated-registration/tok-1/x'])('keeps %s protected while fully logged out', async (path) => {
    const res = await apiFetch(path);

    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /**
   * NEEDS_WORK round 2 — a caller-supplied `Authorization` header is an
   * explicit credential apiFetch must never second-guess. Previously a 401
   * on that request triggered the ambient refresh-token retry, silently
   * overwriting the caller's explicit header with a DIFFERENT (web-session)
   * principal's token.
   */
  it('never retries with a refreshed ambient token when the caller supplied an explicit Authorization header', async () => {
    localStorage.setItem('refreshToken', 'refresh-1');
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401)); // the only call — no /auth/refresh call

    const res = await apiFetch('/api/pages', {
      method: 'GET',
      headers: { Authorization: 'Bearer explicit-caller-token' },
    });

    expect(res.status).toBe(401);
    // Only the one target request — never a second call to /auth/refresh,
    // and never a retried target request either.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer explicit-caller-token');
  });
});

describe('apiFetch — two-factor sign-in', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const respond = (status = 200) => new Response('{}', { status, headers: { 'content-type': 'application/json' } });
  const sentInit = () => (fetchMock.mock.calls[0] as [unknown, RequestInit])[1];

  beforeEach(() => {
    envMock.mockReset();
    envMock.mockReturnValue(undefined);
    localStorage.clear();
    fetchMock = vi.fn(async () => respond());
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    localStorage.clear();
  });

  it.each([
    ['both tokens', { accessToken: 'access-1', refreshToken: 'refresh-1' }],
    ['only a refresh token', { refreshToken: 'refresh-1' }],
    ['no token', {}],
  ])('sends the verify request once, unauthenticated and without any refresh, with %s', async (_label, tokens) => {
    for (const [key, value] of Object.entries(tokens)) localStorage.setItem(key, value);
    fetchMock.mockImplementation(async () => respond(401));

    const res = await apiFetch('/api/auth/two-factor/verify', { method: 'POST' });

    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/auth/two-factor/verify');
    expect(new Headers(sentInit().headers).has('authorization')).toBe(false);
  });

  it.each([
    '/auth/login',
    '/auth/reset-password',
    '/auth/activate',
    '/invite/accept',
    '/auth/two-factor/verify',
    '/me/two-factor',
    '/me/two-factor/setup',
  ])('sends %s with credentials, with or without the /api prefix', async (path) => {
    // `/me/*` is not sent at all without a session.
    localStorage.setItem('accessToken', 'access-1');
    for (const target of [`/api${path}`, path]) {
      fetchMock.mockClear();
      await apiFetch(target, { method: 'POST' });
      expect(sentInit().credentials).toBe('include');
    }
  });

  it('leaves other paths alone and lets the caller override', async () => {
    localStorage.setItem('accessToken', 'access-1');
    await apiFetch('/api/me', { method: 'GET' });
    expect(sentInit().credentials).toBeUndefined();

    fetchMock.mockClear();
    await apiFetch('/api/auth/login', { method: 'POST', credentials: 'omit' });
    expect(sentInit().credentials).toBe('omit');
  });
});

describe('apiFetch — passkeys', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const respond = (status = 200, body: object = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const callOf = (index: number) => fetchMock.mock.calls[index] as [unknown, RequestInit];
  const headersOf = (index: number) => new Headers(callOf(index)[1].headers);

  beforeEach(() => {
    envMock.mockReset();
    envMock.mockReturnValue(undefined);
    localStorage.clear();
    fetchMock = vi.fn(async () => respond());
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    localStorage.clear();
  });

  it.each([
    '/auth/passkeys/capability',
    '/auth/passkeys/options',
    '/auth/passkeys/verify',
  ])('really sends %s with no token at all, with credentials', async (path) => {
    for (const target of [`/api${path}`, path]) {
      fetchMock.mockClear();
      await apiFetch(target, { method: 'POST' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(callOf(0)[1].credentials).toBe('include');
    }
  });

  it.each(['/auth/passkeys/options', '/auth/passkeys/verify'])('never authenticates, refreshes or replays %s', async (path) => {
    localStorage.setItem('accessToken', 'access-1');
    localStorage.setItem('refreshToken', 'refresh-1');
    fetchMock.mockImplementation(async () => respond(401));

    expect((await apiFetch(`/api${path}`, { method: 'POST' })).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(headersOf(0).has('authorization')).toBe(false);
  });

  it.each(['start', 'authorize', 'finish', 'cancel'])('refreshes once and resends registration/%s after a 401, with credentials', async (step) => {
    localStorage.setItem('accessToken', 'access-1');
    localStorage.setItem('refreshToken', 'refresh-1');
    fetchMock.mockImplementationOnce(async () => respond(401));
    fetchMock.mockImplementationOnce(async () => respond(200, { accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 3600 }));

    const res = await apiFetch(`/api/me/passkeys/registration/${step}`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(headersOf(2).get('authorization')).toBe('Bearer access-2');
    for (const index of [0, 2]) expect(callOf(index)[1].credentials).toBe('include');
  });
});

describe('apiFetch — inside an editor', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let onExpired: ReturnType<typeof vi.fn<(event: Event) => void>>;
  const respond = (status = 200, body: object = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const pairOf = (user: string, iat = 1) => ({ accessToken: mkAccessToken(user, iat), refreshToken: mkAccessToken(user, iat + 100) });
  const store = (pair: { accessToken: string; refreshToken: string }) => {
    localStorage.setItem('accessToken', pair.accessToken);
    localStorage.setItem('refreshToken', pair.refreshToken);
  };
  const storedPair = () => ({ accessToken: localStorage.getItem('accessToken'), refreshToken: localStorage.getItem('refreshToken') });
  const authorizationOf = (index: number) => new Headers((fetchMock.mock.calls[index] as [unknown, RequestInit])[1].headers).get('authorization');
  const reasons = () => onExpired.mock.calls.map(([event]) => (event as CustomEvent<{ reason: string } | null>).detail?.reason);
  const deferred = () => {
    let resolve!: (response: Response) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Response>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  beforeEach(() => {
    envMock.mockReset();
    envMock.mockReturnValue(undefined);
    localStorage.clear();
    fetchMock = vi.fn(async () => respond());
    vi.stubGlobal('fetch', fetchMock);
    onExpired = vi.fn();
    window.addEventListener('auth:session-expired', onExpired);
    setEditorOwner('user-a');
  });

  afterEach(() => {
    window.removeEventListener('auth:session-expired', onExpired);
    setEditorOwner(undefined);
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each([
    ['another account', mkAccessToken('user-b'), 'account-changed'],
    ['an unreadable token', 'not-a-jwt', 'account-unknown'],
  ])('sends nothing with %s and keeps it stored', async (_label, token, reason) => {
    localStorage.setItem('accessToken', token);

    expect((await apiFetch('/api/pages')).status).toBe(401);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('accessToken')).toBe(token);
    expect(reasons()).toEqual([reason]);
  });

  it('answers 401 and raises the notice when both tokens are gone', async () => {
    expect((await apiFetch('/api/pages')).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reasons()).toEqual(['expired']);
  });

  it('raises the notice on a 401 with no refresh token', async () => {
    localStorage.setItem('accessToken', mkAccessToken('user-a'));
    fetchMock.mockResolvedValue(respond(401));

    expect((await apiFetch('/api/pages')).status).toBe(401);
    expect(reasons()).toEqual(['expired']);
  });

  it('refreshes and resends for the editor account', async () => {
    store(pairOf('user-a'));
    const next = pairOf('user-a', 2);
    fetchMock.mockResolvedValueOnce(respond(401)).mockResolvedValueOnce(respond(200, { ...next, expiresIn: 3600 }));

    expect((await apiFetch('/api/pages')).status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(authorizationOf(2)).toBe(`Bearer ${next.accessToken}`);
    expect(storedPair()).toEqual(next);
    expect(reasons()).toEqual([]);
  });

  it('does not store a refresh answer for another account', async () => {
    const mine = pairOf('user-a');
    store(mine);
    fetchMock.mockResolvedValueOnce(respond(401)).mockResolvedValueOnce(respond(200, { ...pairOf('user-b'), expiresIn: 3600 }));

    expect((await apiFetch('/api/pages')).status).toBe(401);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(storedPair()).toEqual(mine);
  });

  it.each(['success', 'failure', 'network error'] as const)('keeps a pair written by another tab while the refresh is out (%s)', async (outcome) => {
    store(pairOf('user-a'));
    const refresh = deferred();
    fetchMock
      .mockResolvedValueOnce(respond(401))
      .mockResolvedValueOnce(respond(401))
      .mockImplementationOnce(() => refresh.promise);
    const requests = [apiFetch('/api/pages'), apiFetch('/api/pages')];
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    const theirs = pairOf('user-b');
    store(theirs);
    if (outcome === 'success') refresh.resolve(respond(200, { ...pairOf('user-a', 2), expiresIn: 3600 }));
    else if (outcome === 'failure') refresh.resolve(respond(401));
    else refresh.reject(new TypeError('offline'));

    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.status)).toEqual([401, 401]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/auth/refresh'))).toHaveLength(1);
    expect(storedPair()).toEqual(theirs);
    expect(reasons()).toEqual(['account-changed']);
  });

  it('keeps the other pair, resends nothing and stays quiet when the answer lands after the editor is gone', async () => {
    store(pairOf('user-a'));
    const refresh = deferred();
    fetchMock.mockResolvedValueOnce(respond(401)).mockImplementationOnce(() => refresh.promise);
    const request = apiFetch('/api/pages');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const theirs = pairOf('user-b');
    store(theirs);
    setEditorOwner(undefined);
    refresh.resolve(respond(401));

    expect((await request).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(storedPair()).toEqual(theirs);
    expect(reasons()).toEqual([]);
  });

  it('does not refresh with another account once a request it started is resolved after release', async () => {
    store(pairOf('user-a'));
    const first = deferred();
    fetchMock.mockImplementationOnce(() => first.promise);
    const request = apiFetch('/api/pages');

    store(pairOf('user-b'));
    setEditorOwner(undefined);
    first.resolve(respond(401));

    expect((await request).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reasons()).toEqual([]);
  });

  it.each(['/api/auth/login', '/auth/login'])('sends %s without the stored session and never retries it', async (path) => {
    store(pairOf('user-b'));
    fetchMock.mockResolvedValue(respond(401));

    expect((await apiFetch(path, { method: 'POST' })).status).toBe(401);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(0)).toBeNull();
    expect((fetchMock.mock.calls[0] as [unknown, RequestInit])[1].credentials).toBe('include');
    expect(reasons()).toEqual([]);
  });
});

describe('apiFetch — sign-in and passkey requests', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const bearer = (call: number) => new Headers((fetchMock.mock.calls[call]?.[1] as RequestInit).headers).get('authorization');
  const signIn = (userId: string, iat = 1) => {
    localStorage.setItem('accessToken', mkToken(userId, 'access', iat));
    localStorage.setItem('refreshToken', mkToken(userId, 'refresh', iat));
  };

  beforeEach(() => {
    envMock.mockReturnValue(undefined);
    localStorage.clear();
    fetchMock = vi.fn(async () => respond(401));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => localStorage.clear());

  it.each([
    '/api/auth/login',
    '/api/auth/passkeys/capability',
    '/api/auth/passkeys/options',
    '/api/auth/passkeys/verify',
  ])('sends %s without the stored session, and neither refreshes nor resends after a 401', async (path) => {
    signIn('user-a');
    await apiFetch(path, { method: 'POST' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bearer(0)).toBeNull();
  });

  it.each(['/api/auth/login', '/api/me/passkeys/registration/finish'])('keeps the cookie on %s', async (path) => {
    fetchMock.mockImplementation(async () => respond(200));
    signIn('user-a');
    await apiFetch(path);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).credentials).toBe('include');
  });

  const management = (isActive: () => boolean = () => true) => apiFetchForPasskeys('user-a', isActive);
  const refreshing = (userId: string) =>
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/auth/refresh')) {
        return respond(200, { accessToken: mkToken(userId, 'access', 2), refreshToken: mkToken(userId, 'refresh', 2), expiresIn: 60 });
      }
      return respond(fetchMock.mock.calls.length > 2 ? 200 : 401);
    });

  it('refreshes and resends once for the same account', async () => {
    signIn('user-a');
    refreshing('user-a');

    expect((await management()('/api/me/passkeys')).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bearer(2)).toBe(`Bearer ${mkToken('user-a', 'access', 2)}`);
  });

  it('does not resend when the refresh answers for another account', async () => {
    signIn('user-a');
    refreshing('user-b');

    expect((await management()('/api/me/passkeys')).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the stored session is another account', () => signIn('user-b'), () => true],
    ['the stored refresh token is another account', () => localStorage.setItem('refreshToken', mkToken('user-b', 'refresh')), () => true],
    ['the operation is over', () => {}, () => false],
  ])('sends nothing when %s', async (_label, arrange, isActive) => {
    signIn('user-a');
    arrange();

    expect((await management(isActive)('/api/me/passkeys')).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('apiFetch — two-step verification setup notice', () => {
  const refusal = (code: string, status = 403) => new Response(JSON.stringify({ error: { code, message: 'server text' } }), { status });

  beforeEach(() => {
    envMock.mockReset();
    localStorage.clear();
    localStorage.setItem('accessToken', mkAccessToken('user-a'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('announces a session that may only set up a sign-in method, keeping the tokens', async () => {
    const listener = vi.fn();
    window.addEventListener('auth:sign-in-method-setup-required', listener);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(refusal('SIGN_IN_METHOD_SETUP_REQUIRED')));

    await apiFetch('/api/pages/list');

    expect(listener).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('accessToken')).toBe(mkAccessToken('user-a'));
    window.removeEventListener('auth:sign-in-method-setup-required', listener);
  });

  it.each([
    ['a 403 with the setup code', refusal('TWO_FACTOR_SETUP_REQUIRED'), 1],
    ['another 403', refusal('ADMIN_REQUIRED'), 0],
    ['the setup code on another status', refusal('TWO_FACTOR_SETUP_REQUIRED', 409), 0],
    ['a 403 that is not JSON', new Response('<html>', { status: 403 }), 0],
  ])('announces only %s, and leaves the body for the caller', async (_label, response, announced) => {
    const listener = vi.fn();
    window.addEventListener('auth:two-factor-setup-required', listener);
    const text = await response.clone().text();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const res = await apiFetch('/api/pages/list');

    expect(await res.text()).toBe(text);
    expect(listener).toHaveBeenCalledTimes(announced);
    window.removeEventListener('auth:two-factor-setup-required', listener);
  });
});
