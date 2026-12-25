import * as m from '@paraglide/messages.js';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilityHere, errorBody, fakeApi, json, registrationResponse, signInAs, stubPasskeySupport, tokenPair } from '@/lib/test-utils/passkeys';

const { router, search } = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn() },
  search: { current: new URLSearchParams() },
}));
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => search.current }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(async () => registrationResponse),
  WebAuthnAbortService: { cancelCeremony: vi.fn() },
}));

import SignInSetupPage from './page';

const user = { id: 'user-a', username: 'alice', name: 'Alice', email: 'alice@example.com' };
const LONG_LABEL = 'The Very Long Name Of The Company Single Sign-On Service For Everybody';

let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;
let setupRequired: boolean;

const me = () => json({ user, ...(setupRequired ? { signInSetupRequired: true } : {}) });

beforeEach(() => {
  stubPasskeySupport();
  router.replace.mockReset();
  search.current = new URLSearchParams({ continue: '/oauth/authorize?client_id=cli' });
  setupRequired = true;
  signInAs('user-a');
  routes = {
    'GET /api/auth/me': me,
    'GET /api/auth/providers': () => json({ providers: [{ name: 'google', buttonLabel: LONG_LABEL }] }),
    'GET /api/auth/passkeys/capability': () => json(capabilityHere()),
  };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  overwriteGetLocale(() => 'ja');
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })}>
      <SignInSetupPage />
    </QueryClientProvider>,
  );
const linkButton = () => screen.findByRole('button', { name: m['me.two_factor.link_heading']({ provider: LONG_LABEL }) });
const logoutButton = () => screen.getByRole('button', { name: m['header.user_dropdown_logout']() });

describe('sign-in method setup screen', () => {
  it('offers both ways, and a way out, keeping a long provider name wrapping', async () => {
    renderPage();

    expect(await linkButton()).toHaveClass('whitespace-normal', 'wrap-anywhere');
    expect(await screen.findByRole('button', { name: m['passkey.s12']() })).toBeInTheDocument();
    expect(logoutButton()).toBeInTheDocument();
    expect(screen.queryByText(m['auth.sign_in_setup.no_method']())).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('says there is no way to set up when neither can be used', async () => {
    routes['GET /api/auth/providers'] = () => json({ providers: [] });
    routes['GET /api/auth/passkeys/capability'] = () => json({ available: false, reason: 'INSECURE_ORIGIN' });
    renderPage();

    expect(await screen.findByText(m['auth.sign_in_setup.no_method']())).toBeInTheDocument();
    expect(logoutButton()).toBeInTheDocument();
  });

  it('starts a link with the destination the visitor had', async () => {
    routes['POST /api/auth/providers/google/link-start'] = () => json(errorBody('INTERNAL_SERVER_ERROR'), 500);
    renderPage();

    fireEvent.click(await linkButton());

    expect(await screen.findByText(m['me.linked_accounts.link_failed']())).toBeInTheDocument();
    expect(server.sent('POST', '/api/auth/providers/google/link-start')[0].body).toEqual({ continuePath: '/oauth/authorize?client_id=cli' });
  });

  it('asks for the password and a code when two-step verification is on, and sends the destination with them', async () => {
    routes['POST /api/auth/providers/google/link-start'] = (request) =>
      (request.body as { factor?: unknown }).factor
        ? json(errorBody('TWO_FACTOR_CODE_INVALID'), 400)
        : json(errorBody('TWO_FACTOR_CONFIRMATION_REQUIRED'), 409);
    renderPage();

    fireEvent.click(await linkButton());
    fireEvent.change(await screen.findByLabelText(m['me.two_factor.password_label']()), { target: { value: 'pw' } });
    fireEvent.change(screen.getByLabelText(m['me.two_factor.factor_code_label']()), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: m['me.two_factor.link_confirm']() }));

    await waitFor(() => expect(server.sent('POST', '/api/auth/providers/google/link-start')).toHaveLength(2));
    expect(server.sent('POST', '/api/auth/providers/google/link-start')[1].body).toEqual({
      factor: { password: 'pw', method: 'totp', code: '123456' },
      continuePath: '/oauth/authorize?client_id=cli',
    });
  });

  it('asks for the proof in the passkey dialog', async () => {
    routes['POST /api/me/passkeys/registration/start'] = () => json({ intentToken: 'intent', expiresIn: 300, proofOptions: null, totpEnabled: true });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: m['passkey.s12']() }));

    expect(await screen.findByLabelText(m['me.two_factor.password_label']())).toBeInTheDocument();
    expect(screen.getByLabelText(m['me.two_factor.factor_code_label']())).toBeInTheDocument();
  });

  it('shows that it is set up after a passkey is registered, and goes on to the destination', async () => {
    routes['POST /api/me/passkeys/registration/start'] = () => json({ intentToken: 'A'.repeat(43), expiresIn: 300, proofOptions: null, totpEnabled: false });
    routes['POST /api/me/passkeys/registration/authorize'] = () => json({ authorization: 'A'.repeat(43), expiresIn: 300, options: { challenge: 'c' } });
    routes['POST /api/me/passkeys/registration/finish'] = () => {
      setupRequired = false;
      return json({ ...tokenPair('user-a'), passkeys: [] });
    };
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: m['passkey.s12']() }));
    const password = await screen.findByLabelText(m['me.two_factor.password_label']());
    fireEvent.change(password, { target: { value: 'pw' } });
    fireEvent.submit(password.closest('form')!);
    await screen.findByLabelText(m['passkey.s15.label']());
    fireEvent.click(screen.getByRole('button', { name: m['passkey.s15.save']() }));

    expect(await screen.findByText(m['auth.sign_in_setup.done']())).toBeInTheDocument();
    expect(server.sent('POST', '/api/me/passkeys/registration/finish')).toHaveLength(1);
    expect(localStorage.getItem('accessToken')).toBe(tokenPair('user-a').accessToken);
    fireEvent.click(screen.getByRole('button', { name: m['auth.sign_in_setup.continue']() }));
    expect(router.replace).toHaveBeenCalledWith('/oauth/authorize?client_id=cli');
  });

  it('confirms a returned link, then shows that it is set up and goes on to the destination', async () => {
    search.current = new URLSearchParams({ continue: '/some/page', provider: 'google', link_completion: 'code-1' });
    routes['GET /api/auth/providers/google/link-completions/code-1'] = () => json({ provider: 'google' });
    routes['POST /api/auth/providers/google/link-completions/code-1'] = () => {
      setupRequired = false;
      return json({ result: 'linked', tokens: { ...tokenPair('user-a'), user } });
    };
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: m['me.linked_accounts.confirm.link_action']() }));
    fireEvent.click(await screen.findByRole('button', { name: m['me.linked_accounts.confirm.close_action']() }));

    expect(await screen.findByText(m['auth.sign_in_setup.done']())).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: m['auth.sign_in_setup.continue']() }));
    expect(router.replace).toHaveBeenCalledWith('/some/page');
  });

  it('keeps the limited session and says so when the provider sign-in failed', async () => {
    search.current = new URLSearchParams({ provider: 'google', link: 'link_failed' });
    renderPage();

    expect(await screen.findByText(m['me.linked_accounts.link_failed']())).toBeInTheDocument();
    expect(await linkButton()).toBeInTheDocument();
  });

  it('notices a setup finished in another tab', async () => {
    renderPage();
    await linkButton();

    setupRequired = false;
    window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));

    expect(await screen.findByText(m['auth.sign_in_setup.done']())).toBeInTheDocument();
  });

  it('goes straight on for a session with nothing to set up, ignoring a continue back here', async () => {
    search.current = new URLSearchParams({ continue: '/_sign-in-setup?x=1' });
    setupRequired = false;
    renderPage();

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/user/alice'));
  });

  it('does not follow a destination on another origin', async () => {
    search.current = new URLSearchParams({ continue: 'https://evil.example/' });
    setupRequired = false;
    renderPage();

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
  });
});
