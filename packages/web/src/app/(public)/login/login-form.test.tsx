import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';
import { type AppInfoQuery, makeAppInfo } from '@/lib/use-app-info.test-helpers';

// LoginForm reads /app/info to decide whether to surface the "sign up" link.
// Mock the hook + navigation + the login helper so the test is pure layout.
// Paraglide messages are the real compiled output (aliased in
// vitest.config.ts).
const { useAppInfo, useAuthProviders, buildProviderStartUrl, useAuth, loginWithPassword, verifyTwoFactor, router, loginWithPasskey, usable } = vi.hoisted(
  () => ({
    loginWithPasskey: vi.fn(),
    usable: { current: false },
    useAppInfo: vi.fn(),
    useAuthProviders: vi.fn(),
    buildProviderStartUrl: vi.fn(),
    useAuth: vi.fn(),
    loginWithPassword: vi.fn(),
    verifyTwoFactor: vi.fn(),
    router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  }),
);
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo }));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders }));
vi.mock('@/lib/auth-handoff', () => ({ buildProviderStartUrl }));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword, verifyTwoFactor, loginWithPasskey }));
vi.mock('@/lib/use-passkeys', () => ({ usePasskeyCapability: () => ({ usable: usable.current }) }));
const searchParams = { current: new URLSearchParams() };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams.current,
}));

import { LoginForm } from './login-form';

const mockAppInfo = (state: AppInfoQuery) => {
  useAppInfo.mockReturnValue(state);
};

const signedOut = { user: null, isLoading: false, isAuthenticated: false };
const signedIn = { user: { username: 'alice' }, isLoading: false, isAuthenticated: true };

const registerLink = () => screen.queryByRole('link', { name: /新規登録/ });

beforeEach(() => {
  searchParams.current = new URLSearchParams();
  useAuthProviders.mockReturnValue({ data: undefined });
  buildProviderStartUrl.mockReset();
  useAuth.mockReturnValue(signedOut);
  loginWithPassword.mockReset();
  verifyTwoFactor.mockReset();
  loginWithPasskey.mockReset();
  usable.current = false;
  router.push.mockReset();
  router.replace.mockReset();
});

afterEach(cleanup);

describe('LoginForm registration link', () => {
  it('hides the sign-up link when canSelfRegister is false (Closed)', () => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: false }), isLoading: false, isError: false });
    render(<LoginForm />);

    expect(registerLink()).not.toBeInTheDocument();
  });

  it('shows the sign-up link when canSelfRegister is true (Open / Restricted)', () => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
    render(<LoginForm />);

    expect(registerLink()).toHaveAttribute('href', '/register');
  });

  it('fails open and shows the sign-up link while /app/info is loading or errored', () => {
    mockAppInfo({ data: undefined, isLoading: false, isError: true });
    render(<LoginForm />);

    expect(registerLink()).toHaveAttribute('href', '/register');
  });
});

describe('LoginForm federated provider buttons', () => {
  const providers = [
    { name: 'google', buttonLabel: 'Google' },
    { name: 'okta', buttonLabel: 'Okta' },
  ];

  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
  });

  it('renders one button per enabled provider, in API order', () => {
    useAuthProviders.mockReturnValue({ data: providers });
    render(<LoginForm />);

    const labels = screen.getAllByRole('button').map((button) => button.textContent);
    expect(labels).toEqual([expect.stringContaining('サインイン'), 'Google でサインイン', 'Okta でサインイン']);
  });

  // Fail-closed: a button that might not reach a configured provider is
  // worse than no button, since password sign-in below always works.
  it.each([
    ['while the provider list is loading', { data: undefined }],
    ['when the provider list failed to load', { data: undefined, isError: true }],
    ['when no provider is enabled', { data: [] }],
  ])('renders no provider button %s', (_label, queryState) => {
    useAuthProviders.mockReturnValue(queryState);
    render(<LoginForm />);

    expect(screen.queryByRole('button', { name: 'Google でサインイン' })).not.toBeInTheDocument();
    // The password form and the registration link must survive all three.
    expect(screen.getByRole('button', { name: /サインイン/ })).toBeInTheDocument();
    expect(registerLink()).toHaveAttribute('href', '/register');
  });

  // Not a plain href: `/start` demands a sender proof that only exists
  // after an async signing step, so the navigation happens on click.
  it('navigates to the signed start URL, carrying the sanitised continue', async () => {
    searchParams.current = new URLSearchParams('continue=/wiki/page');
    useAuthProviders.mockReturnValue({ data: providers });
    buildProviderStartUrl.mockResolvedValue('https://api.example.com/api/auth/providers/google/start?signed=1');
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign } as unknown as Location);

    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Google でサインイン' }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://api.example.com/api/auth/providers/google/start?signed=1'));
    expect(buildProviderStartUrl).toHaveBeenCalledWith('google', '/wiki/page');
  });

  it('rejects an off-site continue before it reaches the start URL', async () => {
    searchParams.current = new URLSearchParams('continue=//evil.example/');
    useAuthProviders.mockReturnValue({ data: providers });
    buildProviderStartUrl.mockResolvedValue('https://api.example.com/start');
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, assign: vi.fn() } as unknown as Location);

    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Google でサインイン' }));

    await waitFor(() => expect(buildProviderStartUrl).toHaveBeenCalledWith('google', '/'));
  });

  it('surfaces an error and re-enables the buttons when the start URL cannot be built', async () => {
    useAuthProviders.mockReturnValue({ data: providers });
    buildProviderStartUrl.mockRejectedValue(new Error('no subtle crypto'));

    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Google でサインイン' }));

    expect(await screen.findByText('サインイン方法を読み込めませんでした。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Google でサインイン' })).toBeEnabled();
  });
});

// A federated failure has no response body — the callback redirects here
// with `?error=<code>`, so an unrendered code means a silent dead end.
describe('LoginForm federated failure reporting', () => {
  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
  });

  it.each([
    ['registration_closed', 'このインスタンスは新規登録を受け付けていません。管理者に招待を依頼してください。'],
    ['email_already_registered', 'そのメールアドレスは既に登録されています。パスワードでサインインしたあと、設定画面からアカウントを連携してください。'],
    ['email_not_allowed', 'そのメールアドレスではサインインできません。管理者に問い合わせてください。'],
    ['account_inactive', 'アカウントがまだ有効になっていません。承認をお待ちください。'],
  ])('explains ?error=%s', (code, message) => {
    searchParams.current = new URLSearchParams(`error=${code}`);
    render(<LoginForm />);

    expect(screen.getByText(message)).toBeInTheDocument();
  });

  // Protocol/infra faults the visitor can neither diagnose nor act on.
  it.each([
    'idp_error',
    'invalid_state',
    'exchange_failed',
    'oidc_verification_failed',
    'profile_rejected',
    'registration_unavailable',
    'made-up',
  ])('falls back to the generic message for ?error=%s', (code) => {
    searchParams.current = new URLSearchParams(`error=${code}`);
    render(<LoginForm />);

    expect(screen.getByText('サインインを完了できませんでした。もう一度お試しください。')).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(code))).not.toBeInTheDocument();
  });

  it('shows no error banner on a plain visit', () => {
    render(<LoginForm />);

    expect(screen.queryByText(/サインインを完了できませんでした/)).not.toBeInTheDocument();
  });
});

// Google's sign-in branding requires its own mark on the button, and
// lucide ships no Google icon — so the logo is an inline SVG we own.
describe('LoginForm provider brand marks', () => {
  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
  });

  it('draws the Google mark on the Google button', () => {
    useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }] });
    render(<LoginForm />);

    expect(screen.getByRole('button', { name: 'Google でサインイン' }).querySelector('svg')).toBeInTheDocument();
  });

  // A wrong logo is worse than no logo, and falling back to the API's
  // `iconUrl` would leak every visitor to a third-party host before they
  // have chosen to sign in with it.
  it('renders a label-only button for a provider we ship no mark for', () => {
    useAuthProviders.mockReturnValue({ data: [{ name: 'okta', buttonLabel: 'Okta', iconUrl: 'https://okta.example/logo.svg' }] });
    render(<LoginForm />);

    const button = screen.getByRole('button', { name: 'Okta でサインイン' });
    expect(button.querySelector('svg')).not.toBeInTheDocument();
    expect(button.querySelector('img')).not.toBeInTheDocument();
  });
});

describe('LoginForm when a session already exists', () => {
  const emailInput = () => document.querySelector('#email');

  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
  });

  it('replaces the history entry with the continue path instead of showing the form', () => {
    searchParams.current = new URLSearchParams({ continue: '/foo?a=1' });
    useAuth.mockReturnValue(signedIn);
    render(<LoginForm />);

    expect(router.replace).toHaveBeenCalledWith('/foo?a=1');
    expect(router.push).not.toHaveBeenCalled();
    expect(emailInput()).not.toBeInTheDocument();
  });

  it('goes to the user page when there is no continue', () => {
    useAuth.mockReturnValue(signedIn);
    render(<LoginForm />);

    expect(router.replace).toHaveBeenCalledWith('/user/alice');
  });

  it('shows the skeleton, not the form, while the session is being checked', () => {
    useAuth.mockReturnValue({ user: null, isLoading: true, isAuthenticated: true });
    const { container } = render(<LoginForm />);

    expect(emailInput()).not.toBeInTheDocument();
    expect(container.querySelector('.animate-pulse')).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
  });

  // Covers no token at all and a token whose `/auth/me` failed: both leave `user` null.
  it.each([
    ['there is no token', signedOut],
    ['the session check failed', { user: null, isLoading: false, isAuthenticated: true }],
  ])('keeps the form and stays put when %s', (_label, auth) => {
    searchParams.current = new URLSearchParams('continue=/foo');
    useAuth.mockReturnValue(auth);
    render(<LoginForm />);

    expect(emailInput()).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('leaves the navigation after a submit to the submit handler', async () => {
    searchParams.current = new URLSearchParams({ continue: '/foo?a=1#b' });
    loginWithPassword.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    const { rerender } = render(<LoginForm />);

    fireEvent.submit(emailInput()!.closest('form')!);
    useAuth.mockReturnValue(signedIn);
    rerender(<LoginForm />);

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/foo?a=1#b'));
    rerender(<LoginForm />);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('renders the generic message for an ?error= value that names an Object property', () => {
    searchParams.current = new URLSearchParams('error=constructor');
    render(<LoginForm />);

    expect(screen.getByText('サインインを完了できませんでした。もう一度お試しください。')).toBeInTheDocument();
  });
});

describe('LoginForm two-factor step', () => {
  const challenge = { kind: 'two_factor_required', methods: ['totp', 'backup_code'], challengeToken: 'challenge-token-1', expiresIn: 300 };
  const submitPassword = () => fireEvent.submit(document.querySelector('#email')!.closest('form')!);

  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
    localStorage.clear();
    sessionStorage.clear();
  });

  it('switches to the code step and signs in without persisting the challenge', async () => {
    searchParams.current = new URLSearchParams({ continue: '/foo' });
    loginWithPassword.mockResolvedValue(challenge);
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    render(<LoginForm />);

    submitPassword();
    const input = await screen.findByLabelText('確認コード');
    expect(router.push).not.toHaveBeenCalled();
    const persisted = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, window.location.href]);
    expect(persisted).not.toContain('challenge-token-1');

    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/foo'));
    expect(verifyTwoFactor).toHaveBeenCalledWith({ challengeToken: 'challenge-token-1', method: 'totp', code: '123456' });
  });

  it('goes back to the password step on start over', async () => {
    loginWithPassword.mockResolvedValue(challenge);
    render(<LoginForm />);

    submitPassword();
    fireEvent.click(await screen.findByRole('button', { name: '最初からやり直す' }));

    expect(document.querySelector('#password')).toBeInTheDocument();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('returns to an emptied password step with a notice when the challenge expires', async () => {
    vi.useFakeTimers();
    try {
      loginWithPassword.mockResolvedValue(challenge);
      render(<LoginForm />);
      fireEvent.change(document.querySelector('#password')!, { target: { value: 'secret-password' } });

      await act(async () => {
        submitPassword();
      });
      expect(screen.getByLabelText('確認コード')).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(challenge.expiresIn * 1000));

      expect(screen.getByRole('alert')).toHaveTextContent(m['two_factor.expired_notice']());
      expect(document.querySelector('#password')).toHaveValue('');
      expect(router.push).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays on the password step when the sign-in check rejects the request', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'error', message: 'rejected-by-origin' });
    render(<LoginForm />);

    submitPassword();

    expect(await screen.findByText('rejected-by-origin')).toBeInTheDocument();
    expect(document.querySelector('#password')).toBeInTheDocument();
  });

  it('confirms that two-factor authentication was turned off', () => {
    searchParams.current = new URLSearchParams({ notice: 'two_factor_disabled' });
    render(<LoginForm />);

    expect(screen.getByRole('alert')).toHaveTextContent('2 段階認証を無効にしました。もう一度サインインしてください。');
  });
});

describe('LoginForm passkey sign-in', () => {
  const signInWithPasskey = () => screen.getByRole('button', { name: m['passkey.s19']() });
  const press = async () => {
    await act(async () => {
      fireEvent.click(signInWithPasskey());
    });
  };

  beforeEach(() => {
    mockAppInfo({ data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false });
    usable.current = true;
  });

  it('shows the button without any provider, under the password form', () => {
    render(<LoginForm />);
    expect(signInWithPasskey()).toHaveAttribute('type', 'button');
  });

  it.each([
    ['', '/user/alice'],
    ['continue=%2Fwiki%2Fpage', '/wiki/page'],
    ['continue=https%3A%2F%2Fevil.example', '/'],
  ])('goes on to the destination for "%s"', async (query, destination) => {
    searchParams.current = new URLSearchParams(query);
    loginWithPasskey.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    render(<LoginForm />);

    await press();

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(destination);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('keeps the form while storing the session makes the auth state load, and navigates once', async () => {
    let finish!: (value: unknown) => void;
    loginWithPasskey.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const view = render(<LoginForm />);
    await press();

    useAuth.mockReturnValue({ user: null, isLoading: true, isAuthenticated: true });
    view.rerender(<LoginForm />);
    expect(screen.getByLabelText(m['auth.login.password_label']())).toBeInTheDocument();

    useAuth.mockReturnValue(signedIn);
    await act(async () => {
      finish({ kind: 'authenticated', username: 'alice' });
    });

    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('cancels the passkey attempt when another way of signing in is chosen, and ignores its late answer', async () => {
    let finish!: (value: unknown) => void;
    let signal!: AbortSignal;
    loginWithPasskey.mockImplementation((attempt: { signal: AbortSignal }) => {
      signal = attempt.signal;
      return new Promise((resolve) => (finish = resolve));
    });
    loginWithPassword.mockResolvedValue({ kind: 'error', message: 'wrong' });
    render(<LoginForm />);
    await press();

    fireEvent.change(screen.getByLabelText(m['auth.login.email_label']()), { target: { value: 'a@example.com' } });
    fireEvent.change(screen.getByLabelText(m['auth.login.password_label']()), { target: { value: 'pw' } });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText(m['auth.login.password_label']()).closest('form')!);
    });
    expect(signal.aborted).toBe(true);
    await act(async () => {
      finish({ kind: 'interrupted' });
    });

    expect(router.push).not.toHaveBeenCalled();
    expect(signInWithPasskey()).toBeEnabled();
  });

  it('cancels the passkey attempt for a provider button, and takes the navigation back', async () => {
    useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }] });
    buildProviderStartUrl.mockReturnValue(new Promise(() => {}));
    let signal!: AbortSignal;
    loginWithPasskey.mockImplementation((attempt: { signal: AbortSignal }) => {
      signal = attempt.signal;
      return new Promise(() => {});
    });
    const view = render(<LoginForm />);
    await press();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Google でサインイン' }));
    });
    expect(signal.aborted).toBe(true);
    useAuth.mockReturnValue(signedIn);
    view.rerender(<LoginForm />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/user/alice'));
    expect(router.push).not.toHaveBeenCalled();
  });

  it('hides the button on the second-factor step', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 });
    render(<LoginForm />);
    fireEvent.change(screen.getByLabelText(m['auth.login.email_label']()), { target: { value: 'a@example.com' } });
    fireEvent.change(screen.getByLabelText(m['auth.login.password_label']()), { target: { value: 'pw' } });
    await act(async () => {
      fireEvent.submit(screen.getByLabelText(m['auth.login.password_label']()).closest('form')!);
    });

    expect(screen.queryByRole('button', { name: m['passkey.s19']() })).toBeNull();
  });
});

describe('LoginForm on an external-only wiki', () => {
  const externalOnly = { data: makeAppInfo({ canSelfRegister: false, registration: 'external-only' }), isLoading: false, isError: false };
  const google = { data: [{ name: 'google', buttonLabel: 'Google' }] };
  const emailField = () => screen.queryByLabelText(m['auth.login.email_label']());
  const toggle = () => screen.queryByRole('button', { name: m['auth.login.password_toggle']() });

  it('folds the password fields below the provider and passkey buttons, and opens them with the focus on the address', () => {
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(google);
    usable.current = true;
    render(<LoginForm />);

    expect(emailField()).toBeNull();
    expect(registerLink()).toHaveAttribute('href', '/register');
    const names = screen.getAllByRole('button').map((button) => button.textContent);
    expect(names).toEqual([m['auth.providers.sign_in_with']({ provider: 'Google' }), m['passkey.s19'](), m['auth.login.password_toggle']()]);

    fireEvent.click(toggle()!);
    expect(emailField()).toHaveFocus();
    expect(toggle()).toBeNull();
  });

  it.each([
    ['there is no usable provider', { data: [] }],
    ['the provider list could not be read', { data: undefined, isError: true }],
  ])('shows the password fields when %s, passkeys or not', (_label, providers) => {
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(providers);
    usable.current = true;
    render(<LoginForm />);

    expect(emailField()).toBeInTheDocument();
    expect(toggle()).toBeNull();
  });

  it('starts with the password fields open after an authenticator was removed, and says why', () => {
    searchParams.current = new URLSearchParams('notice=two_factor_reset');
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(google);
    render(<LoginForm />);

    expect(emailField()).toBeInTheDocument();
    expect(toggle()).toBeNull();
    expect(screen.getByText(m['auth.login.two_factor_reset_notice']())).toBeInTheDocument();
  });

  it('draws nothing to move until the provider list has answered', () => {
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue({ data: undefined, isLoading: true });
    render(<LoginForm />);

    expect(emailField()).toBeNull();
    expect(toggle()).toBeNull();
  });

  it.each([
    ['open', true],
    ['closed', false],
  ])('keeps the fields open on an %s wiki', (registration, linked) => {
    mockAppInfo({ data: makeAppInfo({ registration: registration as 'open' | 'closed' }), isLoading: false, isError: false });
    useAuthProviders.mockReturnValue(google);
    render(<LoginForm />);

    expect(emailField()).toBeInTheDocument();
    expect(registerLink() !== null).toBe(linked);
  });

  it('names a switched-off provider', () => {
    searchParams.current = new URLSearchParams('error=provider_disabled');
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(google);
    render(<LoginForm />);

    expect(screen.getByText(m['auth.login.federated_error.provider_disabled']())).toBeInTheDocument();
  });
});

describe('LoginForm passkey autofill', () => {
  const openWiki = { data: makeAppInfo({ canSelfRegister: true }), isLoading: false, isError: false };
  const externalOnly = { data: makeAppInfo({ canSelfRegister: false, registration: 'external-only' }), isLoading: false, isError: false };
  const google = { data: [{ name: 'google', buttonLabel: 'Google' }] };
  const emailField = () => screen.getByLabelText(m['auth.login.email_label']());
  const passwordField = () => screen.getByLabelText(m['auth.login.password_label']());
  const signInWithPasskeyButton = () => screen.getByRole('button', { name: m['passkey.s19']() });

  interface Call {
    signal: AbortSignal;
    mode: string | undefined;
    select: () => void;
    finish: (value: unknown) => Promise<void>;
  }
  let calls: Call[];
  const waits = () => calls.filter((call) => call.mode === 'autofill');

  const flush = () => act(async () => {});
  const mount = async () => {
    const view = render(<LoginForm />);
    await flush();
    return view;
  };
  const use = async (event: (element: Element) => void) => {
    event(emailField());
    await flush();
  };
  const submitPassword = async () => {
    fireEvent.change(emailField(), { target: { value: 'a@example.com' } });
    fireEvent.change(passwordField(), { target: { value: 'pw' } });
    await act(async () => {
      fireEvent.submit(passwordField().closest('form')!);
    });
  };

  beforeEach(() => {
    mockAppInfo(openWiki);
    usable.current = true;
    vi.stubGlobal('PublicKeyCredential', { isConditionalMediationAvailable: vi.fn().mockResolvedValue(true) });
    calls = [];
    loginWithPasskey.mockImplementation((attempt: { signal: AbortSignal }, _expected: unknown, ceremony?: { mode: string; onAssertion: () => void }) => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((done) => (resolve = done));
      calls.push({
        signal: attempt.signal,
        mode: ceremony?.mode,
        select: () => act(() => ceremony?.onAssertion()),
        finish: (value) => act(async () => resolve(value)),
      });
      return promise;
    });
  });

  it('marks the address field for passkeys, keeping its label and the buttons usable while waiting', async () => {
    useAuthProviders.mockReturnValue(google);
    await mount();

    expect(waits()).toHaveLength(1);
    expect(emailField()).toHaveAttribute('autocomplete', 'username webauthn');
    expect(passwordField()).toHaveAttribute('autocomplete', 'current-password');
    for (const button of screen.getAllByRole('button')) expect(button).toBeEnabled();
  });

  it('completes a picked passkey and leaves once, although storing it makes the auth state load', async () => {
    searchParams.current = new URLSearchParams('continue=%2Fwiki%2Fpage');
    const view = await mount();
    calls[0]!.select();
    useAuth.mockReturnValue({ user: null, isLoading: true, isAuthenticated: true });
    view.rerender(<LoginForm />);
    expect(emailField()).toBeInTheDocument();

    useAuth.mockReturnValue(signedIn);
    await calls[0]!.finish({ kind: 'authenticated', username: 'alice' });

    expect(router.push).toHaveBeenCalledExactlyOnceWith('/wiki/page');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('does not follow an off-site continue', async () => {
    searchParams.current = new URLSearchParams('continue=https%3A%2F%2Fevil.example');
    await mount();
    calls[0]!.select();
    await calls[0]!.finish({ kind: 'authenticated', username: 'alice' });

    expect(router.push).toHaveBeenCalledExactlyOnceWith('/');
  });

  it.each([
    [{ kind: 'network' }, m['passkey.s28']()],
    [{ kind: 'rate_limited', retryAfterSeconds: 60 }, m['passkey.s27']({ seconds: '60' })],
    [{ kind: 'expired' }, m['passkey.s23']()],
    [{ kind: 'refused' }, m['passkey.s25']()],
  ])('says why a picked passkey did not sign in (%o) and gives the form back', async (failure, text) => {
    await mount();
    calls[0]!.select();
    await calls[0]!.finish({ kind: 'error', message: 'unused', failure });

    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(signInWithPasskeyButton()).toBeEnabled();
  });

  it('says nothing when the wait ends before a passkey is picked, and starts again only from the field', async () => {
    await mount();
    await calls[0]!.finish({ kind: 'cancelled', failure: { kind: 'cancelled' } });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(waits()).toHaveLength(1);
    await use(fireEvent.focus);
    expect(waits()).toHaveLength(2);
  });

  it.each([
    ['pointerdown', (element: Element) => fireEvent.pointerDown(element)],
    ['input', (element: Element) => fireEvent.change(element, { target: { value: 'a' } })],
  ])('starts again on %s', async (_label, event) => {
    await mount();
    await calls[0]!.finish({ kind: 'cancelled' });
    await use(event);

    expect(waits()).toHaveLength(2);
  });

  it('ends the wait for a password sign-in, and does not restart it by itself after the code step', async () => {
    loginWithPassword.mockResolvedValue({ kind: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 });
    await mount();
    await submitPassword();
    expect(calls[0]!.signal.aborted).toBe(true);
    await calls[0]!.finish({ kind: 'error', message: 'late', failure: { kind: 'network' } });
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '最初からやり直す' }));
    await flush();
    expect(waits()).toHaveLength(1);
    await use(fireEvent.focus);
    expect(waits()).toHaveLength(2);
  });

  it('shows the password error, not the passkey one, after a password sign-in took over', async () => {
    let answer!: (value: unknown) => void;
    loginWithPassword.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await mount();
    await submitPassword();
    await calls[0]!.finish({ kind: 'error', message: 'late', failure: { kind: 'network' } });

    expect(screen.getByRole('button', { name: m['auth.login.submitting']() })).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => answer({ kind: 'error', message: 'wrong-password' }));

    expect(screen.getByRole('alert')).toHaveTextContent('wrong-password');
    expect(screen.queryByText(m['passkey.s28']())).toBeNull();
    expect(waits()).toHaveLength(1);
  });

  it('stays stopped while an external sign-in starts, and can start again once that failed', async () => {
    useAuthProviders.mockReturnValue(google);
    let fail!: () => void;
    buildProviderStartUrl.mockReturnValue(new Promise((_resolve, reject) => (fail = () => reject(new Error('no')))));
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Google でサインイン' }));
    });
    expect(calls[0]!.signal.aborted).toBe(true);
    await use(fireEvent.focus);
    expect(waits()).toHaveLength(1);

    await act(async () => fail());
    await use(fireEvent.focus);
    expect(waits()).toHaveLength(2);
  });

  it('ends the wait when another tab signs in', async () => {
    const view = await mount();
    useAuth.mockReturnValue(signedIn);
    view.rerender(<LoginForm />);
    await flush();

    expect(calls[0]!.signal.aborted).toBe(true);
    expect(router.replace).toHaveBeenCalledWith('/user/alice');
  });

  it('ends the wait before the passkey button asks for its own options', async () => {
    await mount();
    let abortedWhenAsked: boolean | undefined;
    loginWithPasskey.mockImplementationOnce(() => {
      abortedWhenAsked = calls[0]!.signal.aborted;
      return new Promise(() => {});
    });
    await act(async () => {
      fireEvent.click(signInWithPasskeyButton());
    });

    expect(abortedWhenAsked).toBe(true);
  });

  it('waits only once the folded password fields are opened', async () => {
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(google);
    await mount();
    expect(waits()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: m['auth.login.password_toggle']() }));
    await flush();
    expect(emailField()).toHaveFocus();
    expect(waits()).toHaveLength(1);
  });

  it.each([
    ['there is no usable provider', { data: [] }],
    ['the provider list could not be read', { data: undefined, isError: true }],
  ])('waits from the start when %s', async (_label, providers) => {
    mockAppInfo(externalOnly);
    useAuthProviders.mockReturnValue(providers);
    await mount();

    expect(waits()).toHaveLength(1);
  });

  it.each([
    ['/app/info', { data: undefined, isLoading: true, isError: false }, { data: [] }],
    ['the provider list', externalOnly, { data: undefined, isLoading: true }],
  ])('does not wait while %s loads', async (_label, appInfo, providers) => {
    mockAppInfo(appInfo);
    useAuthProviders.mockReturnValue(providers);
    await mount();

    expect(waits()).toHaveLength(0);
  });
});

describe('LoginForm while only administrators may use a password', () => {
  const adminsOnly = {
    data: makeAppInfo({ canSelfRegister: false, registration: 'external-only', passwordSignIn: 'admins-only' }),
    isLoading: false,
    isError: false,
  };
  const google = { data: [{ name: 'google', buttonLabel: 'Google' }] };
  const emailField = () => screen.queryByLabelText(m['auth.login.email_label']());
  const toggle = () => screen.queryByRole('button', { name: m['auth.login.password_toggle']() });
  const submitPassword = () => fireEvent.submit(document.querySelector('#email')!.closest('form')!);
  const refusal = (passkey: boolean, providers: { name: string; buttonLabel: string }[]) => ({
    kind: 'error',
    message: m['errors.password_sign_in_not_allowed'](),
    signInMethods: { providers, passkey },
  });

  beforeEach(() => {
    mockAppInfo(adminsOnly);
    useAuthProviders.mockReturnValue(google);
    usable.current = true;
  });

  it('folds the password fields for a wiki with passkeys only too, and opens them on request', () => {
    useAuthProviders.mockReturnValue({ data: [] });
    render(<LoginForm />);

    expect(emailField()).toBeNull();
    fireEvent.click(toggle()!);
    expect(emailField()).toHaveFocus();
  });

  it('after a refusal shows only the ways the account has, with the password folded again', async () => {
    loginWithPassword.mockResolvedValue(refusal(false, [{ name: 'okta', buttonLabel: 'Okta' }]));
    render(<LoginForm />);
    fireEvent.click(toggle()!);

    submitPassword();

    expect(await screen.findByText(m['errors.password_sign_in_not_allowed']())).toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['auth.providers.sign_in_with']({ provider: 'Okta' }) })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['auth.providers.sign_in_with']({ provider: 'Google' }) })).toBeNull();
    expect(screen.queryByRole('button', { name: m['passkey.s19']() })).toBeNull();
    expect(emailField()).toBeNull();
    expect(toggle()).not.toBeNull();
  });

  it('sends a limited session to the setup screen with the destination kept', async () => {
    searchParams.current = new URLSearchParams({ continue: '/oauth/authorize?client_id=cli' });
    loginWithPassword.mockResolvedValue({ kind: 'authenticated', username: 'alice', signInSetupRequired: true });
    render(<LoginForm />);
    fireEvent.click(toggle()!);

    submitPassword();

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/_sign-in-setup?continue=%2Foauth%2Fauthorize%3Fclient_id%3Dcli'));
  });
});
