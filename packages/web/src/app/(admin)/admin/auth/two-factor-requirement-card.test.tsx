import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorBody, fakeApi, json, signInAs } from '@/lib/test-utils/passkeys';

const { loginWithPassword } = vi.hoisted(() => ({ loginWithPassword: vi.fn() }));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'admin-1', email: 'admin@example.com' } }), authKeys: { all: ['auth'] } }));
vi.mock('@/components/passkey/passkey-sign-in', () => ({ PasskeySignIn: () => null }));

import { TwoFactorRequirementCard } from './two-factor-requirement-card';

const PATH = '/api/admin/security/two-factor-requirement';
const MET = { encryption: true, twoFactor: true, backupCodes: true, recentSignIn: true };
const requirement = (required: boolean, conditions: Partial<typeof MET> = {}) => ({ required, conditions: { ...MET, ...conditions }, usersToBeAsked: 3 });

let current: ReturnType<typeof requirement>;
let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;

beforeEach(() => {
  signInAs('admin-1');
  current = requirement(false);
  routes = {
    [`GET ${PATH}`]: () => json(current),
    [`PUT ${PATH}`]: (request) => {
      current = { ...current, required: (request.body as { required: boolean }).required };
      return json(current);
    },
    'GET /api/me/two-factor': () => json({ enabled: true, required: false }),
    'GET /api/auth/passkeys/capability': () => json({ available: false, reason: 'INSECURE_ORIGIN' }),
  };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderCard = async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TwoFactorRequirementCard />
    </QueryClientProvider>,
  );
  return screen.findByRole('switch', { name: m['admin.auth.two_factor_switch']() });
};
const sent = () => server.sent('PUT', PATH).map((request) => request.body);
const signInButton = () => screen.queryByRole('button', { name: m['admin.auth.two_factor_sign_in_again']() });

describe('TwoFactorRequirementCard', () => {
  it('shows the number of accounts and the way back, and lists the conditions while off', async () => {
    const toggle = await renderCard();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(m['admin.auth.two_factor_users_to_be_asked']({ count: 3 }))).toBeInTheDocument();
    expect(screen.getByText(m['admin.auth.two_factor_way_back']())).toBeInTheDocument();
    expect(screen.getByText(m['admin.auth.two_factor_switch_description']())).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(
      [
        m['admin.auth.two_factor_condition_encryption'](),
        m['admin.auth.two_factor_condition_own'](),
        m['admin.auth.two_factor_condition_backup'](),
        m['admin.auth.two_factor_condition_recent'](),
      ].map((label) => label + m['admin.auth.two_factor_condition_met']()),
    );
    expect(signInButton()).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(sent()).toEqual([{ required: true }]));
    expect(server.sent('PUT', PATH)[0].credentials).toBe('include');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it.each(['encryption', 'twoFactor', 'backupCodes'] as const)('cannot be turned on while %s is not met', async (name) => {
    current = requirement(false, { [name]: false });
    const toggle = await renderCard();
    expect(toggle).toBeDisabled();
    expect(screen.getByText(m['admin.auth.two_factor_condition_unmet'](), { exact: false })).toBeInTheDocument();
  });

  it('asks to sign in again on the spot when only that is missing, and leaves turning it on to the administrator', async () => {
    current = requirement(false, { recentSignIn: false });
    loginWithPassword.mockImplementation(async () => {
      current = requirement(false);
      return { kind: 'authenticated', username: 'admin' };
    });
    const toggle = await renderCard();
    expect(toggle).not.toBeDisabled();
    expect(signInButton()).toBeInTheDocument();

    fireEvent.click(toggle);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(m['admin.auth.two_factor_sign_in_again_lead']({ email: 'admin@example.com' }))).toBeInTheDocument();
    fireEvent.change(await within(dialog).findByLabelText(m['auth.login.password_label']()), { target: { value: 'pw' } });
    fireEvent.click(within(dialog).getByRole('button', { name: m['auth.login.submit']() }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(signInButton()).toBeNull());
    expect(sent()).toEqual([]);
  });

  it.each(['encryption', 'twoFactor', 'backupCodes', 'recentSignIn'] as const)('turns off without signing in again while %s is not met', async (name) => {
    current = requirement(true, { [name]: false });
    const toggle = await renderCard();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(toggle).not.toBeDisabled();
    expect(screen.queryByText(m['admin.auth.two_factor_conditions_heading']())).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() => expect(sent()).toEqual([{ required: false }]));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows why turning it on was refused and reads the conditions again', async () => {
    routes[`PUT ${PATH}`] = () => {
      current = requirement(false, { backupCodes: false });
      return json(errorBody('TWO_FACTOR_REQUIREMENT_NOT_MET', { unmet: ['backupCodes'] }), 409);
    };
    const toggle = await renderCard();
    fireEvent.click(toggle);

    expect(await screen.findByText(m['errors.two_factor_requirement_not_met']())).toBeInTheDocument();
    await waitFor(() => expect(toggle).toBeDisabled());
  });
});
