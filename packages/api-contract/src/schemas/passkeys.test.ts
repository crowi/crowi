import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ErrorCodeSchema } from '../errors/codes';
import {
  PasskeyAuthenticationResponseSchema,
  PasskeyCapabilitySchema,
  PasskeyErrorSchema,
  PasskeyNameSchema,
  PasskeyRegistrationAuthorizeRequestSchema,
  PasskeyRegistrationFinishRequestSchema,
  PasskeyTokenSchema,
} from './passkeys';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) => schema.safeParse(value).success;
const b64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64url');

const assertion = () => ({
  id: b64(32),
  rawId: b64(32),
  type: 'public-key',
  response: { clientDataJSON: b64(100), authenticatorData: b64(37), signature: b64(70), userHandle: b64(32) },
  clientExtensionResults: {},
});

describe('passkey schemas', () => {
  it('names every unavailable reason and nothing else', () => {
    for (const reason of ['PUBLIC_URL_UNAVAILABLE', 'INSECURE_ORIGIN', 'INVALID_RP_ID', 'LOCAL_SIGN_IN_DISABLED']) {
      assert.equal(ok(PasskeyCapabilitySchema, { available: false, reason }), true);
    }
    assert.equal(ok(PasskeyCapabilitySchema, { available: true, rpId: 'wiki.example.com', origin: 'https://wiki.example.com' }), true);
    assert.equal(ok(PasskeyCapabilitySchema, { available: false, reason: 'OTHER' }), false);
  });

  it('accepts only canonical base64url of the fixed lengths', () => {
    assert.equal(ok(PasskeyTokenSchema, b64(32)), true);
    assert.equal(ok(PasskeyTokenSchema, b64(31)), false);
    assert.equal(ok(PasskeyTokenSchema, `${b64(32)}=`), false);
    // 43 characters whose last one carries bits that re-encoding would drop.
    assert.equal(ok(PasskeyTokenSchema, `${'A'.repeat(42)}B`), false);
  });

  it('requires id and rawId to match, a user handle, and bounds the blobs', () => {
    assert.equal(ok(PasskeyAuthenticationResponseSchema, assertion()), true);
    assert.equal(ok(PasskeyAuthenticationResponseSchema, { ...assertion(), rawId: b64(31) }), false);
    const { userHandle: _userHandle, ...noHandle } = assertion().response;
    assert.equal(ok(PasskeyAuthenticationResponseSchema, { ...assertion(), response: noHandle }), false);
    assert.equal(ok(PasskeyAuthenticationResponseSchema, { ...assertion(), id: b64(1024), rawId: b64(1024) }), false);
    assert.equal(ok(PasskeyAuthenticationResponseSchema, { ...assertion(), response: { ...assertion().response, signature: b64(8 * 1024 + 1) } }), false);
  });

  it('trims a name and refuses control characters and empties', () => {
    assert.equal(PasskeyNameSchema.parse('  Laptop  '), 'Laptop');
    for (const name of ['', '   ', 'a\nb', 'a'.repeat(81)]) assert.equal(ok(PasskeyNameSchema, name), false);
    assert.equal(ok(PasskeyNameSchema, 'a'.repeat(80)), true);
  });

  it('takes a password proof with an optional factor, or a passkey proof', () => {
    const base = { intentToken: b64(32) };
    assert.equal(ok(PasskeyRegistrationAuthorizeRequestSchema, { ...base, proof: { kind: 'password', password: 'p' } }), true);
    assert.equal(
      ok(PasskeyRegistrationAuthorizeRequestSchema, { ...base, proof: { kind: 'password', password: 'p', factor: { method: 'totp', code: '1' } } }),
      true,
    );
    assert.equal(ok(PasskeyRegistrationAuthorizeRequestSchema, { ...base, proof: { kind: 'passkey', response: assertion() } }), true);
    assert.equal(ok(PasskeyRegistrationAuthorizeRequestSchema, { ...base, proof: { kind: 'session' } }), false);
    assert.equal(ok(PasskeyRegistrationFinishRequestSchema, { intentToken: b64(32), authorization: b64(32), response: {} }), false);
  });

  it('carries the passkey codes in the common error envelope', () => {
    const envelope = (code: string) => ({ error: { code, message: 'x', details: { retryAfterSeconds: 1 } } });
    for (const code of ['PASSKEY_UNAVAILABLE', 'PASSKEY_INVALID', 'PASSKEY_INTENT_INVALID']) {
      assert.equal(ok(ErrorCodeSchema, code), true);
      assert.equal(ok(PasskeyErrorSchema, envelope(code)), true);
    }
    // Only these routes answer them, so they are not codes the web has to word.
    for (const code of ['PAYLOAD_TOO_LARGE', 'FORBIDDEN']) {
      assert.equal(ok(ErrorCodeSchema, code), false);
      assert.equal(ok(PasskeyErrorSchema, envelope(code)), true);
    }
  });
});
