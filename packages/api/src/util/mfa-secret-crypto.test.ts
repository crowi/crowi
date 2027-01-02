import { encrypt, encryptWithKey, resetKeyProvider } from './crypto';
import { decryptMfaSecret, encryptMfaSecret, MfaSecretError, type MfaSecretErrorCode } from './mfa-secret-crypto';

const codeOf = (run: () => unknown): MfaSecretErrorCode => {
  try {
    run();
  } catch (err) {
    if (err instanceof MfaSecretError) return err.code;
    throw err;
  }
  throw new Error('expected a throw');
};

describe('util/mfa-secret-crypto', () => {
  const original = process.env.CROWI_ENCRYPTION_KEY;
  const useKey = (key: string | undefined) => {
    if (key === undefined) delete process.env.CROWI_ENCRYPTION_KEY;
    else process.env.CROWI_ENCRYPTION_KEY = key;
    resetKeyProvider();
  };
  afterEach(() => useKey(original));

  const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

  it.each([
    ['unset', undefined],
    ['of the wrong length', Buffer.alloc(16, 1).toString('base64')],
  ])('refuses to encrypt when the master key is %s', (_label, key) => {
    useKey(key);
    expect(codeOf(() => encryptMfaSecret(SECRET))).toBe('MFA_ENCRYPTION_UNAVAILABLE');
  });

  it('round-trips through an enc:v1: envelope that differs every time', () => {
    const first = encryptMfaSecret(SECRET);
    const second = encryptMfaSecret(SECRET);
    expect(first.startsWith('enc:v1:')).toBe(true);
    expect(first).not.toBe(second);
    expect(decryptMfaSecret(first)).toBe(SECRET);
    expect(decryptMfaSecret(second)).toBe(SECRET);
  });

  it.each([
    ['plaintext', SECRET, 'MFA_SECRET_NOT_ENCRYPTED'],
    ['a missing value', undefined, 'MFA_SECRET_NOT_ENCRYPTED'],
    ['a truncated envelope', 'enc:v1:abc', 'MFA_SECRET_MALFORMED'],
    ['an envelope with an empty part', 'enc:v1:abc::def', 'MFA_SECRET_MALFORMED'],
    ['an envelope under another key', encryptWithKey(SECRET, Buffer.alloc(32, 7)), 'MFA_SECRET_UNDECRYPTABLE'],
  ])('rejects %s instead of returning it', (_label, value, code) => {
    expect(codeOf(() => decryptMfaSecret(value))).toBe(code);
  });

  it('uses a key of its own: a Config value encrypted with the master key does not open', () => {
    expect(codeOf(() => decryptMfaSecret(encrypt(SECRET)))).toBe('MFA_SECRET_UNDECRYPTABLE');
  });

  it('rejects an envelope whose authentication tag was shortened', () => {
    const [enc, version, iv, tag, ct] = encryptMfaSecret(SECRET).split(':');
    const short = Buffer.from(tag, 'base64').subarray(0, 4).toString('base64');
    expect(codeOf(() => decryptMfaSecret([enc, version, iv, short, ct].join(':')))).toBe('MFA_SECRET_UNDECRYPTABLE');
  });
});
