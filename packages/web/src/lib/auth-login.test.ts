import * as m from '@paraglide/messages.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loginPost, verifyPost, storeTokens, optionsPost, passkeyVerifyPost, authenticate } = vi.hoisted(() => ({
  loginPost: vi.fn(),
  verifyPost: vi.fn(),
  storeTokens: vi.fn(),
  optionsPost: vi.fn(),
  passkeyVerifyPost: vi.fn(),
  authenticate: vi.fn(),
}));
vi.mock('./api-client', () => ({
  apiClient: {
    auth: {
      login: { $post: loginPost },
      'two-factor': { verify: { $post: verifyPost } },
      passkeys: { options: { $post: optionsPost }, verify: { $post: passkeyVerifyPost } },
    },
  },
}));
vi.mock('./passkey-browser', async (importActual) => ({
  ...(await importActual<typeof import('./passkey-browser')>()),
  authenticatePasskey: authenticate,
}));
vi.mock('./auth-token', () => ({ storeTokens }));

import { loginWithPasskey, loginWithPassword, verifyTwoFactor } from './auth-login';
import { mkToken } from './test-utils/mocks';

const respond = (status: number, body: unknown) => ({ status, json: async () => body });
const tokens = { accessToken: 'a', refreshToken: 'r', expiresIn: 3600, user: { id: 'user-a', username: 'alice' } };
const failure = (code: string) => ({ error: { code, message: 'server text' } });

beforeEach(() => {
  loginPost.mockReset();
  verifyPost.mockReset();
  storeTokens.mockReset();
});

describe('loginWithPassword', () => {
  it('stores the pair on 200', async () => {
    loginPost.mockResolvedValue(respond(200, tokens));

    await expect(loginWithPassword('a@example.com', 'pw')).resolves.toEqual({ kind: 'authenticated', username: 'alice' });
    expect(storeTokens).toHaveBeenCalledTimes(1);
    expect(storeTokens).toHaveBeenCalledWith(tokens, 3600);
  });

  it('returns the challenge on 202 and stores nothing', async () => {
    loginPost.mockResolvedValue(respond(202, { status: 'two_factor_required', expiresIn: 300, methods: ['totp'], challengeToken: 't' }));

    await expect(loginWithPassword('a@example.com', 'pw')).resolves.toEqual({
      kind: 'two_factor_required',
      methods: ['totp'],
      challengeToken: 't',
      expiresIn: 300,
    });
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'INVALID_CREDENTIALS', m['errors.invalid_credentials']()],
    [403, 'AUTH_REQUEST_REJECTED', m['errors.auth_request_rejected']()],
    [503, 'APPLICATION_NOT_INSTALLED', m['errors.application_not_installed']()],
  ])('reports %i as an error', async (status, code, message) => {
    loginPost.mockResolvedValue(respond(status, failure(code)));

    await expect(loginWithPassword('a@example.com', 'pw')).resolves.toEqual({ kind: 'error', message });
    expect(storeTokens).not.toHaveBeenCalled();
  });
});

describe('verifyTwoFactor', () => {
  const input = { challengeToken: 't', method: 'totp' as const, code: '123456' };

  it('posts the code and stores the pair on 200 without returning it', async () => {
    verifyPost.mockResolvedValue(respond(200, tokens));

    await expect(verifyTwoFactor(input)).resolves.toEqual({ kind: 'authenticated', username: 'alice' });
    expect(verifyPost).toHaveBeenCalledWith({ json: input });
    expect(storeTokens).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, 'VALIDATION_ERROR', m['errors.validation_error']()],
    [401, 'TWO_FACTOR_INVALID', m['errors.two_factor_invalid']()],
    [403, 'AUTH_REQUEST_REJECTED', m['errors.auth_request_rejected']()],
  ])('reports %i as an error', async (status, code, message) => {
    verifyPost.mockResolvedValue(respond(status, failure(code)));

    await expect(verifyTwoFactor(input)).resolves.toEqual({ kind: 'error', message });
    expect(storeTokens).not.toHaveBeenCalled();
  });
});

describe('expected account', () => {
  const input = { challengeToken: 't', method: 'totp' as const, code: '123456' };
  const signIn = {
    password: (expected: string | null) => loginWithPassword('a@example.com', 'pw', expected),
    code: (expected: string | null) => verifyTwoFactor(input, expected),
  };

  beforeEach(() => {
    loginPost.mockResolvedValue(respond(200, tokens));
    verifyPost.mockResolvedValue(respond(200, tokens));
  });

  it.each(['password', 'code'] as const)('stores the pair when the %s sign-in is the expected user', async (step) => {
    await expect(signIn[step]('user-a')).resolves.toEqual({ kind: 'authenticated', username: 'alice' });
    expect(storeTokens).toHaveBeenCalledExactlyOnceWith(tokens, 3600);
  });

  it.each(['password', 'code'] as const)('stores nothing when the %s sign-in is someone else or cannot be told', async (step) => {
    for (const expected of ['user-b', '', null]) {
      await expect(signIn[step](expected)).resolves.toEqual({ kind: 'account_mismatch' });
    }
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it('returns the challenge on 202 without storing', async () => {
    loginPost.mockResolvedValue(respond(202, { status: 'two_factor_required', expiresIn: 300, methods: ['totp'], challengeToken: 't' }));

    await expect(loginWithPassword('a@example.com', 'pw', 'user-a')).resolves.toMatchObject({ kind: 'two_factor_required' });
    expect(storeTokens).not.toHaveBeenCalled();
  });
});

describe('loginWithPasskey', () => {
  const attempt = (active = { value: true }) => ({
    signal: new AbortController().signal,
    isActive: () => active.value,
    isExpired: () => false,
    setDeadline: vi.fn(),
  });
  const session = (userId: string, access = userId, refresh = userId) => ({
    accessToken: mkToken(access, 'access'),
    refreshToken: mkToken(refresh, 'refresh'),
    expiresIn: 60,
    user: { id: userId, username: 'alice' },
  });

  beforeEach(() => {
    optionsPost.mockReset().mockResolvedValue(respond(200, { challengeToken: 't', expiresIn: 300, options: { challenge: 'c' } }));
    authenticate.mockReset().mockResolvedValue({ id: 'cred' });
    passkeyVerifyPost.mockReset().mockResolvedValue(respond(200, session('user-a')));
  });

  it('stores the pair when nobody in particular is expected, and sets the deadline', async () => {
    const current = attempt();

    await expect(loginWithPasskey(current)).resolves.toEqual({ kind: 'authenticated', username: 'alice' });
    expect(current.setDeadline).toHaveBeenCalledWith(300, expect.any(Number));
    expect(storeTokens).toHaveBeenCalledTimes(1);
  });

  it('stores for the expected account', async () => {
    await expect(loginWithPasskey(attempt(), 'user-a')).resolves.toEqual({ kind: 'authenticated', username: 'alice' });
  });

  it.each([
    ['another account', 'user-b', session('user-a')],
    ['an unknown expectation', null, session('user-a')],
    ['an access token of someone else', 'user-a', session('user-a', 'user-b')],
    ['a refresh token of someone else', 'user-a', session('user-a', 'user-a', 'user-b')],
  ])('stores nothing for %s', async (_label, expected, body) => {
    passkeyVerifyPost.mockResolvedValue(respond(200, body));

    await expect(loginWithPasskey(attempt(), expected)).resolves.toEqual({ kind: 'account_mismatch' });
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it('stores nothing when the tokens disagree with the user, with nobody expected', async () => {
    passkeyVerifyPost.mockResolvedValue(respond(200, session('user-a', 'user-b')));

    await expect(loginWithPasskey(attempt())).resolves.toMatchObject({ kind: 'error' });
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it('passes autofill and its callback to the adapter, and only then', async () => {
    const onAssertion = vi.fn();
    const current = attempt();

    await loginWithPasskey(current, undefined, { mode: 'autofill', onAssertion });
    expect(authenticate).toHaveBeenLastCalledWith({ challenge: 'c' }, current, { onAssertion });

    await loginWithPasskey(current);
    expect(authenticate.mock.lastCall).toEqual([{ challenge: 'c' }, current]);
  });

  it('sends nothing to verify when the assertion fails', async () => {
    authenticate.mockRejectedValue(new DOMException('no', 'NotAllowedError'));

    await expect(loginWithPasskey(attempt(), undefined, { mode: 'autofill' })).resolves.toMatchObject({ kind: 'cancelled' });
    expect(passkeyVerifyPost).not.toHaveBeenCalled();
  });

  it('stores nothing when the attempt was cancelled while the answer was on its way', async () => {
    const active = { value: true };
    passkeyVerifyPost.mockImplementation(async () => {
      active.value = false;
      return respond(200, session('user-a'));
    });

    await expect(loginWithPasskey(attempt(active))).resolves.toMatchObject({ kind: 'interrupted' });
    expect(storeTokens).not.toHaveBeenCalled();
  });
});
