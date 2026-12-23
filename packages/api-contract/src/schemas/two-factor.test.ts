import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AuthRequestRejectedErrorSchema, TwoFactorChallengeResponseSchema, TwoFactorInvalidErrorSchema, TwoFactorVerifyRequestSchema } from './two-factor';

const request = { challengeToken: 'token', method: 'totp', code: '123456' };

test('the 202 body carries the status, lifetime, methods and token', () => {
  const body = { status: 'two_factor_required', expiresIn: 300, methods: ['totp', 'backup_code'], challengeToken: 'token' };
  assert.equal(TwoFactorChallengeResponseSchema.safeParse(body).success, true);
  assert.equal(TwoFactorChallengeResponseSchema.safeParse({ ...body, methods: ['sms'] }).success, false);
  assert.equal(TwoFactorChallengeResponseSchema.safeParse({ ...body, expiresIn: 0 }).success, false);
});

test('the verify request bounds the token, method and code', () => {
  assert.equal(TwoFactorVerifyRequestSchema.safeParse(request).success, true);
  assert.equal(TwoFactorVerifyRequestSchema.safeParse({ ...request, challengeToken: '' }).success, false);
  assert.equal(TwoFactorVerifyRequestSchema.safeParse({ ...request, challengeToken: 'x'.repeat(257) }).success, false);
  assert.equal(TwoFactorVerifyRequestSchema.safeParse({ ...request, method: 'webauthn' }).success, false);
  assert.equal(TwoFactorVerifyRequestSchema.safeParse({ ...request, code: '' }).success, false);
  assert.equal(TwoFactorVerifyRequestSchema.safeParse({ ...request, code: 'x'.repeat(65) }).success, false);
});

test('the error schemas pin their codes', () => {
  assert.equal(TwoFactorInvalidErrorSchema.safeParse({ error: { code: 'TWO_FACTOR_INVALID', message: 'm' } }).success, true);
  assert.equal(TwoFactorInvalidErrorSchema.safeParse({ error: { code: 'AUTH_REQUEST_REJECTED', message: 'm' } }).success, false);
  assert.equal(AuthRequestRejectedErrorSchema.safeParse({ error: { code: 'AUTH_REQUEST_REJECTED', message: 'm' } }).success, true);
});
