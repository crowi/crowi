import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

const { createAdmin, loginWithPassword } = vi.hoisted(() => ({ createAdmin: vi.fn(), loginWithPassword: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { installer: { createAdmin: { $post: createAdmin } } } }));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword }));

import { InstallerForm } from './installer-form';

afterEach(cleanup);

describe('InstallerForm', () => {
  it('says so when the API refuses the input', async () => {
    createAdmin.mockResolvedValue(Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Validation failed' } }, { status: 400 }));
    const { container } = render(<InstallerForm />);

    fireEvent.change(screen.getByLabelText(m['installer.username_label']()), { target: { value: 'alex.smith' } });
    fireEvent.submit(container.querySelector('form')!);

    expect(await screen.findByText(m['errors.validation_error']())).toBeInTheDocument();
  });

  it.each([
    [{ kind: 'authenticated', username: 'admin' }, '/admin?welcome=installed'],
    [{ kind: 'error', message: 'no' }, '/login'],
    [{ kind: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 }, '/login'],
  ])('lands according to %o', async (loginResult, destination) => {
    createAdmin.mockResolvedValue({ status: 200, json: async () => ({ status: 'ok' }) });
    loginWithPassword.mockResolvedValue(loginResult);
    const replace = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, replace } as unknown as Location);
    const { container } = render(<InstallerForm />);

    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(replace).toHaveBeenCalledWith(destination));
  });
});
