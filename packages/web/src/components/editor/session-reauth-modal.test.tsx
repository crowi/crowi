import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionReauthProvider } from '@/lib/session-reauth-context';
import { mkAccessToken, mkToken } from '@/lib/test-utils/mocks';
import { assertionResponse, capabilityHere, errorBody, fakeApi, json, stubPasskeySupport, tokenPair } from '@/lib/test-utils/passkeys';

const appInfo = vi.hoisted(() => ({ current: undefined as { passwordSignIn: 'all' | 'admins-only' } | undefined }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: appInfo.current }) }));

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
  appInfo.current = undefined;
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

describe('SessionReauthModal passkey autofill', () => {
  const TOKEN = 'A'.repeat(43);
  let routes: Parameters<typeof fakeApi>[0];
  let server: ReturnType<typeof fakeApi>;
  let pick: () => Promise<void>;

  beforeEach(() => {
    stubPasskeySupport();
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => true;
    webauthn.cancelCeremony.mockReset();
    webauthn.startAuthentication.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          pick = () => act(async () => resolve(assertionResponse));
        }),
    );
    routes = {
      'GET /api/auth/passkeys/capability': () => json(capabilityHere()),
      'POST /api/auth/passkeys/options': () => json({ challengeToken: TOKEN, expiresIn: 300, options: { challenge: 'c' } }),
      'POST /api/auth/passkeys/verify': () => json(tokenPair('user-a', 8)),
    };
    server = fakeApi(routes);
  });

  const sentOptions = () => server.sent('POST', '/api/auth/passkeys/options');
  const emailField = (dialog: HTMLElement) => within(dialog).getByLabelText(m['edit.reauth_email_label']());
  const waiting = async () => {
    const invalidate = renderModals();
    await waitFor(() => expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1));
    return { invalidate, dialog: screen.getByRole('dialog') };
  };

  it('waits behind the address field while the password keeps the focus, and resumes for the owner', async () => {
    const { invalidate, dialog } = await waiting();
    expect(emailField(dialog)).toHaveAttribute('autocomplete', 'username webauthn');
    expect(within(dialog).getByLabelText(m['edit.reauth_password_label']())).toHaveFocus();

    await pick();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(invalidate).toHaveBeenCalled();
    expect(localStorage.getItem('accessToken')).toBe(mkToken('user-a', 'access', 8));
  });

  it.each([
    ['another account', () => json(tokenPair('user-b')), m['edit.reauth_account_mismatch']()],
    ['a refusal', () => json(errorBody('PASSKEY_INVALID'), 401), m['passkey.s25']()],
    ['a lost connection', () => Promise.reject(new TypeError('offline')), m['passkey.s28']()],
    ['a rate limit', () => json(errorBody('TOO_MANY', { retryAfterSeconds: 60 }), 429), m['passkey.s27']({ seconds: '60' })],
  ])('keeps the dialog and the stored session after %s', async (_label, handler, text) => {
    routes['POST /api/auth/passkeys/verify'] = handler;
    const { invalidate, dialog } = await waiting();
    await pick();

    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(localStorage.getItem('accessToken')).toBe(mkAccessToken('user-a'));
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('keeps the dialog and the stored session when the passkey is picked after the time ran out', async () => {
    const { invalidate, dialog } = await waiting();
    const stored = localStorage.getItem('accessToken');
    // Only the clock moves, as after a sleep: the deadline timer has not run yet.
    vi.setSystemTime(Date.now() + 300_001);
    await pick();

    expect(await within(dialog).findByText(m['passkey.s23']())).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(localStorage.getItem('accessToken')).toBe(stored);
    expect(invalidate).not.toHaveBeenCalled();
    expect(server.sent('POST', '/api/auth/passkeys/verify')).toHaveLength(0);
  });

  it('ends the wait for a password sign-in', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'error', message: 'wrong-password' });
    const { dialog } = await waiting();
    await submitPassword(dialog);
    const signal = sentOptions()[0]!.signal!;

    expect(signal.aborted).toBe(true);
    await pick();
    expect(server.sent('POST', '/api/auth/passkeys/verify')).toHaveLength(0);
    expect(within(dialog).getByText('wrong-password')).toBeInTheDocument();
  });

  it('ends the wait for discarding the edit', async () => {
    const { dialog } = await waiting();
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() }));

    expect(sentOptions()[0]!.signal!.aborted).toBe(true);
    expect(router.push).toHaveBeenCalled();
  });

  it('ends the wait when the owner signs in from another tab', async () => {
    await waiting();
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-a', 2));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', newValue: 'fresh' }));
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sentOptions()[0]!.signal!.aborted).toBe(true);
  });

  it('starts again from the address field after the time ran out', async () => {
    vi.useFakeTimers();
    renderModals();
    const flush = async () => {
      for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(1));
    };
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    await flush();
    expect(sentOptions()).toHaveLength(1);

    fireEvent.focus(emailField(screen.getByRole('dialog')));
    await flush();
    expect(sentOptions()).toHaveLength(2);
  });

  it('never waits when the opening account is unknown', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionReauthProvider pageId="p" currentUserId={null} currentEmail={null}>
          <SessionReauthModal />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:session-expired'));
    });
    await screen.findByRole('button', { name: m['passkey.s19']() });
    await act(async () => {
      fireEvent.focus(emailField(screen.getByRole('dialog')));
    });

    expect(sentOptions()).toHaveLength(0);
  });
});

describe('SessionReauthModal two-step verification setup', () => {
  const PASSWORD_LABEL = () => m['me.two_factor.password_label']();
  const status = (extra: Record<string, unknown> = {}) => ({
    enabled: false,
    enabledAt: null,
    backupCodesRemaining: 0,
    backupCodesConfirmed: false,
    hasPassword: true,
    encryptionAvailable: true,
    required: true,
    setupRequired: true,
    ...extra,
  });
  let routes: Parameters<typeof fakeApi>[0];
  let server: ReturnType<typeof fakeApi>;

  beforeEach(() => {
    routes = {
      'GET /api/me/two-factor': () => json(status()),
      'GET /api/auth/passkeys/capability': () => json({ available: false, reason: 'INSECURE_ORIGIN' }),
    };
    server = fakeApi(routes);
  });

  const render1 = () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionReauthProvider pageId="p" currentUserId="user-a" currentEmail="editor@example.com">
          <SessionReauthModal />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );
  };
  const require = () => act(() => void window.dispatchEvent(new CustomEvent('auth:two-factor-setup-required')));
  const open = () => {
    render1();
    require();
    return screen.getByRole('dialog');
  };
  const reads = () => server.sent('GET', '/api/me/two-factor').length;

  it('shows the setup steps only once the status has been read, with no sign-in offered', async () => {
    let answer!: (response: Response) => void;
    routes['GET /api/me/two-factor'] = () => new Promise((resolve) => (answer = resolve));
    const dialog = open();

    expect(within(dialog).getByText(m['edit.two_factor_required_description']())).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(PASSWORD_LABEL())).toBeNull();
    expect(within(dialog).queryByLabelText(m['edit.reauth_email_label']())).toBeNull();
    expect(within(dialog).queryByRole('link', { name: m['passkey.s50.link']() })).toBeNull();
    expect(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() })).toBeInTheDocument();

    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    await act(async () => answer(json(status())));
    expect(await within(dialog).findByLabelText(PASSWORD_LABEL())).toBeInTheDocument();
  });

  it('offers a retry when the status cannot be read', async () => {
    routes['GET /api/me/two-factor'] = () => json(errorBody('INTERNAL_ERROR'), 500);
    const dialog = open();

    const retry = await within(dialog).findByRole('button', { name: m['common.retry']() });
    expect(within(dialog).queryByLabelText(PASSWORD_LABEL())).toBeNull();
    routes['GET /api/me/two-factor'] = () => json(status());
    fireEvent.click(retry);
    expect(await within(dialog).findByLabelText(PASSWORD_LABEL())).toBeInTheDocument();
  });

  it.each([
    ['two-step verification is already on', { enabled: true, setupRequired: false }],
    ['the requirement was switched off', { required: false, setupRequired: false }],
    ['another tab signed in with a passkey or an external service', { setupRequired: false }],
  ])('closes when %s', async (_label, extra) => {
    routes['GET /api/me/two-factor'] = () => json(status(extra));
    open();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('tells an account without a password to sign in another way', async () => {
    routes['GET /api/me/two-factor'] = () => json(status({ hasPassword: false }));
    const dialog = open();
    expect(await within(dialog).findByText(m['two_factor.required_no_password']())).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(PASSWORD_LABEL())).toBeNull();
  });

  it('reads the status each time it opens', async () => {
    routes['GET /api/me/two-factor'] = () => json(status({ setupRequired: false }));
    open();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const first = reads();

    routes['GET /api/me/two-factor'] = () => json(status());
    require();
    expect(await within(screen.getByRole('dialog')).findByLabelText(PASSWORD_LABEL())).toBeInTheDocument();
    expect(reads()).toBeGreaterThan(first);
  });

  it('keeps the backup codes on screen until they are dealt with, and then closes', async () => {
    routes['POST /api/me/two-factor/setup'] = () =>
      json({ otpauthUri: 'otpauth://totp/x?secret=A', manualEntrySecret: 'SECRET', expiresAt: new Date(Date.now() + 600_000).toISOString() });
    routes['POST /api/me/two-factor/setup/confirm'] = () => {
      routes['GET /api/me/two-factor'] = () => json(status({ enabled: true, setupRequired: false }));
      return json({ ...tokenPair('user-a', 8), backupCodes: ['CODE-1'], backupCodesGeneratedAt: '2026-01-01T00:00:00.000Z' });
    };
    routes['POST /api/me/two-factor/backup-codes/acknowledge'] = () => json({ backupCodesConfirmed: true });
    const dialog = open();

    fireEvent.change(await within(dialog).findByLabelText(PASSWORD_LABEL()), { target: { value: 'pw' } });
    fireEvent.click(within(dialog).getByRole('button', { name: m['me.two_factor.enable']() }));
    fireEvent.change(await within(dialog).findByLabelText(m['me.two_factor.setup_code_label']()), { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: m['me.two_factor.setup_confirm']() }));

    expect(await within(dialog).findByText('CODE-1')).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    expect(within(dialog).getByText('CODE-1')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: m['me.two_factor.codes_acknowledge']() }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  const enrollment = () =>
    json({ otpauthUri: 'otpauth://totp/x?secret=A', manualEntrySecret: 'SECRET', expiresAt: new Date(Date.now() + 600_000).toISOString() });
  const startSetup = async (dialog: HTMLElement) => {
    fireEvent.change(await within(dialog).findByLabelText(PASSWORD_LABEL()), { target: { value: 'pw' } });
    fireEvent.click(within(dialog).getByRole('button', { name: m['me.two_factor.enable']() }));
  };
  const writeOwnToken = () =>
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-a', 3));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
    });

  it('starts at the first password in a browser that has no check cookie yet, since reading the status issues it', async () => {
    let cookie = false;
    routes['GET /api/me/two-factor'] = (request) => {
      // The browser only keeps the cookie of a request made with credentials.
      cookie ||= request.credentials === 'include';
      return json(status());
    };
    routes['POST /api/me/two-factor/setup'] = () => (cookie ? enrollment() : json(errorBody('TWO_FACTOR_COOKIE_BLOCKED'), 409));
    const dialog = open();

    await startSetup(dialog);
    expect(await within(dialog).findByText('SECRET')).toBeInTheDocument();
    expect(server.sent('POST', '/api/me/two-factor/setup')).toHaveLength(1);
  });

  it('leaves for the sign-in screen when the edit is discarded during the setup', async () => {
    const dialog = open();
    await within(dialog).findByLabelText(PASSWORD_LABEL());
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() }));

    expect(clearTokens).toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith(expect.stringContaining('/login'));
  });

  it('keeps the QR code and the typed code when another tab of this account writes a token and the setup is still required', async () => {
    routes['POST /api/me/two-factor/setup'] = enrollment;
    const dialog = open();
    await startSetup(dialog);
    const codeField = await within(dialog).findByLabelText(m['me.two_factor.setup_code_label']());
    fireEvent.change(codeField, { target: { value: '123' } });
    const before = reads();

    writeOwnToken();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));

    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByText('SECRET')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(m['me.two_factor.setup_code_label']())).toHaveValue('123');
  });

  it('closes when the status read after another tab writes a token no longer asks for the setup', async () => {
    const dialog = open();
    await within(dialog).findByLabelText(PASSWORD_LABEL());

    routes['GET /api/me/two-factor'] = () => json(status({ setupRequired: false }));
    writeOwnToken();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('asks for no passkey while the setup is asked for', async () => {
    stubPasskeySupport();
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => true;
    routes['GET /api/auth/passkeys/capability'] = () => json(capabilityHere());
    routes['POST /api/auth/passkeys/options'] = () => json({ challengeToken: 'A'.repeat(43), expiresIn: 300, options: { challenge: 'c' } });
    const dialog = open();

    await within(dialog).findByLabelText(PASSWORD_LABEL());
    await waitFor(() => expect(server.sent('GET', '/api/auth/passkeys/capability')).toHaveLength(1));
    expect(server.sent('POST', '/api/auth/passkeys/options')).toHaveLength(0);
  });

  it('stops an earlier passkey wait before asking for the setup, and drops its late answer', async () => {
    stubPasskeySupport();
    (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = async () => true;
    let pick!: () => Promise<void>;
    webauthn.cancelCeremony.mockReset();
    webauthn.startAuthentication.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          pick = () => act(async () => resolve(assertionResponse));
        }),
    );
    routes['GET /api/auth/passkeys/capability'] = () => json(capabilityHere());
    routes['POST /api/auth/passkeys/options'] = () => json({ challengeToken: 'A'.repeat(43), expiresIn: 300, options: { challenge: 'c' } });
    routes['POST /api/auth/passkeys/verify'] = () => json(tokenPair('user-a', 8));

    render1();
    act(() => void window.dispatchEvent(new CustomEvent('auth:session-expired')));
    await waitFor(() => expect(webauthn.startAuthentication).toHaveBeenCalledTimes(1));
    // The dialog is closed by another tab's sign-in, then opens for the setup.
    act(() => {
      localStorage.setItem('accessToken', mkAccessToken('user-a', 3));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
    });
    require();
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByLabelText(PASSWORD_LABEL());
    await pick();

    expect(webauthn.cancelCeremony).toHaveBeenCalled();
    expect(localStorage.getItem('accessToken')).toBe(mkAccessToken('user-a', 3));
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });
});

describe('SessionReauthModal while only administrators may use a password', () => {
  const render1 = (isAdmin: boolean) => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionReauthProvider pageId="p" currentUserId="user-a" currentEmail="editor@example.com" currentUserIsAdmin={isAdmin}>
          <SessionReauthModal />
        </SessionReauthProvider>
      </QueryClientProvider>,
    );
    act(() => void window.dispatchEvent(new CustomEvent('auth:session-expired')));
    return screen.getByRole('dialog');
  };

  beforeEach(() => {
    stubPasskeySupport();
    fakeApi({ 'GET /api/auth/passkeys/capability': () => json(capabilityHere()) });
  });

  it('asks a non-administrator for no password, keeping the passkey button, the other tab and the discard', async () => {
    appInfo.current = { passwordSignIn: 'admins-only' };
    const dialog = render1(false);

    expect(within(dialog).queryByLabelText(m['edit.reauth_email_label']())).toBeNull();
    expect(within(dialog).queryByLabelText(m['edit.reauth_password_label']())).toBeNull();
    expect(await within(dialog).findByRole('button', { name: m['passkey.s19']() })).toBeInTheDocument();
    expect(within(dialog).getByText(m['edit.reauth_sign_in_elsewhere'](), { exact: false })).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: m['passkey.s50.link']() })).toHaveAttribute('href', '/login');
    expect(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() })).toBeInTheDocument();
  });

  it.each([
    ['an administrator', 'admins-only' as const, true],
    ['everyone may use a password', 'all' as const, false],
    ['the setting cannot be read', undefined, false],
  ])('keeps the fields for %s', (_label, scope, isAdmin) => {
    appInfo.current = scope && { passwordSignIn: scope };
    const dialog = render1(isAdmin);

    expect(within(dialog).getByLabelText(m['edit.reauth_password_label']())).toBeInTheDocument();
    expect(within(dialog).getByText(m['passkey.s50.hint'](), { exact: false })).toBeInTheDocument();
  });

  it('sends a limited session to the setup screen in another tab, with nothing to sign in with', () => {
    const dialog = render1(false);
    act(() => {
      localStorage.setItem('accessToken', mkToken('user-a', 'access', 4, { amr: ['pwd', 'password_setup'] }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
    });

    expect(within(dialog).getByText(m['edit.sign_in_setup_description']())).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: m['edit.sign_in_setup_link']() })).toHaveAttribute('href', '/_sign-in-setup');
    expect(within(dialog).getByRole('link', { name: m['edit.sign_in_setup_link']() })).toHaveAttribute('target', '_blank');
    expect(within(dialog).getByRole('button', { name: m['edit.reauth_discard']() })).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(m['edit.reauth_password_label']())).toBeNull();
    expect(within(dialog).queryByRole('button', { name: m['passkey.s19']() })).toBeNull();
  });
});
