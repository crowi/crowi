import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

const { get, post, verifyTwoFactor, storeTokens, router } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  verifyTwoFactor: vi.fn(),
  storeTokens: vi.fn(),
  router: { push: vi.fn() },
}));
vi.mock('@/lib/api-client', () => ({ apiClient: { auth: { 'reset-password': { $get: get, $post: post } } } }));
vi.mock('@/lib/auth-login', () => ({ verifyTwoFactor }));
vi.mock('@/lib/auth-token', () => ({ storeTokens }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams('token=reset-token') }));

import { ResetPasswordForm } from './reset-form';

const respond = (status: number, body: unknown) => ({ status, json: async () => body });
const challenge = { status: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 };

const submitPassword = async () => {
  const input = screen.getByLabelText(m['auth.reset.password_label']());
  fireEvent.change(input, { target: { value: 'new-password' } });
  await act(async () => {
    fireEvent.submit(input.closest('form')!);
  });
};

beforeEach(() => {
  get.mockResolvedValue(respond(200, {}));
  post.mockReset();
  verifyTwoFactor.mockReset();
  storeTokens.mockReset();
  router.push.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ResetPasswordForm', () => {
  it('says to sign in another way when no session is issued', async () => {
    post.mockResolvedValue(respond(200, { user: { username: 'alice' }, signInMethodRequired: true }));
    render(<ResetPasswordForm />);

    await submitPassword();

    expect(screen.getByText(m['auth.sign_in_method_required.body']())).toBeInTheDocument();
    expect(storeTokens).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('goes to the setup screen with a limited session', async () => {
    post.mockResolvedValue(respond(200, { accessToken: 'a', expiresIn: 60, user: { username: 'alice' }, signInSetupRequired: true }));
    render(<ResetPasswordForm />);

    await submitPassword();

    expect(router.push).toHaveBeenCalledWith('/_sign-in-setup');
  });

  it('signs in directly on 200', async () => {
    post.mockResolvedValue(respond(200, { accessToken: 'a', expiresIn: 60, user: { username: 'alice' } }));
    render(<ResetPasswordForm />);

    await submitPassword();

    expect(storeTokens).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith('/user/alice');
  });

  it('asks for the code on 202 and leaves token storage to the verify call', async () => {
    post.mockResolvedValue(respond(202, challenge));
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    render(<ResetPasswordForm />);

    await submitPassword();
    const input = screen.getByLabelText(m['two_factor.code_label']());
    fireEvent.change(input, { target: { value: '123456' } });
    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });

    expect(router.push).toHaveBeenCalledWith('/user/alice');
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it('returns to the password step when the challenge expires', async () => {
    vi.useFakeTimers();
    post.mockResolvedValue(respond(202, challenge));
    render(<ResetPasswordForm />);

    await submitPassword();
    act(() => vi.advanceTimersByTime(300_000));

    expect(screen.getByLabelText(m['auth.reset.password_label']())).toBeInTheDocument();
    expect(screen.getByText(m['two_factor.expired_notice']())).toBeInTheDocument();
  });

  it('explains a rejected sign-in check', async () => {
    post.mockResolvedValue(respond(403, { error: { code: 'AUTH_REQUEST_REJECTED', message: 'x' } }));
    render(<ResetPasswordForm />);

    await submitPassword();

    expect(screen.getByText(m['errors.auth_request_rejected']())).toBeInTheDocument();
  });
});

describe('ResetPasswordForm passkey notice', () => {
  it('says the keys are removed before sending and on the code step', async () => {
    post.mockResolvedValue(respond(202, challenge));
    render(<ResetPasswordForm />);
    expect(screen.getByText(m['passkey.s40']())).toBeInTheDocument();

    await submitPassword();

    expect(screen.getByText(m['passkey.s40']())).toBeInTheDocument();
  });
});
