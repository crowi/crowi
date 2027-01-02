'use client';

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { getAccessToken } from './auth-token';
import { subscribeAuthTokenChange } from './auth-token-store';
import { useConnection } from './connection-context';
import { readUserId } from './editor-reauth-account';
import { SIGN_IN_SETUP_PATH, TWO_FACTOR_SETUP_PATH } from './login-redirect';
import { forgetOtherActorsRunningPageAccessOperations } from './page-access-running-operations';
import { isReauthSuppressed, subscribeEditorRelease } from './session-reauth-context';
import { subscribeTokenRefreshed } from './token-refresh-notifier';
import { authKeys } from './use-auth';

const ACCESS_KEY = 'accessToken';

/** userId of the access token currently in localStorage (null if absent). */
function currentUserId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return readUserId(localStorage.getItem(ACCESS_KEY));
  } catch {
    return null;
  }
}

const pendingResets = new WeakMap<QueryClient, { userId: string | null; done: Promise<void> }>();

/**
 * Drop the previous account's non-auth cache and ask `/auth/me` again. `clear()` +
 * `refetchQueries` is a v5 no-op when an observer is active (clear removes the
 * query first), so use removeQueries + resetQueries. Calls for an account that is
 * already being re-checked share the one run.
 */
export function resetAccountCache(queryClient: QueryClient, userId: string | null): Promise<void> {
  const pending = pendingResets.get(queryClient);
  if (pending && userId !== null && pending.userId === userId) return pending.done;
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== authKeys.all[0] });
  const entry = { userId, done: Promise.resolve() };
  pendingResets.set(queryClient, entry);
  entry.done = queryClient.resetQueries({ queryKey: authKeys.me() }).finally(() => {
    if (pendingResets.get(queryClient) === entry) pendingResets.delete(queryClient);
  });
  return entry.done;
}

/**
 * Centralizes every auth-state listener in ONE mounted island so the thin
 * `useAuth` wrapper (rendered in 15+ places) does not register them N times.
 * Mounted once inside `<Providers>` (under `ConnectionProvider` +
 * `QueryClientProvider`). Renders nothing.
 *
 * Logout-class events ("the previous session is gone") all converge on
 * `queryClient.clear()` — UNLESS an inline-reauth editor is mounted
 * (`isReauthSuppressed()`), in which case the cache (incl. the unsaved Y.Doc's
 * collab/presence tokens) is preserved and an in-place reauth modal is opened
 * instead (the editor's `SessionReauthProvider` listens for
 * `auth:session-expired`).
 */
export function AuthSync(): null {
  const queryClient = useQueryClient();
  const { registerRetryCallback } = useConnection();

  // Identity change → drop the previous user's non-auth cache and reset the auth
  // query so the active observer refetches /auth/me for the new user. While an
  // inline-reauth editor is mounted, recover in place instead (preserve the
  // unsaved buffer). Shared by the cross-tab (storage) and same-tab paths.
  const handleAccountSwitch = useCallback(() => {
    if (isReauthSuppressed()) {
      window.dispatchEvent(new CustomEvent('auth:session-expired'));
      return;
    }
    void resetAccountCache(queryClient, currentUserId());
  }, [queryClient]);

  // The editor kept the cache for its own account while mounted; once it is gone,
  // follow whoever is signed in now.
  useEffect(() => {
    return subscribeEditorRelease((owner) => {
      if (getAccessToken() === null) {
        queryClient.clear();
        return;
      }
      const userId = currentUserId();
      const cachedUserId = queryClient.getQueryData<{ user?: { id?: string } }>(authKeys.me())?.user?.id;
      if (userId === null || owner !== userId || cachedUserId !== userId) void resetAccountCache(queryClient, userId);
    });
  }, [queryClient]);

  // session-expired (refresh failed, dispatched by api-client.ts): wipe ALL
  // cache so a re-login as a different user can't read the previous user's
  // pages / notifications. The redirect itself is owned by the (auth)/(admin)
  // layout listeners. While an inline-reauth editor is mounted, do nothing —
  // the modal recovers in place and the cache (buffer tokens) must survive.
  useEffect(() => {
    const onSessionExpired = () => {
      if (isReauthSuppressed()) return;
      queryClient.clear();
    };
    window.addEventListener('auth:session-expired', onSessionExpired);
    return () => window.removeEventListener('auth:session-expired', onSessionExpired);
  }, [queryClient]);

  // The api refuses everything until something is set up (dispatched by api-client.ts). An open editor asks for it in
  // its own dialog, so as to keep the buffer; anywhere else the setup screen takes over and leads back.
  useEffect(() => {
    const onSetupRequired = (setupPath: string) => () => {
      const { pathname, search } = window.location;
      if (isReauthSuppressed() || pathname === setupPath) return;
      window.location.assign(`${setupPath}?continue=${encodeURIComponent(`${pathname}${search}`)}`);
    };
    const onTwoFactor = onSetupRequired(TWO_FACTOR_SETUP_PATH);
    const onSignInMethod = onSetupRequired(SIGN_IN_SETUP_PATH);
    window.addEventListener('auth:two-factor-setup-required', onTwoFactor);
    window.addEventListener('auth:sign-in-method-setup-required', onSignInMethod);
    return () => {
      window.removeEventListener('auth:two-factor-setup-required', onTwoFactor);
      window.removeEventListener('auth:sign-in-method-setup-required', onSignInMethod);
    };
  }, []);

  // Cross-tab token writes. `storage` fires only in OTHER tabs (never the
  // writer), so same-tab recovery is handled by the reactive token store.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== ACCESS_KEY) return;
      // A mounted editor compares the stored token with its own account itself
      // (`SessionReauthProvider`); the cache it is using stays as it is.
      if (isReauthSuppressed()) return;

      // (a) cross-tab logout: token removed elsewhere. Wipe ALL cache so a
      // re-login as a different user can't read the previous user's pages /
      // notifications. The redirect itself is owned by the (auth)/(admin)
      // layout guard, which the reactive store's presence flip (hasToken →
      // false) triggers — pushing here too would race it with a second,
      // param-less /login target.
      if (e.newValue == null) {
        queryClient.clear();
        forgetOtherActorsRunningPageAccessOperations(null);
        return;
      }

      // (b) cross-tab token VALUE change (different non-null token). This is
      // EITHER a genuine account switch (different user) OR — far more often — a
      // same-user silent refresh: api-client writes a fresh JWT on every
      // /auth/refresh, and other tabs see exactly oldValue!=newValue too. Only a
      // real user change should wipe the cache; treating a silent refresh as a
      // switch would nuke the cache and flash a spinner on every (hourly) token
      // rotation. Compare the `userId` claim to tell them apart.
      if (e.oldValue != null && e.oldValue !== e.newValue) {
        const prevUser = readUserId(e.oldValue);
        const nextUser = readUserId(e.newValue);
        // Same user, or an unclassifiable token (decode failed) → assume same:
        // do nothing. The reactive store keeps `enabled` true and the active
        // auth observer already holds the right user.
        if (prevUser == null || nextUser == null || prevUser === nextUser) return;
        // Genuinely different user: account switch.
        forgetOtherActorsRunningPageAccessOperations(nextUser);
        handleAccountSwitch();
        return;
      }

      // (c) cross-tab login / silent-refresh value bump (oldValue == null or
      // identical value): nothing to do — the reactive token store flips
      // `useAuth`'s `enabled`.
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queryClient, handleAccountSwitch]);

  // Same-tab account switch: a re-login as a DIFFERENT user WITHOUT logging out
  // first (e.g. visiting /login or an invite / activation / reset link while
  // already signed in, which has no authed-user guard) overwrites the access
  // token A → B in place. `storage` never fires in the writing tab and presence
  // stays `true`, so neither the storage handler above nor the reactive
  // `enabled` flip would refetch — the staleTime:Infinity ['auth','me'] would
  // keep serving the PREVIOUS user (and their non-auth cache survives). Subscribe
  // to the in-process token-change notify (fired by storeTokens / clearTokens)
  // and compare the userId claim to catch this.
  useEffect(() => {
    let lastUserId = currentUserId();
    // A sign-in as someone else after a reload or an expired session is only visible as who is signed in now.
    if (lastUserId) forgetOtherActorsRunningPageAccessOperations(lastUserId);
    return subscribeAuthTokenChange(() => {
      const prevUserId = lastUserId;
      const nextUserId = currentUserId();
      lastUserId = nextUserId;
      if (nextUserId) forgetOtherActorsRunningPageAccessOperations(nextUserId);
      // Only a real user change matters. login (null → user) and logout (user →
      // null) are handled by the `enabled` flip / logout() path; a silent
      // refresh keeps the same userId.
      if (prevUserId == null || nextUserId == null || prevUserId === nextUserId) return;
      handleAccountSwitch();
    });
  }, [handleAccountSwitch]);

  // Silent refresh succeeded (notifyTokenRefreshed): the auth query is active
  // (enabled:true) so invalidate refetches it — the disabled-stale filter
  // problem (which breaks invalidate for token-presence flips) doesn't apply.
  useEffect(() => {
    return subscribeTokenRefreshed(() => {
      void queryClient.invalidateQueries({ queryKey: authKeys.me(), refetchType: 'active' });
    });
  }, [queryClient]);

  // Connection "retry" button → refetch the auth query. Token is present and
  // the observer active in that context, so `refetchQueries` passes the
  // `!isDisabled()` filter. Registered ONCE here, not in the 15× useAuth.
  useEffect(() => {
    registerRetryCallback(() => {
      void queryClient.refetchQueries({ queryKey: authKeys.me() });
    });
  }, [registerRetryCallback, queryClient]);

  return null;
}
