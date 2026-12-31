'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useCallback, useSyncExternalStore } from 'react';
import { apiClient } from './api-client';
import { forgetOtherActorsRunningPageAccessOperations } from './page-access-running-operations';
import { clearTokens, getAccessToken, getRefreshToken } from './auth-token';
import { useHasAccessToken } from './auth-token-store';
import { getConnectionErrorHandlers } from './connection-error-ref';
import { allowEditorToken, getEditorOwner, mayClearEditorTokens, readUserId } from './editor-reauth-account';
import { isServerErrorStatus } from './is-network-error';
import * as m from '@paraglide/messages.js';

interface User {
  id: string;
  username: string;
  email?: string;
  name: string;
  image?: string;
  status: number;
  admin?: boolean;
  createdAt: string;
}

interface MeResponse {
  user: User;
  signInSetupRequired?: true;
}

/**
 * Query-key factory for the auth resource. The `['auth']` root never collides
 * with admin's `['admin','auth']`.
 */
export const authKeys = {
  all: ['auth'] as const,
  me: () => [...authKeys.all, 'me'] as const,
} as const;

/**
 * queryFn for `['auth','me']`. Runs OUTSIDE the React tree (no hooks), so the
 * connection handlers come from the module-level ref
 * (`connection-error-ref.ts`) that `ConnectionErrorBridge` keeps pointed at the
 * live `ConnectionProvider`.
 *
 * Returns the WHOLE `{ user }` body (not the bare `data.user`) so the query's
 * `data === { user }` and `useAuth().user = data?.user`. Status policy:
 *   - 200 → `setConnected()`, return body
 *   - 5xx → `setServerError()`, throw WITHOUT clearing tokens (transient: the
 *     error reducer retains the previous `data`, and `isAuthenticated=hasToken`
 *     stays true, so the authed header doesn't drop to "logged out")
 *   - network → just throw; the global `QueryCache.onError` (providers.tsx)
 *     classifies + surfaces it via `setNetworkError`. Calling it here too would
 *     double-fire it and double-step the connection retry counter.
 *   - 401 → `clearTokens()` (presence → false → redirect guard fires), throw.
 *     `retry: false` keeps this from racing the api-client refresh interceptor
 *     that already handled the 401.
 *
 * Raw `.json()` parse is intentional until P0-2 introduces `parseApiResponse`;
 * kept thin so it can be swapped later.
 */
async function fetchMe(): Promise<MeResponse> {
  const handlers = getConnectionErrorHandlers();

  // A network outage / timeout rejects here. Don't classify it locally — the
  // global QueryCache.onError already calls setNetworkError for network errors,
  // so doing it here too would double-fire it (and double-step the connection
  // retry counter). Let it propagate to onError.
  const startedInEditor = getEditorOwner() !== undefined;
  const res = await apiClient.auth.me.$get();

  if (res.ok) {
    try {
      const data = await res.json();
      handlers?.setConnected();
      return data;
    } catch (error) {
      // 200 with an unparseable body: surface a server error and keep tokens
      // (this is not an auth failure). onError can't classify this status-less
      // throw, so this local call is the only signal.
      handlers?.setServerError(m['connection.auth_response_unreadable']());
      throw error;
    }
  }

  if (isServerErrorStatus(res.status)) {
    handlers?.setServerError(m['connection.server_error_status']({ status: res.status }));
    throw new Error(`Server error (${res.status})`);
  }

  // 401 / auth failure — drop tokens. The reactive store notify flips
  // `hasToken` to false so `isAuthenticated`/`user` go false/null at once.
  // Around an editor, the api client owns both the notice and the clearing: the
  // stored pair may be someone else's by now.
  if (!startedInEditor && getEditorOwner() === undefined) clearTokens();
  throw new Error(`Authentication failed (${res.status})`);
}

// Hydration gate. Returns false during SSR + the FIRST client (hydration)
// render, then true — driven by useSyncExternalStore's server/client snapshot
// transition, so it needs no setState-in-effect (which trips
// react-hooks/set-state-in-effect and causes a cascading render).
const subscribeHydration = () => () => {};
const getHydratedClient = () => true;
const getHydratedServer = () => false;
function useHydrated(): boolean {
  return useSyncExternalStore(subscribeHydration, getHydratedClient, getHydratedServer);
}

/**
 * Thin wrapper over the `['auth','me']` React Query singleton. Every consumer
 * (15+ mount sites) shares one in-flight `/auth/me` and one cache entry, so
 * there is no duplicate fetch and no layout/child mismatch.
 *
 * `hasToken` (reactive access-token presence) is the SINGLE authority for "is
 * the client authenticated"; `isAuthenticated` / `user` are gated by it so a
 * 401 that retains stale `data` can never read back as authenticated, and a
 * transient 5xx that keeps the token stays authed. See the spec truth table.
 */
export function useAuth() {
  const router = useRouter();
  const queryClient = useQueryClient();
  // Subscribe to token presence FIRST and unconditionally (Rules of Hooks).
  // Calling it behind `&&` would short-circuit under SSR and make the hook
  // call conditional.
  const hasToken = useHasAccessToken();

  // During SSR + the first client (hydration) render, `useHasAccessToken`
  // returns the server snapshot (false) before useSyncExternalStore corrects to
  // the real localStorage value. Seed "loading" for that window so a logged-in
  // user reloading an (auth) page isn't momentarily seen as unauthenticated
  // (hasToken=false + isLoading=false) and bounced to /login by the layout
  // redirect guard. After hydration, `hasToken` is authoritative.
  const hydrated = useHydrated();

  const query = useQuery({
    queryKey: authKeys.me(),
    queryFn: fetchMe,
    enabled: hasToken,
    // No auto-refetch on focus / remount / reconnect — kills loading flicker.
    // Recovery is driven by the reactive `enabled` flip and AuthSync.
    staleTime: Infinity,
    gcTime: Infinity,
    // 401 is handled by the api-client refresh interceptor; retrying here races it.
    retry: false,
    // No `placeholderData` on purpose: on a stable key a 5xx produces
    // `status:'error'` (not `pending`) with `data` retained, so placeholderData
    // is inert. 5xx resilience comes from `hasToken` + the error reducer.
  });

  const logout = useCallback(async () => {
    const owner = getEditorOwner();
    const refreshToken = getRefreshToken();
    if (owner !== undefined) {
      const stored = [refreshToken, getAccessToken()].filter((token) => token !== null);
      if (!(stored.length > 0 ? stored : [null]).every((token) => allowEditorToken(token))) return;
    }
    try {
      await apiClient.auth.logout.$post({ json: refreshToken ? { refreshToken } : {} });
    } catch {
      // Non-fatal — local cleanup happens regardless.
    }
    const remaining = [getAccessToken(), getRefreshToken()].filter((token) => token !== null);
    if (owner !== undefined && remaining.length > 0 && !mayClearEditorTokens(owner)) {
      // Someone else signed in while the request was out: keep their session and ask for the owner again.
      const foreign = remaining.find((token) => readUserId(token) !== owner);
      if (foreign !== undefined) allowEditorToken(foreign);
      return;
    }
    if (owner === undefined || remaining.length > 0) clearTokens(); // reactive notify → `enabled` false
    forgetOtherActorsRunningPageAccessOperations(null); // the paths the user managed are not left for the next one
    queryClient.clear(); // wipe ALL cache so the next user can't see the previous user's pages/notifications
    router.push('/login');
  }, [router, queryClient]);

  const refetch = useCallback(() => queryClient.refetchQueries({ queryKey: authKeys.me() }), [queryClient]);

  return {
    // `hasToken` gate is load-bearing: never read RETAINED stale `data` once
    // the token is gone (401 / logout / cross-tab logout).
    user: hasToken ? (query.data?.user ?? null) : null,
    // v5 `isLoading = isPending && isFetching`; `enabled:false` ⇒ idle ⇒ false.
    // `!hydrated` keeps it true through the hydration window (see above) so the
    // redirect guard doesn't fire before token presence resolves.
    isLoading: !hydrated || query.isLoading,
    isAuthenticated: hasToken,
    /** The session may only set up a sign-in method until it has one. */
    signInSetupRequired: hasToken && query.data?.signInSetupRequired === true,
    /** `/auth/me` is in flight / has failed: what an editor needs to know before it pins the account. */
    isVerifying: query.isFetching,
    isVerificationError: query.isError,
    logout,
    refetch,
  };
}
