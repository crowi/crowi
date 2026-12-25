import * as m from '@paraglide/messages.js';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorBody, fakeApi, json, tokenPair } from '@/lib/test-utils/passkeys';
import { mkAccessToken } from '@/lib/test-utils/mocks';

const { router, search, auth } = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn() },
  search: { current: new URLSearchParams() },
  auth: {
    current: {} as { user: unknown; isAuthenticated: boolean; isLoading: boolean; logout: () => Promise<void> },
  },
}));
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => search.current }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => auth.current, authKeys: { all: ['auth'], me: () => ['auth', 'me'] } }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: () => <svg data-testid="qr" /> }));

import TwoFactorSetupPage from './page';

const logout = vi.fn(async () => {});
const user = { id: 'user-a', username: 'alice', name: 'Alice', email: 'alice@example.com' };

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
  router.replace.mockReset();
  logout.mockClear();
  search.current = new URLSearchParams({ continue: '/some/page?x=1' });
  auth.current = { user, isAuthenticated: true, isLoading: false, logout };
  localStorage.setItem('accessToken', mkAccessToken('user-a'));
  localStorage.setItem('refreshToken', mkAccessToken('user-a'));
  routes = { 'GET /api/me/two-factor': () => json(status()) };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  overwriteGetLocale(() => 'ja');
  localStorage.clear();
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(
    <QueryClientProvider client={client}>
      <TwoFactorSetupPage />
    </QueryClientProvider>,
  );
};
const passwordField = () => screen.findByLabelText(m['me.two_factor.password_label']());
const left = () => waitFor(() => expect(router.replace).toHaveBeenCalledWith('/some/page?x=1'));
const logoutButton = () => screen.getByRole('button', { name: m['header.user_dropdown_logout']() });
const reads = () => server.sent('GET', '/api/me/two-factor').length;

async function setUp() {
  fireEvent.change(await passwordField(), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: m['me.two_factor.enable']() }));
  fireEvent.change(await screen.findByLabelText(m['me.two_factor.setup_code_label']()), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: m['me.two_factor.setup_confirm']() }));
}

describe('two-factor setup screen', () => {
  it.each([
    [
      'ja',
      'この Wiki では、パスワードでサインインする人に 2 段階認証が必須です。設定すると、続きを利用できます。',
      'Alice（alice@example.com）としてサインインしています。',
      'パスキーを登録している場合は、ログアウトしてパスキーでサインインすることもできます。',
      'このアカウントにはパスワードがありません。ログアウトして、外部サービスでサインインし直してください。',
    ],
    [
      'en',
      'This wiki requires two-step verification for everyone who signs in with a password. Set it up to continue.',
      'Signed in as Alice (alice@example.com).',
      'If you have a passkey, you can also log out and sign in with it.',
      'This account has no password. Log out, then sign in with an external service.',
    ],
  ] as const)('says in %s why it is here and who is signed in, or that there is no password', async (locale, lead, signedInAs, passkeyHint, noPassword) => {
    overwriteGetLocale(() => locale);
    renderPage();
    await passwordField();
    for (const text of [lead, signedInAs, passkeyHint]) expect(screen.getByText(text)).toBeInTheDocument();

    cleanup();
    routes['GET /api/me/two-factor'] = () => json(status({ hasPassword: false }));
    renderPage();
    expect(await screen.findByText(noPassword)).toBeInTheDocument();
    expect(screen.queryByLabelText(m['me.two_factor.password_label']())).toBeNull();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([m['header.user_dropdown_logout']()]);
  });

  it('shows no form until the status is read, and offers a retry and logging out when it fails', async () => {
    routes['GET /api/me/two-factor'] = () => json(errorBody('INTERNAL_ERROR'), 500);
    renderPage();
    expect(screen.queryByLabelText(m['me.two_factor.password_label']())).toBeNull();

    const retry = await screen.findByRole('button', { name: m['common.retry']() });
    expect(logoutButton()).toBeInTheDocument();
    expect(screen.queryByLabelText(m['me.two_factor.password_label']())).toBeNull();
    routes['GET /api/me/two-factor'] = () => json(status());
    fireEvent.click(retry);
    expect(await passwordField()).toBeInTheDocument();
  });

  it('cannot be closed, and leads nowhere but to logging out', async () => {
    renderPage();
    await passwordField();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([m['me.two_factor.enable'](), m['header.user_dropdown_logout']()]);

    fireEvent.click(logoutButton());
    expect(logout).toHaveBeenCalled();
  });

  it.each([
    ['a session the requirement does not cover (a passkey or an external service)', {}],
    ['an account that already has it', { enabled: true }],
    ['the switch having been turned off', { required: false }],
  ])('goes on at once for %s', async (_label, extra) => {
    routes['GET /api/me/two-factor'] = () => json(status({ ...extra, setupRequired: false }));
    renderPage();
    await left();
  });

  it('goes on when another tab finishes, and when this one is returned to after the switch was turned off', async () => {
    renderPage();
    await passwordField();
    routes['GET /api/me/two-factor'] = () => json(status({ enabled: true, setupRequired: false }));
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' })));
    await left();

    cleanup();
    router.replace.mockReset();
    routes['GET /api/me/two-factor'] = () => json(status());
    renderPage();
    await passwordField();
    routes['GET /api/me/two-factor'] = () => json(status({ required: false, setupRequired: false }));
    act(() => {
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await left();
  });

  it('reads the status again when the account turns out to have it already', async () => {
    routes['POST /api/me/two-factor/setup'] = () => {
      routes['GET /api/me/two-factor'] = () => json(status({ enabled: true, setupRequired: false }));
      return json(errorBody('TWO_FACTOR_ALREADY_ENABLED'), 409);
    };
    renderPage();
    fireEvent.change(await passwordField(), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: m['me.two_factor.enable']() }));
    await left();
  });

  it('keeps the backup codes on screen, and goes on once they are confirmed', async () => {
    routes['POST /api/me/two-factor/setup'] = () =>
      json({ otpauthUri: 'otpauth://totp/x?secret=A', manualEntrySecret: 'SECRET', expiresAt: new Date(Date.now() + 600_000).toISOString() });
    routes['POST /api/me/two-factor/setup/confirm'] = () => {
      routes['GET /api/me/two-factor'] = () => json(status({ enabled: true, setupRequired: false }));
      return json({ ...tokenPair('user-a', 8), backupCodes: ['CODE-1'], backupCodesGeneratedAt: '2026-01-01T00:00:00.000Z' });
    };
    routes['POST /api/me/two-factor/backup-codes/acknowledge'] = () => json({ backupCodesConfirmed: true });
    renderPage();
    await setUp();

    expect(await screen.findByText('CODE-1')).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    expect(screen.getByText('CODE-1')).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: m['me.two_factor.codes_acknowledge']() }));
    await left();
  });

  it('sends a signed-out visitor to sign in, keeping only the inner continue', async () => {
    auth.current = { user: null, isAuthenticated: false, isLoading: false, logout };
    renderPage();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?continue=%2Fsome%2Fpage%3Fx%3D1'));
    expect(reads()).toBe(0);

    cleanup();
    router.replace.mockReset();
    search.current = new URLSearchParams({ continue: '/_two-factor-setup?continue=%2Fx' });
    renderPage();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login'));
  });
});
