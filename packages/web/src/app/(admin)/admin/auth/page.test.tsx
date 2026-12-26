import type { SecuritySettings, UpdateSecuritySettingsRequest } from '@crowi/api-contract';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mutateAsync, isPendingRef, useAuthProviders, useAdminSecuritySettings, admin, setEnabled, usePasskeyCapability, refetch, passwordSignInScope } =
  vi.hoisted(() => ({
    mutateAsync: vi.fn(),
    isPendingRef: { value: false },
    useAuthProviders: vi.fn(),
    useAdminSecuritySettings: vi.fn(),
    admin: { useAdminAuthProviders: vi.fn(), error: { current: null as Error | null } },
    setEnabled: vi.fn(),
    usePasskeyCapability: vi.fn(),
    refetch: vi.fn(),
    passwordSignInScope: { current: 'all' },
  }));
vi.mock('@/lib/use-admin-security', () => ({
  useAdminPasswordSignIn: () => ({ data: { scope: passwordSignInScope.current } }),
  useAdminSecuritySettings,
  useUpdateAdminSecuritySettings: () => ({ mutateAsync, isPending: isPendingRef.value }),
}));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders }));
vi.mock('@/lib/use-admin-auth-providers', async (importActual) => ({
  AuthProviderRequestError: (await importActual<typeof import('@/lib/use-admin-auth-providers')>()).AuthProviderRequestError,
  useAdminAuthProviders: admin.useAdminAuthProviders,
  useSetAuthProviderEnabled: () => ({ mutate: setEnabled, reset: vi.fn(), isPending: false, error: admin.error.current }),
}));
vi.mock('@/lib/use-passkeys', () => ({ usePasskeyCapability }));
// Both read with a query client of their own; their place on the page is what is checked here.
vi.mock('./password-sign-in-card', () => ({ PasswordSignInCard: () => <div data-testid="password-sign-in" /> }));
vi.mock('./two-factor-requirement-card', () => ({ TwoFactorRequirementCard: () => <div data-testid="two-factor-requirement" /> }));

import * as m from '@paraglide/messages.js';
import { AuthProviderRequestError } from '@/lib/use-admin-auth-providers';
import AdminAuthPage from './page';
import { RegistrationForm } from './registration-form';

const BASE_SETTINGS: SecuritySettings = {
  registrationMode: 'Open',
  registrationWhiteList: [],
  linkCardEnabled: true,
  htmlSanitizationEnabled: true,
  trustedProxyCidrs: [],
  registrationMethods: 'all',
};

const provider = (overrides: Record<string, unknown> = {}) => ({
  name: 'google',
  plugin: '@crowi/plugin-google',
  kind: 'oidc',
  buttonLabel: 'Google',
  configured: true,
  syncsExternalRoles: false,
  directory: 'absent',
  enabled: true,
  linkedUsers: 0,
  usersWithoutOtherSignIn: 0,
  usersNeedingSetup: 0,
  ...overrides,
});

const listing = (items: unknown[], canSendPasswordReset = true, extra: Record<string, unknown> = {}) =>
  admin.useAdminAuthProviders.mockReturnValue({
    data: { items, canSendPasswordReset, passwordSignInScope: 'all', passkeyAvailable: false, ...extra },
    isLoading: false,
    error: null,
    refetch,
  });

beforeEach(() => {
  useAdminSecuritySettings.mockReturnValue({ data: BASE_SETTINGS, isLoading: false, error: null });
  useAuthProviders.mockReturnValue({ data: [], isLoading: false, error: null });
  listing([]);
  usePasskeyCapability.mockReturnValue({ capability: null });
  admin.error.current = null;
  passwordSignInScope.current = 'all';
  setEnabled.mockReset();
});

afterEach(() => {
  cleanup();
  mutateAsync.mockReset();
  isPendingRef.value = false;
});

const submitButton = () => screen.getByRole('button', { name: m['admin.common.submit']() });
const sentPayload = () => mutateAsync.mock.calls[0][0] as UpdateSecuritySettingsRequest;
const methods = () => screen.getAllByRole('listitem').map((item) => item.textContent);
const toggleOf = (name: string) => screen.getByRole('switch', { name: m['admin.auth.provider_switch_label']({ provider: name }) });

describe('AdminAuthPage', () => {
  it('orders the cards as sign-in methods, password sign-in, registration, then the two-step verification requirement', () => {
    render(<AdminAuthPage />);

    const methodList = screen.getAllByRole('listitem')[0];
    const password = screen.getByTestId('password-sign-in');
    const registration = screen.getAllByRole('combobox')[0];
    const requirement = screen.getByTestId('two-factor-requirement');
    expect(methodList.compareDocumentPosition(password)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(password.compareDocumentPosition(registration)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(registration.compareDocumentPosition(requirement)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('lists the password and every registered provider with a switch, set up or not', () => {
    listing([provider(), provider({ name: 'okta', buttonLabel: 'Okta', configured: false, enabled: false })]);
    render(<AdminAuthPage />);

    expect(methods()[0]).toBe(m['admin.auth.method_password']());
    expect(toggleOf('Google')).toHaveAttribute('aria-checked', 'true');
    expect(toggleOf('Okta')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(m['admin.auth.provider_unconfigured'](), { exact: false })).toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(2);
  });

  it.each([
    ['the wiki can use them, whatever this browser can', { available: true }, true],
    ['the wiki cannot use them', { available: false, reason: 'INSECURE_ORIGIN' }, false],
    ['the answer is not there', null, false],
  ])('shows a passkey row only when %s', (_label, capability, shown) => {
    usePasskeyCapability.mockReturnValue({ capability, serverAvailable: false, usable: false });
    render(<AdminAuthPage />);

    expect(methods()).toEqual([m['admin.auth.method_password'](), ...(shown ? [m['admin.auth.method_passkey']()] : [])]);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('switches on at once, and asks before switching off', async () => {
    listing([provider({ linkedUsers: 24, usersWithoutOtherSignIn: 3 }), provider({ name: 'okta', buttonLabel: 'Okta', enabled: false })]);
    render(<AdminAuthPage />);

    fireEvent.click(toggleOf('Okta'));
    expect(setEnabled).toHaveBeenLastCalledWith({ name: 'okta', enabled: true });

    fireEvent.click(toggleOf('Google'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(m['admin.auth.disable_linked']({ count: 24 }));
    expect(dialog).toHaveTextContent(m['admin.auth.disable_without_other']({ count: 3 }));
    expect(refetch).toHaveBeenCalled();
    expect(setEnabled).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: m['admin.auth.disable_confirm']() }));
    expect(setEnabled).toHaveBeenLastCalledWith({ name: 'google', enabled: false });
  });

  it.each([
    [true, m['admin.auth.disable_recoverable']()],
    [false, m['admin.auth.disable_stranded']()],
  ])('says how people get back in when password reset mail can be sent: %s', (canSendPasswordReset, text) => {
    listing([provider({ linkedUsers: 2, usersWithoutOtherSignIn: 2 })], canSendPasswordReset);
    render(<AdminAuthPage />);
    fireEvent.click(toggleOf('Google'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(text);
  });

  it('leaves out the counts when nobody is linked', () => {
    listing([provider()]);
    render(<AdminAuthPage />);
    fireEvent.click(toggleOf('Google'));
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(m['admin.auth.disable_linked']({ count: 0 }));
  });

  it('shows why a switch was refused', () => {
    admin.error.current = new Error(m['errors.would_lock_out_self']());
    render(<AdminAuthPage />);
    expect(screen.getByText(m['errors.would_lock_out_self']())).toBeInTheDocument();
  });

  it('warns that registration is stopped when external-only has no usable provider', () => {
    useAdminSecuritySettings.mockReturnValue({ data: { ...BASE_SETTINGS, registrationMethods: 'external-only' }, isLoading: false, error: null });
    render(<AdminAuthPage />);
    expect(screen.getByText(m['admin.auth.external_only_broken']())).toBeInTheDocument();
  });

  it('says why external-only cannot be chosen, and notes open registration by any external account', () => {
    const { unmount } = render(<AdminAuthPage />);
    expect(screen.getByText(m['admin.auth.external_only_unavailable']())).toBeInTheDocument();
    expect(screen.queryByText(m['admin.auth.open_to_any_external']())).toBeNull();
    unmount();

    useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }] });
    render(<AdminAuthPage />);
    expect(screen.getByText(m['admin.auth.open_to_any_external']())).toBeInTheDocument();
    expect(screen.queryByText(m['admin.auth.external_only_unavailable']())).toBeNull();
  });

  it('fixes the registration methods at external-only while only administrators may use a password', () => {
    passwordSignInScope.current = 'admins-only';
    render(<AdminAuthPage />);

    const methods = screen.getAllByRole('combobox')[1];
    expect(methods).toBeDisabled();
    expect(methods).toHaveTextContent(m['admin.auth.registration_methods_external']());
    expect(screen.getByText(m['errors.password_sign_in_admins_only']())).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
  });

  describe('switching a provider off while only administrators may use a password', () => {
    const open = (counts: Record<string, number>, options: { canReset?: boolean; passkey?: boolean; other?: boolean } = {}) => {
      const { canReset = true, passkey = true, other = false } = options;
      listing([provider({ linkedUsers: 5, ...counts }), ...(other ? [provider({ name: 'okta', buttonLabel: 'Okta' })] : [])], canReset, {
        passwordSignInScope: 'admins-only',
        passkeyAvailable: passkey,
      });
      render(<AdminAuthPage />);
      fireEvent.click(toggleOf('Google'));
      return screen.getByRole('alertdialog');
    };

    it('says who is left without a way in, how those with another account get in, and who has to set one up', () => {
      const dialog = open({ usersWithoutOtherSignIn: 2, usersNeedingSetup: 3 }, { other: true });

      expect(dialog).toHaveTextContent(m['admin.auth.disable_no_way_in']({ count: 2 }));
      expect(dialog).toHaveTextContent(m['admin.auth.disable_no_way_in_other_provider']());
      expect(dialog).toHaveTextContent(m['admin.auth.disable_recoverable_setup']());
      expect(dialog).toHaveTextContent(m['admin.auth.disable_needs_setup']({ count: 3 }));
      expect(dialog).not.toHaveTextContent(m['admin.auth.disable_without_other']({ count: 2 }));
    });

    it('leaves out the other account when there is none, and keeps the stranded wording without reset mail', () => {
      const dialog = open({ usersWithoutOtherSignIn: 2 }, { canReset: false });

      expect(dialog).not.toHaveTextContent(m['admin.auth.disable_no_way_in_other_provider']());
      expect(dialog).toHaveTextContent(m['admin.auth.disable_stranded']());
      expect(dialog).not.toHaveTextContent(m['admin.auth.disable_needs_setup']({ count: 0 }));
    });
  });

  it('keeps the wording of everyone for the provider counts', () => {
    listing([provider({ linkedUsers: 2, usersWithoutOtherSignIn: 2 })]);
    render(<AdminAuthPage />);
    fireEvent.click(toggleOf('Google'));

    expect(screen.getByRole('alertdialog')).toHaveTextContent(m['admin.auth.disable_without_other']({ count: 2 }));
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(m['admin.auth.disable_no_way_in']({ count: 2 }));
  });

  it('says what to do when the last external account is refused while only administrators may use a password', () => {
    listing([provider()], true, { passwordSignInScope: 'admins-only' });
    admin.error.current = new AuthProviderRequestError(m['errors.no_usable_provider'](), undefined, 'NO_USABLE_PROVIDER');
    render(<AdminAuthPage />);

    expect(screen.getByText(m['admin.auth.disable_last_while_admins_only']())).toBeInTheDocument();
  });

  it('keeps the registration settings usable when the providers cannot be loaded', () => {
    admin.useAdminAuthProviders.mockReturnValue({ data: undefined, isLoading: false, error: new Error('providers down'), refetch });
    render(<AdminAuthPage />);
    expect(screen.getByText('providers down')).toBeTruthy();
    expect(screen.getAllByRole('combobox')[0]).not.toBeDisabled();
  });
});

describe('RegistrationForm', () => {
  it('a whitelist-only change sends only registrationWhiteList; a whitespace-only edit sends nothing', async () => {
    mutateAsync.mockResolvedValueOnce({ ...BASE_SETTINGS, registrationWhiteList: ['example.com'] });
    render(<RegistrationForm settings={BASE_SETTINGS} />);
    const textarea = screen.getByRole('textbox');

    fireEvent.change(textarea, { target: { value: '  \n\n ' } });
    expect(submitButton()).toBeDisabled();

    fireEvent.change(textarea, { target: { value: ' example.com \r\n' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(sentPayload()).toEqual({ registrationWhiteList: ['example.com'] });
  });

  it('clearing the whitelist is sent explicitly as an empty array', async () => {
    mutateAsync.mockResolvedValueOnce({ ...BASE_SETTINGS, registrationWhiteList: [] });
    render(<RegistrationForm settings={{ ...BASE_SETTINGS, registrationWhiteList: ['example.com'] }} />);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(sentPayload()).toEqual({ registrationWhiteList: [] });
  });

  it('shows what the server stored and has nothing left to send after a save', async () => {
    mutateAsync.mockResolvedValueOnce({ ...BASE_SETTINGS, registrationWhiteList: ['example.com'] });
    render(<RegistrationForm settings={BASE_SETTINGS} />);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' example.com \n\n' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(screen.getByText(m['admin.auth.success_saved']())).toBeTruthy());
    expect(screen.getByRole('textbox')).toHaveValue('example.com');
    expect(submitButton()).toBeDisabled();
  });

  it('keeps the input after a failure so that it can be sent again', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('boom'));
    render(<RegistrationForm settings={BASE_SETTINGS} />);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'example.com' } });
    fireEvent.click(submitButton());

    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
    expect(screen.getByRole('textbox')).toHaveValue('example.com');
    expect(submitButton()).not.toBeDisabled();
  });

  it('disables the inputs while saving', () => {
    isPendingRef.value = true;
    render(<RegistrationForm settings={BASE_SETTINGS} />);
    expect(screen.getByRole('textbox')).toBeDisabled();
    for (const select of screen.getAllByRole('combobox')) expect(select).toBeDisabled();
    expect(screen.getByRole('button', { name: m['admin.common.submit_pending']() })).toBeDisabled();
  });
});
