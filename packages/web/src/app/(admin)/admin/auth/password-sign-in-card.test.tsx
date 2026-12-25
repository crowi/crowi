import type { PasswordSignInStatusResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkAccessToken } from '@/lib/test-utils/mocks';
import { errorBody, fakeApi, json } from '@/lib/test-utils/passkeys';
import { useSetAuthProviderEnabled } from '@/lib/use-admin-auth-providers';
import { PasswordSignInCard } from './password-sign-in-card';

const URL_PATH = '/api/admin/auth/password-sign-in';

const status = (extra: Partial<PasswordSignInStatusResponse> = {}): PasswordSignInStatusResponse => ({
  scope: 'all',
  canEnable: true,
  hasUsableProvider: true,
  passkeyAvailable: true,
  usersWithoutSignInMethod: 0,
  adminsWithoutPassword: 0,
  canSendPasswordReset: true,
  ...extra,
});

let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;

beforeEach(() => {
  localStorage.setItem('accessToken', mkAccessToken('admin'));
  localStorage.setItem('refreshToken', mkAccessToken('admin'));
  routes = { [`GET ${URL_PATH}`]: () => json(status()) };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  overwriteGetLocale(() => 'ja');
  localStorage.clear();
});

const renderCard = (beside?: ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PasswordSignInCard />
      {beside}
    </QueryClientProvider>,
  );
function SwitchProviderOn() {
  const setEnabled = useSetAuthProviderEnabled();
  return (
    <button type="button" onClick={() => setEnabled.mutate({ name: 'google', enabled: true })}>
      switch google on
    </button>
  );
}
const serve = (extra: Partial<PasswordSignInStatusResponse>) => {
  routes[`GET ${URL_PATH}`] = () => json(status(extra));
};
const everyone = () => screen.findByRole('radio', { name: m['admin.auth.password_sign_in_all']() });
const adminsOnly = () => screen.getByRole('radio', { name: m['admin.auth.password_sign_in_admins_only']() });
const save = () => screen.getByRole('button', { name: m['admin.common.submit']() });
const sent = () => server.sent('PUT', URL_PATH);

describe('password sign-in card', () => {
  it('shows the current value and the number of people with no other way in, zero included', async () => {
    renderCard();

    expect(await everyone()).toBeChecked();
    expect(screen.getByText(m['admin.auth.password_sign_in_count']({ count: 0 }))).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves the limit to administrators', async () => {
    routes[`PUT ${URL_PATH}`] = () => json(status({ scope: 'admins-only' }));
    renderCard();
    await everyone();

    fireEvent.click(adminsOnly());
    fireEvent.click(save());

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({ scope: 'admins-only' });
    expect(await screen.findByText(m['admin.auth.success_saved']())).toBeInTheDocument();
  });

  it('does not let the limit be saved while its conditions are not met, and says why', async () => {
    serve({ canEnable: false, adminsWithoutPassword: 2, canSendPasswordReset: false });
    renderCard();
    await everyone();

    expect(screen.getByText(m['admin.auth.password_sign_in_admins_without_password']({ count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(m['admin.auth.password_sign_in_no_reset_mail']())).toBeInTheDocument();
    expect(save()).not.toBeDisabled();
    fireEvent.click(adminsOnly());
    expect(save()).toBeDisabled();
  });

  it('says that neither an external account nor a passkey can be used', async () => {
    serve({ canEnable: false, hasUsableProvider: false, passkeyAvailable: false });
    renderCard();
    await everyone();

    expect(screen.getByText(m['admin.auth.password_sign_in_blocked']())).toBeInTheDocument();
  });

  it('warns when the external accounts are gone, leaves the value, and still lets it be saved again', async () => {
    serve({ scope: 'admins-only', canEnable: false, hasUsableProvider: false });
    renderCard();
    await everyone();

    expect(adminsOnly()).toBeChecked();
    expect(screen.getByText(m['admin.auth.password_sign_in_no_provider']())).toBeInTheDocument();
    expect(save()).not.toBeDisabled();
  });

  it('reads the conditions again after a provider is switched on the same page', async () => {
    serve({ canEnable: false, hasUsableProvider: false, passkeyAvailable: false });
    routes['PATCH /api/admin/auth/providers/google'] = () => json({ name: 'google', enabled: true });
    renderCard(<SwitchProviderOn />);
    await everyone();
    expect(screen.getByText(m['admin.auth.password_sign_in_blocked']())).toBeInTheDocument();

    serve({ passkeyAvailable: false });
    fireEvent.click(screen.getByRole('button', { name: 'switch google on' }));

    await waitFor(() => expect(screen.queryByText(m['admin.auth.password_sign_in_blocked']())).toBeNull());
    fireEvent.click(adminsOnly());
    expect(save()).not.toBeDisabled();
  });

  it('offers to go back to everyone when the stored value cannot be read', async () => {
    routes[`GET ${URL_PATH}`] = () => json(errorBody('INTERNAL_SERVER_ERROR'), 500);
    routes[`PUT ${URL_PATH}`] = () => json(status());
    renderCard();

    fireEvent.click(await screen.findByRole('button', { name: m['admin.auth.password_sign_in_back_to_all']() }));

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({ scope: 'all' });
  });

  // 320px wraps only when nothing is held on one line; the long counts and the labels are the content at risk.
  it.each(['ja', 'en'] as const)('shows its texts in %s, long counts included, in wrapping elements', async (locale) => {
    overwriteGetLocale(() => locale);
    serve({ usersWithoutSignInMethod: 123456789 });
    renderCard();
    await everyone();

    expect(screen.getByText(m['admin.auth.password_sign_in_count']({ count: 123456789 }))).toHaveClass('break-words');
    for (const radio of screen.getAllByRole('radio')) expect(radio.nextElementSibling).toHaveClass('min-w-0', 'break-words');
  });
});
