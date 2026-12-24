import type { SecuritySettings, UpdateSecuritySettingsRequest } from '@crowi/api-contract';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mutateAsync, isPendingRef, useAuthProviders, useAdminSecuritySettings } = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  isPendingRef: { value: false },
  useAuthProviders: vi.fn(),
  useAdminSecuritySettings: vi.fn(),
}));
vi.mock('@/lib/use-admin-security', () => ({
  useAdminSecuritySettings,
  useUpdateAdminSecuritySettings: () => ({ mutateAsync, isPending: isPendingRef.value }),
}));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders }));

import { m } from '@paraglide/messages.js';
import AdminAuthPage from './page';
import { RegistrationForm } from './registration-form';

const BASE_SETTINGS: SecuritySettings = {
  registrationMode: 'Open',
  registrationWhiteList: [],
  linkCardEnabled: true,
  htmlSanitizationEnabled: true,
  trustedProxyCidrs: [],
};

beforeEach(() => {
  useAdminSecuritySettings.mockReturnValue({ data: BASE_SETTINGS, isLoading: false, error: null });
  useAuthProviders.mockReturnValue({ data: [], isLoading: false, error: null });
});

afterEach(() => {
  cleanup();
  mutateAsync.mockReset();
  isPendingRef.value = false;
});

const submitButton = () => screen.getByRole('button', { name: m['admin.common.submit']() });
const sentPayload = () => mutateAsync.mock.calls[0][0] as UpdateSecuritySettingsRequest;
const methods = () => screen.getAllByRole('listitem').map((item) => item.textContent);

describe('AdminAuthPage', () => {
  it('lists the password and every provider the login screen offers', () => {
    useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }], isLoading: false, error: null });
    render(<AdminAuthPage />);
    expect(methods()).toEqual([m['admin.auth.method_password'](), 'Google']);
  });

  it('lists the password alone, and where to add a provider, when none is configured', () => {
    render(<AdminAuthPage />);
    expect(methods()).toEqual([m['admin.auth.method_password']()]);
    expect(screen.getByRole('link', { name: m['admin.auth.methods_plugins_link']() })).toHaveAttribute('href', '/admin/plugins');
  });

  it('keeps the registration settings usable when the providers cannot be loaded', () => {
    useAuthProviders.mockReturnValue({ data: undefined, isLoading: false, error: new Error('providers down') });
    render(<AdminAuthPage />);
    expect(screen.getByText('providers down')).toBeTruthy();
    expect(screen.getByRole('combobox')).not.toBeDisabled();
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
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(screen.getByRole('button', { name: m['admin.common.submit_pending']() })).toBeDisabled();
  });
});
