import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilityHere, errorBody, fakeApi, json, passkey, signInAs, statusBody, stubPasskeySupport } from '@/lib/test-utils/passkeys';

vi.mock('@/lib/auth-login', () => ({ loginWithPassword: vi.fn() }));

import { RecentSignIn } from './recent-sign-in';

let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;
let keys: ReturnType<typeof passkey>[];

const status = (required: boolean, enabled: boolean) => () => json({ required, enabled });

beforeEach(() => {
  stubPasskeySupport();
  signInAs('user-a');
  keys = [];
  routes = {
    'GET /api/me/two-factor': status(false, false),
    'GET /api/auth/passkeys/capability': () => json(capabilityHere()),
    'GET /api/me/passkeys': () => json(statusBody(keys)),
  };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const renderForm = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RecentSignIn ownerId="user-a" currentEmail="a@example.com" onSignedIn={vi.fn()} onCancel={vi.fn()} />
    </QueryClientProvider>,
  );
const password = () => screen.queryByLabelText(m['auth.login.password_label']());
const passkeyButton = () => screen.queryByRole('button', { name: m['passkey.s19']() });
const setupLink = () => screen.queryByRole('link', { name: m['me.two_factor.setup_heading']() });

describe('RecentSignIn and required two-step verification', () => {
  it.each([
    ['the requirement is off and it is not set up', false, false],
    ['the requirement is off and it is set up', false, true],
    ['the requirement is on and it is set up', true, true],
  ])('offers the password while %s', async (_label, required, enabled) => {
    routes['GET /api/me/two-factor'] = status(required, enabled);
    renderForm();
    await waitFor(() => expect(password()).toBeInTheDocument());
    expect(setupLink()).toBeNull();
  });

  it('offers only a passkey, and no password, when there is a usable one', async () => {
    routes['GET /api/me/two-factor'] = status(true, false);
    keys = [passkey('p1', 'Laptop')];
    renderForm();
    await waitFor(() => expect(passkeyButton()).toBeInTheDocument());
    expect(password()).toBeNull();
    expect(setupLink()).toBeNull();
  });

  it('says to set it up first, in a new tab, when there is no passkey to use here', async () => {
    routes['GET /api/me/two-factor'] = status(true, false);
    keys = [passkey('p1', 'Elsewhere', { usableHere: false })];
    renderForm();
    await waitFor(() => expect(setupLink()).toBeInTheDocument());
    expect(screen.getByText(m['errors.two_factor_setup_required']())).toBeInTheDocument();
    expect(setupLink()).toHaveAttribute('href', '/me?tab=security');
    expect(setupLink()).toHaveAttribute('target', '_blank');
    expect(password()).toBeNull();
    expect(passkeyButton()).toBeNull();
  });

  it('shows the password form once another tab has set it up', async () => {
    routes['GET /api/me/two-factor'] = status(true, false);
    renderForm();
    await waitFor(() => expect(setupLink()).toBeInTheDocument());

    routes['GET /api/me/two-factor'] = status(true, true);
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' })));
    await waitFor(() => expect(password()).toBeInTheDocument());
  });

  it('shows no password form before the status is read, nor when it cannot be read', async () => {
    routes['GET /api/me/two-factor'] = () => json(errorBody('INTERNAL_ERROR'), 500);
    renderForm();
    expect(password()).toBeNull();
    const retry = await screen.findByRole('button', { name: m['common.retry']() });
    expect(screen.getByText(m['me.two_factor.load_failed']())).toBeInTheDocument();
    expect(password()).toBeNull();

    routes['GET /api/me/two-factor'] = status(false, false);
    act(() => retry.click());
    await waitFor(() => expect(password()).toBeInTheDocument());
    expect(server.sent('GET', '/api/me/two-factor').length).toBeGreaterThan(1);
  });
});
