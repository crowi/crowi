import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook, render, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren } from 'react';

/**
 * Tests for the React-Query-backed `useAuth` thin wrapper.
 *
 * Covers the spec truth table + the user-observable fixes:
 *   - token absent → enabled:false, isLoading:false, no /auth/me (AC3 / AC8)
 *   - token present → optimistically authed while fetching (AC13), then user
 *   - single shared fetch across multiple consumers (AC2)
 *   - 401 → clearTokens, deauth, no retry (AC7)
 *   - transient 5xx → stays authed + retains the previous user (AC14)
 *   - logout → server logout + clearTokens + queryClient.clear() + /login (AC5)
 *
 * `./api-client` is mocked so /auth/me + /auth/logout hit our fakes; the real
 * `auth-token` / `auth-token-store` drive the reactive presence gate.
 */

// --- next/navigation -------------------------------------------------
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
}));

// --- api client ------------------------------------------------------
const { meGet, logoutPost } = vi.hoisted(() => ({ meGet: vi.fn(), logoutPost: vi.fn() }));
// One case runs the real client (refresh and all) against a stubbed `fetch`.
const { useRealClient } = vi.hoisted(() => ({ useRealClient: { value: false } }));
vi.mock('./api-client', async (importActual) => {
  const actual = await importActual<typeof import('./api-client')>();
  return {
    apiClient: {
      auth: {
        me: { $get: () => (useRealClient.value ? actual.apiClient.auth.me.$get() : meGet()) },
        logout: { $post: logoutPost },
      },
    },
  };
});

import { useAuth } from './use-auth';
import { setEditorOwner } from './editor-reauth-account';
import { makeApiResponse, mkAccessToken } from './test-utils/mocks';

interface UserShape {
  id: string;
  username: string;
  email: string;
  name: string;
  status: number;
  admin?: boolean;
  createdAt: string;
}

function mkUser(over?: Partial<UserShape>): UserShape {
  return { id: 'u1', username: 'alice', email: 'a@example.com', name: 'Alice', status: 1, admin: false, createdAt: '2024-01-01T00:00:00Z', ...over };
}

function makeClient(): QueryClient {
  // gcTime non-zero so a cache entry survives long enough for assertions;
  // retry:false mirrors the hook so a failed fetch settles immediately.
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
}

function wrapperFor(client: QueryClient) {
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client }, children);
  }
  return Wrapper;
}

beforeEach(() => {
  push.mockReset();
  meGet.mockReset();
  logoutPost.mockReset();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  setEditorOwner(undefined);
  useRealClient.value = false;
  vi.unstubAllGlobals();
});

describe('useAuth', () => {
  it('stays idle and unauthenticated with no token (no /auth/me)', () => {
    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });

    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.user).toBeNull();
    expect(meGet).not.toHaveBeenCalled();
  });

  it('is optimistically authenticated while /auth/me is in flight, then resolves the user', async () => {
    localStorage.setItem('accessToken', 'tok');
    meGet.mockResolvedValue(makeApiResponse(200, { user: mkUser() }));

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });

    // Authed immediately on hasToken — no full-screen "logged out" flash.
    expect(result.current.isAuthenticated).toBe(true);

    await waitFor(() => expect(result.current.user).toEqual(mkUser()));
    expect(result.current.isLoading).toBe(false);
    expect(meGet).toHaveBeenCalledTimes(1);
  });

  it('shares one /auth/me fetch across multiple consumers', async () => {
    localStorage.setItem('accessToken', 'tok');
    meGet.mockResolvedValue(makeApiResponse(200, { user: mkUser() }));

    function Double() {
      useAuth();
      useAuth();
      return null;
    }
    const client = makeClient();
    render(createElement(QueryClientProvider, { client }, createElement(Double)));

    await waitFor(() => expect(meGet).toHaveBeenCalledTimes(1));
  });

  it('on 401 clears tokens, deauthenticates, and does not retry', async () => {
    localStorage.setItem('accessToken', 'tok');
    meGet.mockResolvedValue(makeApiResponse(401, {}));

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });

    await waitFor(() => expect(result.current.isAuthenticated).toBe(false));
    expect(result.current.user).toBeNull();
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(meGet).toHaveBeenCalledTimes(1); // retry:false
  });

  it('keeps the authed user on a transient 5xx (no clearTokens, data retained)', async () => {
    localStorage.setItem('accessToken', 'tok');
    meGet.mockResolvedValueOnce(makeApiResponse(200, { user: mkUser() }));

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.user).toEqual(mkUser()));

    // A later refetch hits a 5xx blip.
    meGet.mockResolvedValue(makeApiResponse(503, {}));
    await act(async () => {
      await result.current.refetch();
    });

    expect(result.current.isAuthenticated).toBe(true); // hasToken still true
    expect(result.current.user).toEqual(mkUser()); // error reducer retained data
    expect(localStorage.getItem('accessToken')).toBe('tok'); // not cleared
  });

  it('logout server-logs-out, clears tokens + ALL cache, and redirects to /login', async () => {
    localStorage.setItem('accessToken', 'tok');
    localStorage.setItem('refreshToken', 'rtok');
    meGet.mockResolvedValue(makeApiResponse(200, { user: mkUser() }));
    logoutPost.mockResolvedValue(makeApiResponse(200, { message: 'ok' }));

    const client = makeClient();
    // Seed a previous-user cache entry that must NOT survive logout.
    client.setQueryData(['page', 'x'], { foo: 1 });

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.user).toEqual(mkUser()));

    await act(async () => {
      await result.current.logout();
    });

    expect(logoutPost).toHaveBeenCalledWith({ json: { refreshToken: 'rtok' } });
    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(client.getQueryData(['page', 'x'])).toBeUndefined(); // cross-user leak prevented
    expect(push).toHaveBeenCalledWith('/login');
    expect(result.current.isAuthenticated).toBe(false);
  });
});

describe('useAuth around an editor', () => {
  const storeSession = (user: string) => {
    localStorage.setItem('accessToken', mkAccessToken(user));
    localStorage.setItem('refreshToken', mkAccessToken(user, 2));
  };
  const storedPair = () => [localStorage.getItem('accessToken'), localStorage.getItem('refreshToken')];
  const signedIn = async () => {
    meGet.mockResolvedValue(makeApiResponse(200, { user: mkUser({ id: 'user-a' }) }));
    const view = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(view.result.current.user).not.toBeNull());
    return view;
  };

  it('neither sends nor clears a logout while another account is stored', async () => {
    storeSession('user-a');
    const { result } = await signedIn();
    setEditorOwner('user-a');
    storeSession('user-b');
    const theirs = storedPair();

    await act(() => result.current.logout());

    expect(logoutPost).not.toHaveBeenCalled();
    expect(storedPair()).toEqual(theirs);
    expect(push).not.toHaveBeenCalled();
  });

  it('logs the editor account out as usual', async () => {
    storeSession('user-a');
    const { result } = await signedIn();
    setEditorOwner('user-a');
    logoutPost.mockResolvedValue(makeApiResponse(200, { message: 'ok' }));

    await act(() => result.current.logout());

    expect(storedPair()).toEqual([null, null]);
    expect(push).toHaveBeenCalledWith('/login');
  });

  it('keeps a session written while the logout was out', async () => {
    storeSession('user-a');
    const { result } = await signedIn();
    setEditorOwner('user-a');
    logoutPost.mockImplementation(async () => {
      storeSession('user-b');
      return makeApiResponse(200, { message: 'ok' });
    });

    await act(() => result.current.logout());

    expect(storedPair()[0]).toBe(mkAccessToken('user-b'));
    expect(push).not.toHaveBeenCalled();
  });

  it('keeps the stored pair on a 401 from /auth/me inside an editor', async () => {
    storeSession('user-b');
    setEditorOwner('user-a');
    meGet.mockResolvedValue(makeApiResponse(401, {}));
    const theirs = storedPair();

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });

    await waitFor(() => expect(result.current.isVerificationError).toBe(true));
    expect(storedPair()).toEqual(theirs);
  });

  it.each([
    ['succeeds', 200],
    ['fails', 401],
  ])('keeps the other account when a refresh that %s answers after the editor was discarded', async (_label, status) => {
    useRealClient.value = true;
    storeSession('user-a');
    setEditorOwner('user-a');
    const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
    let release!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let meStatus = 401;
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes('/auth/refresh')) return refresh;
      return json(meStatus, meStatus === 200 ? { user: mkUser({ id: 'user-b' }) } : {});
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useAuth(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    storeSession('user-b');
    const theirs = storedPair();
    // Discard: the editor unregisters without touching the other session.
    setEditorOwner(undefined);
    await act(async () => {
      release(json(status, { accessToken: mkAccessToken('user-a', 3), refreshToken: mkAccessToken('user-a', 4), expiresIn: 3600 }));
    });

    await waitFor(() => expect(result.current.isVerificationError).toBe(true));
    expect(storedPair()).toEqual(theirs);

    meStatus = 200;
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.user?.id).toBe('user-b'));
  });
});
