import { beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '@paraglide/messages.js';

const { loginPost, verifyPost, storeTokens } = vi.hoisted(() => ({ loginPost: vi.fn(), verifyPost: vi.fn(), storeTokens: vi.fn() }));
vi.mock('./api-client', () => ({ apiClient: { auth: { login: { $post: loginPost }, 'two-factor': { verify: { $post: verifyPost } } } } }));
vi.mock('./auth-token', () => ({ storeTokens }));

import { loginWithPassword, verifyTwoFactor } from './auth-login';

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
