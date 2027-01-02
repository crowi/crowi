import type { TokenPayload } from 'src/util/jwt';

import type { UserDocument } from './user';
import { hasMfaAssurance, readUserAuthenticationState } from './user-authentication-state';

describe('models/user-authentication-state', () => {
  it.each(['otp', 'recovery', 'hwk', 'swk'])('counts %s as a second factor', (method) => {
    expect(hasMfaAssurance(['pwd', method])).toBe(true);
  });

  it('does not count first factors, unknown values or a missing list', () => {
    expect(hasMfaAssurance(['pwd', 'activation', 'invite', 'ext', 'totp'])).toBe(false);
    expect(hasMfaAssurance([])).toBe(false);
    expect(hasMfaAssurance(undefined)).toBe(false);
  });

  it('types amr and authTime on a web-session payload', () => {
    const payload: TokenPayload = { userId: 'u', email: 'u@example.com', type: 'access', amr: ['pwd', 'otp'], authTime: 1 };
    expect(payload.type).toBe('access');
  });

  it('normalises a row with none of the fields', () => {
    expect(readUserAuthenticationState({} as UserDocument)).toEqual({
      authVersion: 0,
      mfaFenceVersion: 0,
      passwordResetGeneration: 0,
      activationGeneration: 0,
      lastUsedTotpStep: null,
      mfaAttempts: { windowStartedAt: null, count: 0 },
      mfaChallenges: [],
      mfa: { totp: null },
    });
  });

  it('reads unselected secrets of an enrolled user as null and []', () => {
    const enabledAt = new Date();
    const user = { mfa: { totp: { enabledAt } } } as unknown as UserDocument;
    expect(readUserAuthenticationState(user).mfa.totp).toEqual({
      enabledAt,
      secretEncrypted: null,
      backupCodeHashes: [],
      backupCodesGeneratedAt: null,
      backupCodesConfirmedAt: null,
      pendingEnrollment: null,
    });
  });
});
