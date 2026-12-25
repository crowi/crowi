import type { AdminUserListItem, ResetTwoFactorResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real dialog, hook and sign-in form; only the server, the session and the providers are stubbed.
const { post, loginWithPassword, verifyTwoFactor, tokenUserId } = vi.hoisted(() => ({
  post: vi.fn(),
  loginWithPassword: vi.fn(),
  verifyTwoFactor: vi.fn(),
  tokenUserId: { current: 'admin-1' },
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: { users: { ':id': { 'reset-two-factor': { $post: post } } } },
    // Read by the sign-in form: two-step verification is not required here.
    me: { 'two-factor': { $get: async () => ({ status: 200, json: async () => ({ required: false, enabled: false }) }) } },
  },
}));
vi.mock('@/lib/auth-login', () => ({ loginWithPassword, verifyTwoFactor }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'admin-1', email: 'admin@example.com' } }) }));
vi.mock('@/lib/use-token-user-id', () => ({ useTokenUserId: () => tokenUserId.current }));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders: () => ({ data: [{ name: 'google', buttonLabel: 'Google' }] }) }));
vi.mock('@/components/passkey/passkey-sign-in', () => ({ PasskeySignIn: () => null }));

import { TwoFactorResetDialog } from './two-factor-reset-dialog';

const USER: AdminUserListItem = {
  _id: 'u1',
  id: 'u1',
  username: 'dave',
  name: 'Dave',
  email: 'dave@example.com',
  image: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  admin: false,
  linkedProviders: ['google', 'saml'],
  home: { state: 'done', code: null },
  twoFactor: { enabled: true, passkeyCount: 1, backupCodesSaved: true },
};

const onOpenChange = vi.fn();
const ui = () => (
  <QueryClientProvider client={new QueryClient()}>
    <TwoFactorResetDialog user={USER} onOpenChange={onOpenChange} />
  </QueryClientProvider>
);

const reply = (status: number, body: unknown) => ({ status, json: async () => body });
const recentAuth = () => reply(409, { error: { code: 'PASSKEY_RECENT_AUTH_REQUIRED', message: 'Sign in again' } });
const removed = (overrides: Partial<Extract<ResetTwoFactorResponse, { removed: true }>> = {}) =>
  reply(200, { removed: true, auditRecorded: true, mail: 'sent', linkedProviders: ['google'], ...overrides });

const reasonField = () => screen.getByLabelText(m['admin.users.two_factor.reason_label']());
const submit = (reason = 'lost phone') => {
  fireEvent.change(reasonField(), { target: { value: reason } });
  fireEvent.click(screen.getByRole('button', { name: m['admin.users.two_factor.submit']() }));
};
const signIn = async () => {
  fireEvent.change(await screen.findByLabelText(m['auth.login.password_label']()), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: m['auth.login.submit']() }));
};
const shows = (text: string) => screen.findByText(text);

beforeEach(() => {
  vi.clearAllMocks();
  tokenUserId.current = 'admin-1';
});

afterEach(cleanup);

describe('TwoFactorResetDialog', () => {
  it('says what goes, what stays and which linked accounts remain', () => {
    render(ui());

    for (const text of [
      m['admin.users.two_factor.title'](),
      m['admin.users.two_factor.removes']({ name: 'Dave' }),
      m['admin.users.two_factor.keeps'](),
      m['admin.users.two_factor.linked']({ providers: 'Google, saml' }),
      m['admin.users.two_factor.confirm_identity'](),
      m['admin.users.two_factor.reason_help'](),
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
  });

  it('sends nothing on cancel or a blank reason', () => {
    render(ui());

    submit('   ');
    expect(screen.getByRole('alert')).toHaveTextContent(m['admin.users.two_factor.reason_required']());
    fireEvent.click(screen.getByRole('button', { name: m['admin.users.action.confirm_cancel']() }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('signs in again as the same account and resends the reason once', async () => {
    post.mockResolvedValueOnce(recentAuth()).mockResolvedValueOnce(removed());
    loginWithPassword.mockResolvedValue({ kind: 'authenticated' });
    render(ui());

    submit();
    await shows(m['admin.users.two_factor.sign_in_again']({ email: 'admin@example.com' }));
    expect(screen.getByText(m['admin.users.two_factor.cannot_sign_in']())).toBeInTheDocument();
    await signIn();

    await shows(m['admin.users.two_factor.done']({ name: 'Dave' }));
    expect(loginWithPassword).toHaveBeenCalledWith('admin@example.com', 'secret', 'admin-1');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][0]).toEqual({ param: { id: 'u1' }, json: { reason: 'lost phone' } });
  });

  it.each([
    ['a wrong password', { kind: 'error', message: 'The email or password is incorrect.' }, 'The email or password is incorrect.'],
    ['another account', { kind: 'account_mismatch' }, m['passkey.s21']()],
  ])('does not resend after %s and keeps the reason', async (_label, result, message) => {
    post.mockResolvedValueOnce(recentAuth());
    loginWithPassword.mockResolvedValue(result);
    render(ui());

    submit();
    await signIn();

    await shows(message);
    expect(post).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: m['passkey.s35.cancel']() }));
    expect(reasonField()).toHaveValue('lost phone');
  });

  it('resends once only after the confirmation code is accepted', async () => {
    post.mockResolvedValueOnce(recentAuth()).mockResolvedValueOnce(removed());
    loginWithPassword.mockResolvedValue({ kind: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 });
    verifyTwoFactor.mockResolvedValueOnce({ kind: 'error', message: 'The code is incorrect.' }).mockResolvedValueOnce({ kind: 'authenticated' });
    render(ui());
    const sendCode = async () => {
      fireEvent.change(await screen.findByLabelText(m['two_factor.code_label']()), { target: { value: '123456' } });
      fireEvent.click(screen.getByRole('button', { name: m['two_factor.submit']() }));
    };

    submit();
    await signIn();
    await sendCode();
    await shows('The code is incorrect.');
    expect(post).toHaveBeenCalledTimes(1);
    await sendCode();

    await shows(m['admin.users.two_factor.done']({ name: 'Dave' }));
    expect(verifyTwoFactor).toHaveBeenLastCalledWith({ challengeToken: 't', method: 'totp', code: '123456' }, 'admin-1');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('waits for the administrator when the server asks to sign in a second time', async () => {
    post.mockResolvedValue(recentAuth());
    loginWithPassword.mockResolvedValue({ kind: 'authenticated' });
    render(ui());

    submit();
    await signIn();

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    await shows(m['admin.users.two_factor.sign_in_again']({ email: 'admin@example.com' }));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'a removal with every warning',
      removed({ mail: 'failed', auditRecorded: false, linkedProviders: null }),
      [m['admin.users.two_factor.mail_failed'](), m['admin.users.two_factor.audit_failed'](), m['admin.users.two_factor.linked_unknown']()],
    ],
    ['a clean removal', removed(), [m['admin.users.two_factor.mail_sent'](), m['admin.users.two_factor.linked']({ providers: 'Google' })]],
    ['nothing to remove', reply(200, { removed: false }), [m['admin.users.two_factor.nothing']({ name: 'Dave' })]],
    ['the own account', reply(409, { error: { code: 'CANNOT_RESET_SELF' } }), [m['admin.users.two_factor.self']()]],
    ['a missing account', reply(404, { error: { code: 'NOT_FOUND' } }), [m['admin.users.action.user_not_found']()]],
    ['a server error', reply(500, {}), [m['admin.users.two_factor.unknown']()]],
  ])('reports %s', async (_label, response, messages) => {
    post.mockResolvedValue(response);
    render(ui());

    submit();

    for (const text of messages) await shows(text);
  });

  it('reports an unknown result when the request never answered', async () => {
    post.mockRejectedValue(new Error('timeout'));
    render(ui());

    submit();

    await shows(m['admin.users.two_factor.unknown']());
  });

  it('shows another refusal in the confirm step with the reason kept', async () => {
    post.mockResolvedValue(reply(403, { error: { code: 'ADMIN_REQUIRED' } }));
    render(ui());

    submit();

    await shows(m['errors.admin_required']());
    expect(reasonField()).toHaveValue('lost phone');
  });

  it('closes, dropping the reason, when the stored account changes', () => {
    const view = render(ui());

    tokenUserId.current = 'admin-2';
    view.rerender(ui());

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
