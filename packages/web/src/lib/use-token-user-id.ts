'use client';

import { useSyncExternalStore } from 'react';
import { getAccessToken } from './auth-token';
import { subscribeAuthTokenChange } from './auth-token-store';
import { readUserId } from './editor-reauth-account';

/** The token store reports a switch of accounts only from this tab; one from another tab reaches `storage` alone. */
function subscribe(listener: () => void): () => void {
  const unsubscribe = subscribeAuthTokenChange(listener);
  const onStorage = (e: StorageEvent) => {
    // `null` is a `localStorage.clear()`.
    if (e.key === 'accessToken' || e.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

/** userId of the stored access token, followed across same-tab and cross-tab writes. */
export function useTokenUserId(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => readUserId(getAccessToken()),
    () => null,
  );
}
