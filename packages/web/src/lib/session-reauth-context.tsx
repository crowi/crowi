'use client';

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getAccessToken } from './auth-token';
import { allowEditorToken, getEditorOwner, isSetupReason, needsSignInSetup, readUserId, type ReauthReason, setEditorOwner } from './editor-reauth-account';
import { twoFactorKeys } from './two-factor-keys';

/**
 * Module-level layout-suppression signal.
 *
 * The `SessionReauthProvider` is mounted *inside* the `(auth)` layout's
 * `{children}` (it lives in the editor route), so the layout — an
 * ancestor — cannot read a React Context the editor provides. Yet the
 * layout is exactly where the redirect-on-unauth logic lives and must
 * be suppressed during inline reauth.
 *
 * A tiny external store bridges that gap without inverting the tree:
 * the provider flips the flag, the layout subscribes via
 * `useReauthSuppressed()` (`useSyncExternalStore`) and reads the live
 * value from event handlers via `isReauthSuppressed()`. Outside the
 * editor the flag is never set, so the layout redirects as before. This
 * is the decoupled, optional-subscription shape the plan called for —
 * realised as a store rather than a context because of the ancestor /
 * descendant direction.
 */
// The signal has two independent contributors, both of which must
// suppress the layout redirect:
//   - `registrations`: an editor with inline-reauth capability is
//     mounted. This is set on provider mount (BEFORE any session expiry)
//     so the layout's own `auth:session-expired` handler — which is
//     registered first, being an ancestor, and would otherwise win the
//     race — defers to the inline modal as soon as the editor exists.
//   - `pending`: the modal is actually open. Used so the redirect
//     *effect* (the `!isAuthenticated` route) also holds off.
// The layout suppresses whenever either is active.
const registrations = new Set<object>();
let pending = false;
const listeners = new Set<() => void>();
const releaseListeners = new Set<(owner: string | null) => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function reauthSuppressed(): boolean {
  return registrations.size > 0 || pending;
}

function register(registration: object, owner: string | null): void {
  // The first editor names the owner; it stays until the last one is gone.
  if (registrations.size === 0) setEditorOwner(owner);
  registrations.add(registration);
}

function unregister(registration: object): void {
  registrations.delete(registration);
  // Clear any lingering `pending` so a stray `true` can't outlive the provider.
  pending = false;
  if (registrations.size === 0) {
    const released = getEditorOwner() ?? null;
    setEditorOwner(undefined);
    // Before `emit`, so the auth cache is already being re-checked when the next editor looks at it.
    for (const listener of releaseListeners) listener(released);
  }
  emit();
}

function setReauthPending(next: boolean): void {
  if (pending === next) return;
  pending = next;
  emit();
}

/** Non-reactive read for event handlers that run outside React. */
export function isReauthSuppressed(): boolean {
  return reauthSuppressed();
}

/**
 * Whether the `(auth)` layout should suppress its unauth redirect: true
 * while an editor reauth provider is mounted or its modal is open.
 * Returns `false` everywhere else.
 */
export function useReauthSuppressed(): boolean {
  return useSyncExternalStore(subscribe, reauthSuppressed, () => false);
}

/** Whether an editor is registered. A new editor waits until the previous one is gone. */
export function useEditorRegistered(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => registrations.size > 0,
    () => false,
  );
}

/** Called with the released owner when the last editor goes away. */
export function subscribeEditorRelease(listener: (owner: string | null) => void): () => void {
  releaseListeners.add(listener);
  return () => {
    releaseListeners.delete(listener);
  };
}

/**
 * Editor-scoped inline re-authentication.
 *
 * The collab editor keeps the in-progress document in a Y.Doc /
 * CodeMirror buffer that is lost the moment the editor unmounts. When
 * the JWT session expires, the `(auth)` shell would normally redirect
 * to `/login` and throw that buffer away. This context lets the editor
 * keep the buffer mounted and re-authenticate in place instead.
 *
 * Detection is single-sourced through the `auth:session-expired`
 * CustomEvent. An expired access token is refreshed transparently through
 * `api-client.ts`'s single-flight `/auth/refresh` (silent recovery, no
 * modal). The event fires when that session cannot be recovered, and also
 * when `allowEditorToken` refuses a token that is missing or is not the
 * editor owner's, which needs no failed refresh. This provider listens for
 * that one event, so there is no per-endpoint 401 handling, and repeated
 * events cannot double-open the modal (one boolean state).
 *
 * The provider also raises a module-level suppression signal (see
 * `useReauthSuppressed` / `isReauthSuppressed`) that the `(auth)` layout
 * — an *ancestor* of this provider — reads to skip its redirect while an
 * inline-reauth editor is mounted. Outside the editor the signal is
 * never raised, so the layout redirects as before. The in-tree consumer
 * (the modal) reads the React Context via `useSessionReauthRequired()`.
 */

interface SessionReauthContextValue {
  /** `true` while the inline reauth modal should be shown (redirect suppressed). */
  isReauthing: boolean;
  /** Email of the user who opened the editor. Pre-fills the modal's email field; `''` when unavailable. */
  reauthEmail: string;
  /** The account that opened the editor, the only one that may continue it. `null` when it could not be confirmed. */
  expectedUserId: string | null;
  /** Why the modal is open. */
  reauthReason: ReauthReason;
  /** Whether the account that opened the editor was an administrator then. */
  currentUserIsAdmin: boolean;
  /**
   * Called by the modal after a successful login (this tab) — clears
   * `isReauthing` and refetches the short-lived collab + presence tokens
   * so both WebSockets reconnect with fresh credentials.
   */
  resolveReauth: () => void;
}

const SessionReauthContext = createContext<SessionReauthContextValue | null>(null);

/**
 * Hook for the modal — throws outside the provider because the
 * modal is only ever rendered as a child of `SessionReauthProvider`.
 */
export function useSessionReauthRequired(): SessionReauthContextValue {
  const ctx = useContext(SessionReauthContext);
  if (!ctx) throw new Error('useSessionReauthRequired must be used within a SessionReauthProvider');
  return ctx;
}

export function SessionReauthProvider({
  pageId,
  currentUserId,
  currentEmail,
  currentUserIsAdmin = false,
  onRegistered,
  children,
}: {
  /** The page being edited — scopes which token queries to refetch on recovery. `null` when no page is open. */
  pageId: string | null;
  /** The confirmed account opening the editor. Read once: later changes of the sign-in state don't move it. */
  currentUserId: string | null;
  /** That user's email, read once, shown in the modal when the session drops. */
  currentEmail: string | null | undefined;
  /** Whether that account is an administrator, read once. */
  currentUserIsAdmin?: boolean;
  onRegistered?: () => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [owner] = useState(currentUserId);
  const [email] = useState(currentEmail ?? '');
  const [isAdmin] = useState(currentUserIsAdmin);
  const [isReauthing, setIsReauthingState] = useState(owner === null);
  const [reauthReason, setReauthReason] = useState<ReauthReason>(owner === null ? 'account-unknown' : 'expired');

  // Mirror of `isReauthing` for the window listeners to read without
  // re-subscribing on every state flip.
  const isReauthingRef = useRef(isReauthing);
  const reasonRef = useRef(reauthReason);
  // The dialog has asked for something to be set up since it opened, whatever it asks for now.
  const askedForSetupRef = useRef(false);

  // Keep the local React state and the module-level layout signal in
  // lock-step so the modal (in-tree) and the (auth) layout (ancestor)
  // see the same value.
  const setIsReauthing = useCallback((next: boolean) => {
    isReauthingRef.current = next;
    setIsReauthingState(next);
    setReauthPending(next);
  }, []);

  const openReauth = useCallback(
    (reason: ReauthReason) => {
      const wasOpen = isReauthingRef.current;
      // A setup notice adds nothing to an open dialog, and a plain expiry notice must not hide an account problem.
      if (wasOpen && isSetupReason(reason)) return;
      if (!(wasOpen && reason === 'expired' && !isSetupReason(reasonRef.current))) {
        reasonRef.current = reason;
        setReauthReason(reason);
      }
      if (isSetupReason(reason)) askedForSetupRef.current = true;
      setIsReauthing(true);
    },
    [setIsReauthing],
  );

  /**
   * Force a reconnect of the collab + presence WebSockets after fresh
   * tokens land. The token values themselves may be byte-identical to
   * what react-query already cached (same pageId, server may re-issue
   * an equivalent token), so a plain `refetch` could dedupe into a
   * no-op that never re-runs the connection effects. `invalidateQueries`
   * with `refetchType: 'active'` guarantees the mounted observers
   * refetch, and the resulting query-data change re-runs
   * `useYjsToken` / `usePresenceToken`'s consumers (provider rebuild,
   * presence reconnect).
   */
  const refetchTokens = useCallback(() => {
    if (pageId === null) return;
    void queryClient.invalidateQueries({ queryKey: ['yjsToken', pageId], refetchType: 'active' });
    void queryClient.invalidateQueries({ queryKey: ['presenceToken', pageId], refetchType: 'active' });
  }, [queryClient, pageId]);

  const resolveReauth = useCallback(() => {
    // Another tab may have written someone else's token since the sign-in succeeded.
    const token = getAccessToken();
    if (!allowEditorToken(token)) return;
    // The owner's new session may still have to set up a sign-in method: ask for that instead of closing.
    if (needsSignInSetup(token)) {
      reasonRef.current = 'sign-in-method-setup';
      setReauthReason('sign-in-method-setup');
      askedForSetupRef.current = true;
      return;
    }
    setIsReauthing(false);
    refetchTokens();
    // The notifications socket has been refused a token too while setup was pending.
    if (askedForSetupRef.current) void queryClient.invalidateQueries({ queryKey: ['notificationsToken'], refetchType: 'active' });
    askedForSetupRef.current = false;
  }, [queryClient, refetchTokens, setIsReauthing]);

  // Detection: ride the shared refresh-failure / refused-token signal.
  useLayoutEffect(() => {
    const handleSessionExpired = (event: Event) => {
      const detail = (event as CustomEvent<{ reason?: ReauthReason } | null>).detail;
      openReauth(detail?.reason ?? 'expired');
    };
    const handleSetupRequired = () => openReauth('two-factor-setup');
    const handleSignInSetupRequired = () => openReauth('sign-in-method-setup');
    window.addEventListener('auth:session-expired', handleSessionExpired);
    window.addEventListener('auth:two-factor-setup-required', handleSetupRequired);
    window.addEventListener('auth:sign-in-method-setup-required', handleSignInSetupRequired);
    return () => {
      window.removeEventListener('auth:session-expired', handleSessionExpired);
      window.removeEventListener('auth:two-factor-setup-required', handleSetupRequired);
      window.removeEventListener('auth:sign-in-method-setup-required', handleSignInSetupRequired);
    };
  }, [openReauth]);

  // Multi-tab: `storage` only fires in *other* tabs. The stored value is read
  // afresh, since a late event may carry a token that has been replaced since.
  useLayoutEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key !== 'accessToken') return;
      const token = getAccessToken();
      if (owner === null) {
        openReauth('account-unknown');
        return;
      }
      if (token === null) {
        // A logout elsewhere: an open modal stays; a closed one opens at the next request that needs a session.
        if (isReauthingRef.current) {
          reasonRef.current = 'expired';
          setReauthReason('expired');
        }
        return;
      }
      const userId = readUserId(token);
      if (userId !== owner) {
        openReauth(userId === null ? 'account-unknown' : 'account-changed');
      } else if (isReauthingRef.current) {
        // A new session of this account need not have set two-step verification up: the dialog decides from the status.
        // `resolveReauth` keeps the dialog for a session that still has to set up a sign-in method.
        if (reasonRef.current === 'two-factor-setup' && !needsSignInSetup(token)) void queryClient.invalidateQueries({ queryKey: twoFactorKeys.status() });
        else resolveReauth();
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [owner, openReauth, queryClient, resolveReauth]);

  // Register so the (auth) layout defers its redirect to the modal and the
  // send checks know whose editor this is. Children mount only afterwards.
  const [registration] = useState(() => ({}));
  const hasRegisteredRef = useRef(false);
  const onRegisteredRef = useRef(onRegistered);
  useLayoutEffect(() => {
    onRegisteredRef.current = onRegistered;
  });
  useLayoutEffect(() => {
    // The token may have changed between the entry check and this mount; the caller then checks again.
    if (!hasRegisteredRef.current && owner !== null && readUserId(getAccessToken()) !== owner) return;
    hasRegisteredRef.current = true;
    register(registration, owner);
    if (owner === null) setReauthPending(true);
    onRegisteredRef.current?.();
    emit();
    return () => unregister(registration);
  }, [registration, owner]);
  const registered = useSyncExternalStore(
    subscribe,
    () => registrations.has(registration),
    () => false,
  );

  const value = useMemo<SessionReauthContextValue>(
    () => ({ isReauthing, reauthEmail: email, expectedUserId: owner, reauthReason, currentUserIsAdmin: isAdmin, resolveReauth }),
    [isReauthing, email, owner, reauthReason, isAdmin, resolveReauth],
  );

  return <SessionReauthContext.Provider value={value}>{registered ? children : null}</SessionReauthContext.Provider>;
}
