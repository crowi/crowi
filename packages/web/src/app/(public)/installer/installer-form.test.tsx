import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';
import { InstallerForm } from './installer-form';

const createAdmin = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClient: { installer: { createAdmin: { $post: createAdmin } } } }));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword: vi.fn() }));

describe('InstallerForm', () => {
  afterEach(() => createAdmin.mockReset());

  it('says so when the API refuses the input', async () => {
    createAdmin.mockResolvedValue(Response.json({ error: { code: 'VALIDATION_ERROR', message: 'Validation failed' } }, { status: 400 }));
    const { container } = render(<InstallerForm />);

    fireEvent.change(screen.getByLabelText(m['installer.username_label']()), { target: { value: 'alex.smith' } });
    fireEvent.submit(container.querySelector('form')!);

    expect(await screen.findByText(m['errors.validation_error']())).toBeInTheDocument();
  });
});
