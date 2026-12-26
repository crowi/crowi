import * as m from '@paraglide/messages.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { auth: { 'forgot-password': { $post: post } } } }));

import { ForgotPasswordForm } from './forgot-form';

describe('ForgotPasswordForm passkey notice (AC-16)', () => {
  it('says asking for the mail keeps the keys, before the request and in the result', async () => {
    post.mockResolvedValue({ status: 200 });
    render(<ForgotPasswordForm />);
    expect(screen.getByText(m['passkey.s39']())).toBeInTheDocument();

    const input = screen.getByLabelText(m['auth.forgot.email_label']());
    fireEvent.change(input, { target: { value: 'a@example.com' } });
    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });

    expect(screen.getByText(m['auth.forgot.check_email_body']())).toBeInTheDocument();
    expect(screen.getByText(m['passkey.s39']())).toBeInTheDocument();
  });
});
