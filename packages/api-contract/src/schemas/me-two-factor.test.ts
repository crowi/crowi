import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TwoFactorAcknowledgeRequestSchema,
  TwoFactorAcknowledgeResponseSchema,
  TwoFactorFactorRequestSchema,
  TwoFactorSelfServiceErrorSchema,
  TwoFactorStatusResponseSchema,
} from './me-two-factor';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) => schema.safeParse(value).success;

describe('me-two-factor schemas', () => {
  const factor = { password: 'p', method: 'totp', code: '1' };

  it('bounds password and code, and closes the method enum', () => {
    assert.equal(ok(TwoFactorFactorRequestSchema, factor), true);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, password: '' }), false);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, password: 'p'.repeat(256) }), true);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, password: 'p'.repeat(257) }), false);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, code: '' }), false);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, code: 'c'.repeat(64) }), true);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, code: 'c'.repeat(65) }), false);
    assert.equal(ok(TwoFactorFactorRequestSchema, { ...factor, method: 'sms' }), false);
  });

  it('accepts every self-service error code and no other', () => {
    for (const code of [
      'VALIDATION_ERROR',
      'AUTH_REQUEST_REJECTED',
      'FORBIDDEN',
      'CURRENT_PASSWORD_INVALID',
      'TWO_FACTOR_CODE_INVALID',
      'TWO_FACTOR_ALREADY_ENABLED',
      'TWO_FACTOR_NOT_ENABLED',
      'TWO_FACTOR_ENROLLMENT_EXPIRED',
      'TWO_FACTOR_PASSWORD_REQUIRED',
      'TWO_FACTOR_ENCRYPTION_UNAVAILABLE',
      'TWO_FACTOR_RATE_LIMITED',
      'TWO_FACTOR_CONFIRMATION_REQUIRED',
      'TWO_FACTOR_COOKIE_BLOCKED',
      'TWO_FACTOR_REQUIRED',
    ]) {
      assert.equal(ok(TwoFactorSelfServiceErrorSchema, { error: { code, message: 'm' } }), true, code);
    }
    assert.equal(ok(TwoFactorSelfServiceErrorSchema, { error: { code: 'INTERNAL_ERROR', message: 'm' } }), false);
  });

  it('binds an acknowledgement to a code set', () => {
    assert.equal(ok(TwoFactorAcknowledgeRequestSchema, { backupCodesGeneratedAt: '2026-01-01T00:00:00.000Z' }), true);
    assert.equal(ok(TwoFactorAcknowledgeRequestSchema, {}), false);
    assert.equal(ok(TwoFactorAcknowledgeResponseSchema, { backupCodesConfirmed: false }), true);
  });

  it('describes the status response', () => {
    const status = {
      enabled: false,
      enabledAt: null,
      backupCodesRemaining: 0,
      backupCodesConfirmed: false,
      hasPassword: true,
      encryptionAvailable: true,
      required: false,
      setupRequired: false,
    };
    assert.equal(ok(TwoFactorStatusResponseSchema, status), true);
    assert.equal(ok(TwoFactorStatusResponseSchema, { ...status, backupCodesRemaining: -1 }), false);
  });
});
