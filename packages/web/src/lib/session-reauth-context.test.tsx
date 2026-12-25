import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, StrictMode } from 'react';
import { render, cleanup, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * Tests for the editor inline session-reauth flow:
 *
 *   - silent refresh → no modal (the `auth:session-expired` event is the
 *     ONLY trigger; a successful silent refresh never dispatches it)
 *   - failed refresh → exactly one modal, redirect suppressed
 *   - successful reauth → modal closes + token queries are invalidated
 *     (collab + presence reconnect) WITHOUT unmounting the editor child
 *   - multi-tab → a `storage` access-token write closes the modal +
 *     refetches tokens here
 *   - discard → wipes tokens + navigates to /login
 *
 * `loginWithPassword` and `auth-token` are mocked so the test never hits
 * the network and we can assert on the persistence side effects.
 */

// --- next/navigation -------------------------------------------------
const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
}));

// --- shared login + token helpers ------------------------------------
const { loginWithPassword, clearTokens } = vi.hoisted(() => ({
  loginWithPassword: vi.fn(),
  clearTokens: vi.fn(),
}));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword }));
vi.mock('@/lib/auth-token', async (importActual) => ({ ...(await importActual<typeof import('@/lib/auth-token')>()), clearTokens }));

import * as m from '@paraglide/messages.js';
import { getEditorOwner } from './editor-reauth-account';
import { SessionReauthProvider, useReauthSuppressed, useSessionReauthRequired, isReauthSuppressed } from './session-reauth-context';
import { mkAccessToken, mkToken } from './test-utils/mocks';
import { SessionReauthModal } from '@/components/editor/session-reauth-modal';

// A spy on the real QueryClient so we can assert the token queries get
// invalidated with `refetchType: 'active'` (the reconnect trigger).
let invalidateSpy: ReturnType<typeof vi.fn>;

type HarnessProps = { email?: string | null; userId?: string | null };

function Harness({ email = 'editor@example.com', userId = 'user-a' }: HarnessProps) {
  return (
    <SessionReauthProvider pageId="page-1" currentUserId={userId} currentEmail={email}>
      {/* Sentinel standing in for the live editor (Y.Doc / CodeMirror).
          It must stay mounted across the whole reauth round-trip. */}
      <div data-testid="editor-sentinel">editor</div>
      <SuppressionProbe />
      <SessionReauthModal />
    </SessionReauthProvider>
  );
}

function SuppressionProbe() {
  const suppressed = useReauthSuppressed();
  return <div data-testid="suppressed">{String(suppressed)}</div>;
}

function renderHarness(props?: HarnessProps, { strict = false } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidateSpy = vi.fn().mockResolvedValue(undefined);
  queryClient.invalidateQueries = invalidateSpy as unknown as typeof queryClient.invalidateQueries;
  const tree = (next?: HarnessProps) => (
    <QueryClientProvider client={queryClient}>
      <Harness {...next} />
    </QueryClientProvider>
  );
  const view = render(strict ? <StrictMode>{tree(props)}</StrictMode> : tree(props));
  return { ...view, rerenderWith: (next: HarnessProps) => view.rerender(tree(next)) };
}

function storeSession(accessUser: string, refreshUser = accessUser) {
  localStorage.setItem('accessToken', mkAccessToken(accessUser));
  localStorage.setItem('refreshToken', mkAccessToken(refreshUser));
}

/** Another tab writes the access token (or removes it) and this tab hears of it. */
function otherTabWrites(token: string | null) {
  act(() => {
    if (token === null) localStorage.removeItem('accessToken');
    else localStorage.setItem('accessToken', token);
    window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', newValue: token }));
  });
}

function dispatchSessionExpired() {
  act(() => {
    window.dispatchEvent(new CustomEvent('auth:session-expired'));
  });
}

beforeEach(() => {
  push.mockReset();
  loginWithPassword.mockReset();
  clearTokens.mockReset();
  storeSession('user-a');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('SessionReauthProvider + SessionReauthModal', () => {
  it('keeps the modal closed until a session-expired event (silent refresh path)', () => {
    renderHarness();
    // No event yet → no modal. A silent refresh succeeds without ever
    // dispatching `auth:session-expired`, so this models the silent path.
    expect(screen.queryByText(m['edit.reauth_title']())).toBeNull();
    expect(screen.getByTestId('editor-sentinel')).toBeDefined();
  });

  it('suppresses the layout redirect as soon as the provider mounts (before any expiry)', () => {
    renderHarness();
    // The module-level signal is raised on mount so the (auth) layout —
    // an ancestor whose event listener runs first — defers to the modal.
    expect(isReauthSuppressed()).toBe(true);
    expect(screen.getByTestId('suppressed').textContent).toBe('true');
  });

  it('opens exactly one modal on a failed-refresh event and keeps the editor mounted', () => {
    renderHarness();
    dispatchSessionExpired();
    // A second event (e.g. presence + collab 401 both surfacing) must
    // not stack a second modal — single boolean state.
    dispatchSessionExpired();

    expect(screen.getAllByText(m['edit.reauth_title']())).toHaveLength(1);
    // The editor child is never unmounted → Y.Doc / buffer preserved.
    expect(screen.getByTestId('editor-sentinel')).toBeDefined();
  });

  it('pre-fills the email captured before clearTokens dropped the user', () => {
    renderHarness({ email: 'editor@example.com' });
    dispatchSessionExpired();
    const emailInput = screen.getByLabelText(m['edit.reauth_email_label']()) as HTMLInputElement;
    expect(emailInput.value).toBe('editor@example.com');
  });

  it('on successful reauth closes the modal and invalidates collab + presence token queries', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'authenticated', username: 'editor' });
    renderHarness();
    dispatchSessionExpired();

    fireEvent.change(screen.getByLabelText(m['edit.reauth_password_label']()), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: m['edit.reauth_submit']() }));

    await waitFor(() => expect(screen.queryByText(m['edit.reauth_title']())).toBeNull());
    // Both token queries refetched with refetchType:'active' so the
    // collab provider rebuilds and presence reconnects.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['yjsToken', 'page-1'], refetchType: 'active' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['presenceToken', 'page-1'], refetchType: 'active' });
    // The editor was never torn down.
    expect(screen.getByTestId('editor-sentinel')).toBeDefined();
  });

  it('surfaces the error and keeps the modal open when reauth fails', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'error', message: 'bad password' });
    renderHarness();
    dispatchSessionExpired();

    fireEvent.change(screen.getByLabelText(m['edit.reauth_password_label']()), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: m['edit.reauth_submit']() }));

    await waitFor(() => expect(screen.getByText('bad password')).toBeDefined());
    expect(screen.getByText(m['edit.reauth_title']())).toBeDefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('multi-tab: a storage access-token write closes the modal and refetches tokens', async () => {
    renderHarness();
    dispatchSessionExpired();
    expect(screen.getByText(m['edit.reauth_title']())).toBeDefined();

    // Another tab logged in as the same user.
    otherTabWrites(mkAccessToken('user-a', 2));

    await waitFor(() => expect(screen.queryByText(m['edit.reauth_title']())).toBeNull());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['yjsToken', 'page-1'], refetchType: 'active' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['presenceToken', 'page-1'], refetchType: 'active' });
    // No re-login was performed in this tab.
    expect(loginWithPassword).not.toHaveBeenCalled();
  });

  it('ignores a storage token *removal* (a logout elsewhere must not revive the editor)', () => {
    renderHarness();
    dispatchSessionExpired();
    otherTabWrites(null);
    // Modal stays open — a null write is a logout, not a recovery.
    expect(screen.getByText(m['edit.reauth_title']())).toBeDefined();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('discard wipes tokens and navigates to the login screen', () => {
    renderHarness();
    dispatchSessionExpired();

    fireEvent.click(screen.getByRole('button', { name: m['edit.reauth_discard']() }));

    expect(clearTokens).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(String(push.mock.calls[0][0])).toContain('/login');
  });
});

describe('SessionReauthProvider account pinning', () => {
  const dialogTitle = () => screen.queryByText(m['edit.reauth_title']());

  it('keeps the account it opened with through re-renders and lets it go on unmount', () => {
    const view = renderHarness();
    const sentinel = screen.getByTestId('editor-sentinel');

    view.rerenderWith({ userId: 'user-b', email: 'b@example.com' });
    expect(getEditorOwner()).toBe('user-a');
    view.rerenderWith({ userId: null });
    expect(getEditorOwner()).toBe('user-a');
    expect(screen.getByTestId('editor-sentinel')).toBe(sentinel);

    view.unmount();
    expect(getEditorOwner()).toBeUndefined();
    expect(isReauthSuppressed()).toBe(false);
  });

  it('registers the same account again under StrictMode', () => {
    renderHarness(undefined, { strict: true });
    expect(screen.getByTestId('editor-sentinel')).toBeDefined();
    expect(getEditorOwner()).toBe('user-a');
  });

  it.each([
    ['another account', mkAccessToken('user-b'), 'edit.reauth_account_changed' as const],
    ['an unreadable token', 'not-a-jwt', 'edit.reauth_account_unverified' as const],
  ])('opens on %s written by another tab, keeping the editor and the token', (_label, token, key) => {
    renderHarness();
    const sentinel = screen.getByTestId('editor-sentinel');

    otherTabWrites(token);

    expect(screen.getByText(m[key]())).toBeDefined();
    expect(localStorage.getItem('accessToken')).toBe(token);
    expect(screen.getByTestId('editor-sentinel')).toBe(sentinel);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // A plain expiry notice on top keeps the specific reason.
    dispatchSessionExpired();
    expect(screen.getByText(m[key]())).toBeDefined();

    otherTabWrites(mkAccessToken('user-a', 3));
    expect(dialogTitle()).toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['yjsToken', 'page-1'], refetchType: 'active' });
  });

  it('stays closed on a logout elsewhere until something needs the session', () => {
    renderHarness();

    otherTabWrites(null);

    expect(dialogTitle()).toBeNull();
    dispatchSessionExpired();
    expect(dialogTitle()).not.toBeNull();
    expect(screen.queryByText(m['edit.reauth_account_changed']())).toBeNull();
  });

  it('ignores a same-account write while closed', () => {
    renderHarness();
    otherTabWrites(mkAccessToken('user-a', 2));
    expect(dialogTitle()).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('opens with discard only when the opening account is unknown', () => {
    renderHarness({ userId: null });

    expect(screen.getByText(m['edit.reauth_owner_unknown']())).toBeDefined();
    expect(screen.getByRole('button', { name: m['edit.reauth_submit']() })).toBeDisabled();
    otherTabWrites(mkAccessToken('user-a', 2));
    expect(screen.getByText(m['edit.reauth_owner_unknown']())).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: m['edit.reauth_discard']() }));
    expect(clearTokens).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['both tokens are another account', 'user-b', 'user-b'],
    ['the tokens are mixed', 'user-a', 'user-b'],
    ['a token is unreadable', 'user-a', ''],
  ])('discards without clearing when %s', (_label, accessUser, refreshUser) => {
    renderHarness();
    storeSession(accessUser, refreshUser);
    dispatchSessionExpired();

    fireEvent.click(screen.getByRole('button', { name: m['edit.reauth_discard']() }));

    expect(clearTokens).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledTimes(1);
  });
});

describe('SessionReauthProvider: two-step verification setup', () => {
  const setupRequired = () => act(() => void window.dispatchEvent(new CustomEvent('auth:two-factor-setup-required')));
  const invalidated = () => invalidateSpy.mock.calls.map(([filters]) => (filters as { queryKey: unknown[] }).queryKey[0]);

  function Probe() {
    const { isReauthing, reauthReason, resolveReauth } = useSessionReauthRequired();
    return (
      <button type="button" onClick={resolveReauth}>
        {isReauthing ? reauthReason : 'closed'}
      </button>
    );
  }
  function renderProbe() {
    const queryClient = new QueryClient();
    invalidateSpy = vi.fn().mockResolvedValue(undefined);
    queryClient.invalidateQueries = invalidateSpy as unknown as typeof queryClient.invalidateQueries;
    render(
      <QueryClientProvider client={queryClient}>
        <SessionReauthProvider pageId="page-1" currentUserId="user-a" currentEmail="editor@example.com">
          <Probe />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );
    return screen.getByRole('button');
  }

  it('opens for the setup, and gives way to any reason that needs a sign-in', () => {
    const probe = renderProbe();
    setupRequired();
    expect(probe.textContent).toBe('two-factor-setup');
    dispatchSessionExpired();
    expect(probe.textContent).toBe('expired');
    // A later setup notice adds nothing to the open dialog.
    setupRequired();
    expect(probe.textContent).toBe('expired');
    otherTabWrites(mkAccessToken('user-b'));
    expect(probe.textContent).toBe('account-changed');
  });

  it('ignores further notices while open', () => {
    const probe = renderProbe();
    setupRequired();
    setupRequired();
    expect(probe.textContent).toBe('two-factor-setup');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('reads the status again, rather than closing, when another tab writes a token of the same account', () => {
    const probe = renderProbe();
    setupRequired();
    otherTabWrites(mkAccessToken('user-a', 5));
    expect(probe.textContent).toBe('two-factor-setup');
    expect(invalidated()).toEqual(['two-factor']);
  });

  it('renews the notifications token too when the setup is resolved, and not after an ordinary expiry', () => {
    const probe = renderProbe();
    dispatchSessionExpired();
    act(() => void fireEvent.click(probe));
    expect(invalidated()).toEqual(['yjsToken', 'presenceToken']);

    invalidateSpy.mockClear();
    setupRequired();
    act(() => void fireEvent.click(probe));
    expect(probe.textContent).toBe('closed');
    expect(invalidated()).toEqual(['yjsToken', 'presenceToken', 'notificationsToken']);
  });
});

describe('SessionReauthProvider: sign-in method setup', () => {
  const methodRequired = () => act(() => void window.dispatchEvent(new CustomEvent('auth:sign-in-method-setup-required')));
  const twoFactorRequired = () => act(() => void window.dispatchEvent(new CustomEvent('auth:two-factor-setup-required')));
  const invalidated = () => invalidateSpy.mock.calls.map(([filters]) => (filters as { queryKey: unknown[] }).queryKey[0]);
  const setupToken = (iat: number) => mkToken('user-a', 'access', iat, { amr: ['pwd', 'password_setup'] });

  function Probe() {
    const { isReauthing, reauthReason, currentUserIsAdmin, resolveReauth } = useSessionReauthRequired();
    return (
      <button type="button" onClick={resolveReauth} data-admin={String(currentUserIsAdmin)}>
        {isReauthing ? reauthReason : 'closed'}
      </button>
    );
  }
  function renderProbe(isAdmin?: boolean) {
    const queryClient = new QueryClient();
    invalidateSpy = vi.fn().mockResolvedValue(undefined);
    queryClient.invalidateQueries = invalidateSpy as unknown as typeof queryClient.invalidateQueries;
    render(
      <QueryClientProvider client={queryClient}>
        <SessionReauthProvider pageId="page-1" currentUserId="user-a" currentEmail="editor@example.com" currentUserIsAdmin={isAdmin}>
          <Probe />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );
    return screen.getByRole('button');
  }

  it('keeps the administrator flag of the account that opened the editor', () => {
    expect(renderProbe(true).getAttribute('data-admin')).toBe('true');
  });

  it('opens for the setup, gives way to any reason that needs a sign-in, and ignores further notices', () => {
    const probe = renderProbe();
    methodRequired();
    methodRequired();
    twoFactorRequired();
    expect(probe.textContent).toBe('sign-in-method-setup');
    dispatchSessionExpired();
    expect(probe.textContent).toBe('expired');
    methodRequired();
    expect(probe.textContent).toBe('expired');
    otherTabWrites(mkAccessToken('user-b'));
    expect(probe.textContent).toBe('account-changed');
  });

  it('stays open while another tab writes a limited token, and closes on an ordinary one, renewing the notifications token', () => {
    const probe = renderProbe();
    methodRequired();
    otherTabWrites(setupToken(5));
    expect(probe.textContent).toBe('sign-in-method-setup');
    expect(invalidated()).toEqual([]);

    otherTabWrites(mkAccessToken('user-a', 6));
    expect(probe.textContent).toBe('closed');
    expect(invalidated()).toEqual(['yjsToken', 'presenceToken', 'notificationsToken']);
  });

  it.each([
    ['an expired session', () => dispatchSessionExpired()],
    ['the two-step verification setup', () => void twoFactorRequired()],
  ])('turns %s into the sign-in method setup when the account signs in with a limited session', (_label, open) => {
    const probe = renderProbe();
    open();
    otherTabWrites(setupToken(5));
    expect(probe.textContent).toBe('sign-in-method-setup');
  });
});
