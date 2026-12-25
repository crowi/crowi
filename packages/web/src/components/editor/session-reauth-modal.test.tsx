import { m } from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionReauthProvider } from '@/lib/session-reauth-context';
import { mkAccessToken, mkToken } from '@/lib/test-utils/mocks';
import { assertionResponse, capabilityHere, errorBody, fakeApi, json, stubPasskeySupport, tokenPair } from '@/lib/test-utils/passkeys';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), cancelCeremony: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: webauthn.startAuthentication,
  WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}));

const { loginWithPassword, verifyTwoFactor, clearTokens, router } = vi.hoisted(() => ({
  loginWithPassword: vi.fn(),
  verifyTwoFactor: vi.fn(),
  clearTokens: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
}));
vi.mock('@/lib/auth-login', async (importActual) => ({ ...(await importActual<typeof import('@/lib/auth-login')>()), loginWithPassword, verifyTwoFactor }));
vi.mock('@/lib/auth-token', async (importActual) => ({ ...(await importActual<typeof import('@/lib/auth-token')>()), clearTokens }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));

import { SessionReauthModal } from './session-reauth-modal';

const challenge = (challengeToken: string) => ({ kind: 'two_factor_required', methods: ['totp'], challengeToken, expiresIn: 300 });

const renderModals = (count = 1) => {
  const invalidate = vi.fn().mockResolvedValue(undefined);
  const queryClient = new QueryClient();
  queryClient.invalidateQueries = invalidate;
  render(
    <QueryClientProvider client={queryClient}>
      {Array.from({ length: count }, (_, i) => (
        <SessionReauthProvider key={i} pageId={`page-${i}`} currentUserId="user-a" currentEmail="editor@example.com">
          <SessionReauthModal />
        </SessionReauthProvider>
      ))}
    </QueryClientProvider>,
  );
  act(() => {
    window.dispatchEvent(new CustomEvent('auth:session-expired'));
  });
  return invalidate;
};

const submitPassword = async (dialog: HTMLElement) => {
  fireEvent.change(dialog.querySelector('input[type="password"]')!, { target: { value: 'pw' } });
  await act(async () => {
    fireEvent.submit(dialog.querySelector('form')!);
  });
};

const submitCode = async (dialog: HTMLElement) => {
  fireEvent.change(within(dialog).getByLabelText(m['two_factor.code_label']()), { target: { value: '123456' } });
  await act(async () => {
    fireEvent.submit(dialog.querySelector('form')!);
  });
};

beforeEach(() => {
  loginWithPassword.mockReset();
  verifyTwoFactor.mockReset();
  clearTokens.mockReset();
  router.push.mockReset();
  localStorage.setItem('accessToken', mkAccessToken('user-a'));
  localStorage.setItem('refreshToken', mkAccessToken('user-a'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe('SessionReauthModal two-factor step', () => {
  it('asks for the code in the same dialog and resolves the reauth on success', async () => {
    loginWithPassword.mockResolvedValue(challenge('t1'));
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'editor' });
    const invalidate = renderModals();
    const dialog = screen.getByRole('dialog');

    await submitPassword(dialog);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByLabelText(m['two_factor.code_label']())).toHaveFocus();
    expect(invalidate).not.toHaveBeenCalled();

    await submitCode(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(invalidate).toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('returns to the password step in the same dialog on expiry', async () => {
    vi.useFakeTimers();
    loginWithPassword.mockResolvedValue(challenge('t1'));
    renderModals();
    const dialog = screen.getByRole('dialog');

    await submitPassword(dialog);
    act(() => vi.advanceTimersByTime(300_000));

    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByLabelText(m['edit.reauth_password_label']())).toBeInTheDocument();
    expect(within(dialog).getByText(m['two_factor.expired_notice']())).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('navigates only when the user discards from the code step', async () => {
    loginWithPassword.mockResolvedValue(challenge('t1'));
    renderModals();
    const dialog = screen.getByRole('dialog');
    await submitPassword(dialog);

    fireEvent.click(within(dialog).getByRole('button', { name: m['two_factor.start_over']() }));
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() }));

    expect(clearTokens).toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/login'));
  });

  it('keeps one challenge per instance and closes on a token written by another tab', async () => {
    loginWithPassword.mockResolvedValueOnce(challenge('tab-a')).mockResolvedValueOnce(challenge('tab-b'));
    verifyTwoFactor.mockResolvedValue({ kind: 'error', message: 'no' });
    renderModals(2);
    // Two modal dialogs hide each other from the accessibility tree.
    const [first, second] = screen.getAllByRole('dialog', { hidden: true }) as [HTMLElement, HTMLElement];

    await submitPassword(first);
    await submitPassword(second);
    await submitCode(first);
    expect(verifyTwoFactor).toHaveBeenCalledWith(expect.objectContaining({ challengeToken: 'tab-a' }), 'user-a');

    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-a', 2));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', newValue: 'fresh' }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).not.toBeInTheDocument());
  });
});

describe('SessionReauthModal signing in as someone else', () => {
  const passwordStep = (dialog: HTMLElement) => within(dialog).getByLabelText(m['edit.reauth_password_label']());

  it('returns to the password step after a password sign-in as another account', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'account_mismatch' });
    const invalidate = renderModals();
    const dialog = screen.getByRole('dialog');

    await submitPassword(dialog);

    expect(loginWithPassword).toHaveBeenCalledWith('editor@example.com', 'pw', 'user-a');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(passwordStep(dialog)).toHaveValue('');
    expect(within(dialog).getByText(m['edit.reauth_account_mismatch']())).toBeInTheDocument();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('returns to the password step after a code sign-in as another account', async () => {
    vi.useFakeTimers();
    loginWithPassword.mockResolvedValue(challenge('t1'));
    verifyTwoFactor.mockResolvedValue({ kind: 'account_mismatch' });
    renderModals();
    const dialog = screen.getByRole('dialog');

    await submitPassword(dialog);
    await submitCode(dialog);

    expect(verifyTwoFactor).toHaveBeenCalledWith(expect.objectContaining({ challengeToken: 't1' }), 'user-a');
    expect(passwordStep(dialog)).toHaveValue('');
    expect(within(dialog).getByText(m['edit.reauth_account_mismatch']())).toBeInTheDocument();
    // The expiry timer of the dropped challenge is gone.
    act(() => vi.advanceTimersByTime(300_000));
    expect(within(dialog).queryByText(m['two_factor.expired_notice']())).not.toBeInTheDocument();
  });
});

describe('SessionReauthModal passkey sign-in and the other-tab hint', () => {
  const TOKEN = 'A'.repeat(43);
  let routes: Parameters<typeof fakeApi>[0];
  let server: ReturnType<typeof fakeApi>;

  beforeEach(() => {
    stubPasskeySupport();
    webauthn.startAuthentication.mockReset().mockResolvedValue(assertionResponse);
    routes = {
      'GET /api/auth/passkeys/capability': () => json(capabilityHere()),
      'POST /api/auth/passkeys/options': () => json({ challengeToken: TOKEN, expiresIn: 300, options: { challenge: 'c' } }),
      'POST /api/auth/passkeys/verify': () => json(tokenPair('user-a', 8)),
    };
    server = fakeApi(routes);
  });

  const press = async (dialog: HTMLElement) => {
    const button = await within(dialog).findByRole('button', { name: m['passkey.s19']() });
    await act(async () => {
      fireEvent.click(button);
    });
  };

  it('resumes the editor only for the account that opened it', async () => {
    const invalidate = renderModals();
    await press(screen.getByRole('dialog'));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(invalidate).toHaveBeenCalled();
    expect(localStorage.getItem('accessToken')).toBe(mkToken('user-a', 'access', 8));
  });

  it.each([
    ['another account', () => json(tokenPair('user-b')), m['edit.reauth_account_mismatch']()],
    ['a refusal', () => json(errorBody('PASSKEY_INVALID'), 401), m['passkey.s25']()],
  ])('keeps the dialog and the stored session after %s', async (_label, handler, text) => {
    routes['POST /api/auth/passkeys/verify'] = handler;
    const invalidate = renderModals();
    const dialog = screen.getByRole('dialog');
    await press(dialog);

    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(localStorage.getItem('accessToken')).toBe(mkAccessToken('user-a'));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('keeps the dialog when the passkey prompt is cancelled', async () => {
    webauthn.startAuthentication.mockImplementation(() => new Promise(() => {}));
    renderModals();
    const dialog = screen.getByRole('dialog');
    await press(dialog);
    await act(async () => {
      fireEvent.click(await within(dialog).findByRole('button', { name: m['passkey.s35.cancel']() }));
    });

    expect(within(dialog).getByText(m['passkey.s22']())).toBeInTheDocument();
    expect(server.sent('POST', '/api/auth/passkeys/verify')).toHaveLength(0);
  });

  it('disables the button and offers no other tab when the opening account is unknown', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionReauthProvider pageId="p" currentUserId={null} currentEmail={null}>
          <SessionReauthModal />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('button', { name: m['passkey.s19']() })).toBeDisabled();
    expect(screen.queryByRole('link', { name: m['passkey.s50.link']() })).toBeNull();
  });

  it('offers another tab even where passkeys cannot be used, without touching the form or the tokens', async () => {
    routes['GET /api/auth/passkeys/capability'] = () => json({ available: false, reason: 'INSECURE_ORIGIN' });
    renderModals();
    const dialog = screen.getByRole('dialog');
    const link = within(dialog).getByRole('link', { name: m['passkey.s50.link']() });
    expect(link).toHaveAttribute('href', '/login');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener');
    expect(within(dialog).getByText(m['passkey.s50.hint'](), { exact: false })).toBeInTheDocument();
    fireEvent.change(dialog.querySelector('input[type="password"]')!, { target: { value: 'typed' } });
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);

    expect(dialog.querySelector('input[type="password"]')).toHaveValue('typed');
    expect(localStorage.getItem('accessToken')).toBe(mkAccessToken('user-a'));
    await waitFor(() => expect(server.sent('GET', '/api/auth/passkeys/capability')).toHaveLength(1));
    expect(within(dialog).queryByRole('button', { name: m['passkey.s19']() })).toBeNull();
  });

  it('still offers the button after another tab signs someone else in', async () => {
    renderModals();
    const dialog = screen.getByRole('dialog');
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-b'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
    });

    expect(await within(dialog).findByRole('button', { name: m['passkey.s19']() })).toBeEnabled();
  });

  it('hides the button and the hint on the second-factor step', async () => {
    loginWithPassword.mockResolvedValue(challenge('t1'));
    renderModals();
    const dialog = screen.getByRole('dialog');
    await submitPassword(dialog);

    expect(within(dialog).queryByRole('button', { name: m['passkey.s19']() })).toBeNull();
    expect(within(dialog).queryByRole('link', { name: m['passkey.s50.link']() })).toBeNull();
  });
});
