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
vi.mock('@/lib/api-client', () => ({ apiClient: { invite: { accept: { $get: get, $post: post } } } }));
vi.mock('@/lib/auth-login', () => ({ verifyTwoFactor }));
vi.mock('@/lib/auth-token', () => ({ storeTokens }));
vi.mock('next/navigation', () => ({ useRouter: () => router, useSearchParams: () => new URLSearchParams('token=invite-token') }));

import { AcceptInviteForm } from './accept-form';

const respond = (status: number, body: unknown) => ({ status, json: async () => body });
const challenge = { status: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 };

const submitForm = async () => {
  await act(async () => {
    fireEvent.submit(screen.getByLabelText(m['auth.invite_accept.username_label']()).closest('form')!);
  });
};

beforeEach(() => {
  get.mockResolvedValue(respond(200, { email: 'a@example.com' }));
  post.mockReset();
  verifyTwoFactor.mockReset();
  storeTokens.mockReset();
  router.push.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('AcceptInviteForm', () => {
  it('says to sign in another way when no session is issued', async () => {
    post.mockResolvedValue(respond(200, { user: { username: 'alice' }, signInMethodRequired: true }));
    await act(async () => {
      render(<AcceptInviteForm />);
    });

    await submitForm();

    expect(screen.getByText(m['auth.sign_in_method_required.body']())).toBeInTheDocument();
    expect(storeTokens).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('asks for the code on 202 and navigates after verification', async () => {
    post.mockResolvedValue(respond(202, challenge));
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    render(<AcceptInviteForm />);

    await submitForm();
    const input = screen.getByLabelText(m['two_factor.code_label']());
    fireEvent.change(input, { target: { value: '123456' } });
    await act(async () => {
      fireEvent.submit(input.closest('form')!);
    });

    expect(router.push).toHaveBeenCalledWith('/user/alice');
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it('ends at the sign-in link when the challenge expires, without accepting again', async () => {
    vi.useFakeTimers();
    post.mockResolvedValue(respond(202, challenge));
    render(<AcceptInviteForm />);

    await submitForm();
    act(() => vi.advanceTimersByTime(300_000));

    expect(screen.getByText(m['two_factor.expired_signin_notice']())).toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['auth.common.back_to_signin']() })).toHaveAttribute('href', '/login');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, 'INVITE_ALREADY_ACCEPTED', m['errors.invite_already_accepted']()],
    [403, 'AUTH_REQUEST_REJECTED', m['errors.auth_request_rejected']()],
  ])('explains %i', async (status, code, message) => {
    post.mockResolvedValue(respond(status, { error: { code, message: 'x' } }));
    render(<AcceptInviteForm />);

    await submitForm();

    expect(screen.getByText(message)).toBeInTheDocument();
  });
});
