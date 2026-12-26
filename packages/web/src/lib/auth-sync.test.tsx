import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { act, createElement, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tests for the centralized auth-listener island.
 *
 *   - auth:session-expired → queryClient.clear() (AC6); suppressed → no clear
 *   - cross-tab logout (storage newValue==null) → clear() (AC10); the /login
 *     redirect is the layout's job (driven by the reactive store), not AuthSync;
 *     suppressed → dispatch auth:session-expired (in-place recovery, AC19)
 *   - cross-tab account switch — DIFFERENT user (userId claim differs) →
 *     removeQueries(non-auth) + resetQueries(auth), NOT clear() (AC20)
 *   - cross-tab same-user silent refresh (userId equal, token string differs) →
 *     no-op (must not wipe the cache on every token rotation)
 *   - SAME-tab account switch (re-login as a different user without logout) →
 *     in-process notify → same removeQueries + resetQueries; same-user same-tab
 *     refresh → no-op
 *   - silent token refresh → invalidateQueries(auth, active) (AC11)
 *   - retry button → refetchQueries(auth) via single registerRetryCallback (AC9)
 */

// --- next/navigation -------------------------------------------------
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
}));

// --- inline-reauth suppression (module-level signal) -----------------
const { suppressed, releaseListeners } = vi.hoisted(() => ({ suppressed: { value: false }, releaseListeners: new Set<(owner: string | null) => void>() }));
vi.mock('./session-reauth-context', () => ({
  isReauthSuppressed: () => suppressed.value,
  subscribeEditorRelease: (listener: (owner: string | null) => void) => {
    releaseListeners.add(listener);
    return () => releaseListeners.delete(listener);
  },
}));

import { AuthSync } from './auth-sync';
import { notifyAuthTokenChange } from './auth-token-store';
import { ConnectionProvider, useConnection } from './connection-context';
import { mkAccessToken } from './test-utils/mocks';
import { notifyTokenRefreshed } from './token-refresh-notifier';
import { authKeys } from './use-auth';

let capturedRetry: (() => void) | null = null;
function RetryProbe() {
  const { retry } = useConnection();
  // Capture in an effect (not during render) so the connection retry — wired
  // by AuthSync's single registerRetryCallback — can be triggered from a test.
  useEffect(() => {
    capturedRetry = retry;
  }, [retry]);
  return null;
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
}

function renderSync(client: QueryClient) {
  return render(createElement(QueryClientProvider, { client }, createElement(ConnectionProvider, null, createElement(AuthSync), createElement(RetryProbe))));
}

function dispatchStorage(oldValue: string | null, newValue: string | null) {
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', oldValue, newValue }));
  });
}

function dispatchSessionExpired() {
  act(() => {
    window.dispatchEvent(new CustomEvent('auth:session-expired'));
  });
}

beforeEach(() => {
  push.mockReset();
  suppressed.value = false;
  capturedRetry = null;
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('AuthSync', () => {
  it('clears the whole cache on auth:session-expired (not suppressed)', () => {
    const client = makeClient();
    const clearSpy = vi.spyOn(client, 'clear');
    renderSync(client);

    dispatchSessionExpired();

    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT clear on auth:session-expired while inline-reauth is suppressed', () => {
    suppressed.value = true;
    const client = makeClient();
    const clearSpy = vi.spyOn(client, 'clear');
    renderSync(client);

    dispatchSessionExpired();

    expect(clearSpy).not.toHaveBeenCalled();
  });

  it('clears the whole cache on cross-tab logout; the redirect is the layout’s job', () => {
    const client = makeClient();
    const clearSpy = vi.spyOn(client, 'clear');
    renderSync(client);

    dispatchStorage('old-tok', null);

    expect(clearSpy).toHaveBeenCalledTimes(1);
    // AuthSync no longer pushes /login itself — the reactive store flips
    // hasToken→false and the (auth)/(admin) layout owns the (param-bearing)
    // redirect, so a second param-less push here would race it.
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ['a logout', mkAccessToken('user-a'), null],
    ['an account switch', mkAccessToken('user-a'), mkAccessToken('user-b')],
  ])('leaves the cache and the notice to the mounted editor on %s in another tab', (_label, oldValue, newValue) => {
    suppressed.value = true;
    const client = makeClient();
    client.setQueryData(['page', 'x'], { foo: 1 });
    const clearSpy = vi.spyOn(client, 'clear');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client);

    const onExpired = vi.fn();
    window.addEventListener('auth:session-expired', onExpired);
    dispatchStorage(oldValue, newValue);
    window.removeEventListener('auth:session-expired', onExpired);

    expect(onExpired).not.toHaveBeenCalled();
    expect(clearSpy).not.toHaveBeenCalled();
    expect(resetSpy).not.toHaveBeenCalled();
    expect(client.getQueryData(['page', 'x'])).toEqual({ foo: 1 });
    expect(push).not.toHaveBeenCalled();
  });

  describe('when the last editor goes away', () => {
    const release = (owner: string | null) => act(() => releaseListeners.forEach((listener) => listener(owner)));
    const seed = () => {
      const client = makeClient();
      client.setQueryData(authKeys.me(), { user: { id: 'user-a' } });
      client.setQueryData(['page', 'x'], { foo: 1 });
      return client;
    };

    it('keeps the cache while the editor account is still signed in', () => {
      localStorage.setItem('accessToken', mkAccessToken('user-a'));
      const client = seed();
      const resetSpy = vi.spyOn(client, 'resetQueries');
      renderSync(client);

      release('user-a');

      expect(resetSpy).not.toHaveBeenCalled();
      expect(client.getQueryData(['page', 'x'])).toEqual({ foo: 1 });
    });

    it('drops the old account and asks again when another one is signed in', () => {
      localStorage.setItem('accessToken', mkAccessToken('user-b'));
      const client = seed();
      const resetSpy = vi.spyOn(client, 'resetQueries');
      renderSync(client);

      release('user-a');

      expect(client.getQueryData(['page', 'x'])).toBeUndefined();
      expect(client.getQueryData(authKeys.me())).toBeUndefined();
      expect(resetSpy).toHaveBeenCalledWith({ queryKey: authKeys.me() });
    });

    it('clears everything when nobody is signed in', () => {
      const client = seed();
      renderSync(client);

      release('user-a');

      expect(client.getQueryData(['page', 'x'])).toBeUndefined();
      expect(client.getQueryData(authKeys.me())).toBeUndefined();
    });
  });

  it('removes non-auth cache and resets the auth query on a DIFFERENT-user account switch', () => {
    const client = makeClient();
    client.setQueryData(['page', 'x'], { foo: 1 }); // previous user's non-auth cache
    const clearSpy = vi.spyOn(client, 'clear');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client);

    dispatchStorage(mkAccessToken('user-a'), mkAccessToken('user-b'));

    expect(clearSpy).not.toHaveBeenCalled(); // clear()+refetch is a v5 no-op
    expect(client.getQueryData(['page', 'x'])).toBeUndefined(); // predicate dropped the previous user's cache
    expect(resetSpy).toHaveBeenCalledWith({ queryKey: authKeys.me() }); // auth query reset → refetch new user
    expect(push).not.toHaveBeenCalled();
  });

  it('ignores a same-user cross-tab silent refresh (userId equal, token string differs)', () => {
    const client = makeClient();
    client.setQueryData(['page', 'x'], { foo: 1 });
    const clearSpy = vi.spyOn(client, 'clear');
    const removeSpy = vi.spyOn(client, 'removeQueries');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client);

    // api-client writes a fresh JWT for the SAME user on /auth/refresh.
    dispatchStorage(mkAccessToken('user-a', 1), mkAccessToken('user-a', 2));

    expect(clearSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(resetSpy).not.toHaveBeenCalled();
    expect(client.getQueryData(['page', 'x'])).toEqual({ foo: 1 }); // cache survives a token rotation
    expect(push).not.toHaveBeenCalled();
  });

  it('does NOT open the inline modal on a same-user silent refresh while suppressed (editor not interrupted)', () => {
    suppressed.value = true;
    const client = makeClient();
    renderSync(client);

    let inlineFired = false;
    const onExpired = () => {
      inlineFired = true;
    };
    window.addEventListener('auth:session-expired', onExpired);
    dispatchStorage(mkAccessToken('user-a', 1), mkAccessToken('user-a', 2));
    window.removeEventListener('auth:session-expired', onExpired);

    expect(inlineFired).toBe(false); // same user → no spurious "session expired" modal over the editor
  });

  it('removes non-auth cache and resets the auth query on a SAME-TAB account switch (re-login as a different user, no logout)', () => {
    localStorage.setItem('accessToken', mkAccessToken('user-a'));
    const client = makeClient();
    client.setQueryData(['page', 'x'], { foo: 1 }); // previous user's non-auth cache
    const clearSpy = vi.spyOn(client, 'clear');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client); // AuthSync captures lastUserId = user-a

    // Authenticate as a different user in the same tab: storeTokens overwrites the
    // token in place (presence stays true) and notifies in-process — no storage
    // event fires in the writing tab.
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-b'));
      notifyAuthTokenChange();
    });

    expect(clearSpy).not.toHaveBeenCalled();
    expect(client.getQueryData(['page', 'x'])).toBeUndefined(); // previous user's cache dropped
    expect(resetSpy).toHaveBeenCalledWith({ queryKey: authKeys.me() });
  });

  it('ignores a same-tab silent refresh (same userId, new token string)', () => {
    localStorage.setItem('accessToken', mkAccessToken('user-a', 1));
    const client = makeClient();
    client.setQueryData(['page', 'x'], { foo: 1 });
    const removeSpy = vi.spyOn(client, 'removeQueries');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client);

    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-a', 2));
      notifyAuthTokenChange();
    });

    expect(removeSpy).not.toHaveBeenCalled();
    expect(resetSpy).not.toHaveBeenCalled();
    expect(client.getQueryData(['page', 'x'])).toEqual({ foo: 1 }); // survives a same-tab refresh
  });

  it('ignores cross-tab login (oldValue null) — leaves recovery to the reactive store', () => {
    const client = makeClient();
    const clearSpy = vi.spyOn(client, 'clear');
    const removeSpy = vi.spyOn(client, 'removeQueries');
    const resetSpy = vi.spyOn(client, 'resetQueries');
    renderSync(client);

    dispatchStorage(null, 'fresh-tok');

    expect(clearSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(resetSpy).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('invalidates the active auth query after a silent token refresh', () => {
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    renderSync(client);

    act(() => {
      notifyTokenRefreshed();
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: authKeys.me(), refetchType: 'active' });
  });

  it('refetches the auth query via the single registered retry callback', () => {
    const client = makeClient();
    const refetchSpy = vi.spyOn(client, 'refetchQueries');
    renderSync(client);

    act(() => {
      capturedRetry?.();
    });

    expect(refetchSpy).toHaveBeenCalledWith({ queryKey: authKeys.me() });
  });
});

describe('AuthSync: two-step verification setup required', () => {
  const assign = vi.fn();
  const original = window.location;
  const at = (pathname: string, search = '') => {
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, pathname, search, assign } });
  };
  const announce = () => act(() => void window.dispatchEvent(new CustomEvent('auth:two-factor-setup-required')));

  beforeEach(() => {
    assign.mockReset();
    renderSync(makeClient());
  });
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  });

  it('goes to the setup screen, carrying the current path and query', () => {
    at('/oauth/device', '?user_code=ABCD');
    announce();
    expect(assign).toHaveBeenCalledWith('/_two-factor-setup?continue=%2Foauth%2Fdevice%3Fuser_code%3DABCD');
  });

  it('goes to the sign-in method setup screen once asked to, and stays there', () => {
    const announceMethod = () => act(() => void window.dispatchEvent(new CustomEvent('auth:sign-in-method-setup-required')));
    at('/wiki', '?a=1');
    announceMethod();
    expect(assign).toHaveBeenCalledWith('/_sign-in-setup?continue=%2Fwiki%3Fa%3D1');

    assign.mockReset();
    at('/_sign-in-setup');
    announceMethod();
    at('/_edit');
    suppressed.value = true;
    announceMethod();
    expect(assign).not.toHaveBeenCalled();
  });

  it('stays on the setup screen, and leaves an open editor to its own dialog', () => {
    at('/_two-factor-setup', '?continue=%2Fpage');
    announce();
    at('/_edit');
    suppressed.value = true;
    announce();
    expect(assign).not.toHaveBeenCalled();
  });
});
