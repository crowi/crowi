import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '@paraglide/messages.js';
import { SessionReauthProvider } from '@/lib/session-reauth-context';
import { mkAccessToken } from '@/lib/test-utils/mocks';

const { loginWithPassword, verifyTwoFactor, clearTokens, router } = vi.hoisted(() => ({
  loginWithPassword: vi.fn(),
  verifyTwoFactor: vi.fn(),
  clearTokens: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
}));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword, verifyTwoFactor }));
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
