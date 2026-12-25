import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

const { post, verifyTwoFactor, storeTokens, router } = vi.hoisted(() => ({
  post: vi.fn(),
  verifyTwoFactor: vi.fn(),
  storeTokens: vi.fn(),
  router: { push: vi.fn() },
}));
vi.mock('@/lib/api-client', () => ({ apiClient: { auth: { activate: { $post: post } } } }));
vi.mock('@/lib/auth-login', () => ({ verifyTwoFactor }));
vi.mock('@/lib/auth-token', () => ({ storeTokens }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams('token=activation-token') }));

import { ActivateForm } from './activate-form';

const respond = (status: number, body: unknown) => ({ status, json: async () => body });
const challenge = { status: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 };

const renderForm = async () => {
  await act(async () => {
    render(<ActivateForm />);
  });
};

beforeEach(() => {
  post.mockReset();
  verifyTwoFactor.mockReset();
  storeTokens.mockReset();
  router.push.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ActivateForm', () => {
  it('says to sign in another way when no session is issued', async () => {
    post.mockResolvedValue(respond(200, { user: { username: 'alice' }, signInMethodRequired: true }));
    await renderForm();

    expect(screen.getByText(m['auth.sign_in_method_required.body']())).toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['auth.sign_in_method_required.link']() })).toHaveAttribute('href', '/login');
    expect(storeTokens).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('goes to the setup screen with a limited session', async () => {
    post.mockResolvedValue(respond(200, { accessToken: 'a', expiresIn: 60, user: { username: 'alice' }, signInSetupRequired: true }));
    await renderForm();

    expect(storeTokens).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/_sign-in-setup');
  });

  it('asks for the code on 202, activating only once', async () => {
    post.mockResolvedValue(respond(202, challenge));
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    await renderForm();

    const input = screen.getByLabelText(m['two_factor.code_label']());
    fireEvent.change(input, { target: { value: '123456' } });
    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });

    expect(router.push).toHaveBeenCalledWith('/user/alice');
    expect(storeTokens).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('ends at the sign-in link when the challenge expires instead of spinning', async () => {
    vi.useFakeTimers();
    post.mockResolvedValue(respond(202, challenge));
    await renderForm();

    act(() => vi.advanceTimersByTime(300_000));

    expect(screen.getByText(m['two_factor.expired_signin_notice']())).toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['auth.common.back_to_signin']() })).toHaveAttribute('href', '/login');
    expect(screen.queryByText(m['auth.activate.loading']())).not.toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, 'ACTIVATION_ALREADY_COMPLETED', m['errors.activation_already_completed']()],
    [403, 'AUTH_REQUEST_REJECTED', m['errors.auth_request_rejected']()],
  ])('explains %i inside the invalid-link view', async (status, code, message) => {
    post.mockResolvedValue(respond(status, { error: { code, message: 'x' } }));
    await renderForm();

    expect(screen.getByText(m['auth.activate.invalid_title']())).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
  });
});
