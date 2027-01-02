import type { Types } from 'mongoose';

import type { UserDocument } from 'src/models/user';
import { hasMfaAssurance } from 'src/models/user-authentication-state';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';

import { buildAssuranceAmr, completeInteractiveAuth } from './interactive-auth';

describe('service/interactive-auth', () => {
  const User = () => crowi.model('User');
  let userId: Types.ObjectId;

  beforeAll(async () => {
    ({
      user: { _id: userId },
    } = await createTestUser({ name: 'Interactive', username: 'interactive-auth', email: 'interactive-auth@example.com' }));
  });

  const load = async () => (await User().findById(userId)) as UserDocument;
  const complete = (user: UserDocument, origin: string | undefined, now = new Date()) =>
    completeInteractiveAuth(crowi, {
      user,
      source: { kind: 'password', amr: ['pwd'] },
      challengePurpose: 'login',
      bindingSecret: 'binding',
      requestOrigin: { origin, host: 'wiki.test' },
      now,
    });
  const challenges = async () => ((await User().collection.findOne({ _id: userId }))!.mfaChallenges as unknown[] | undefined) ?? [];

  it('returns a pair carrying amr and authTime for an account without two-factor, whatever the Origin', async () => {
    const now = new Date();
    const result = await complete(await load(), undefined, now);
    expect(result.kind).toBe('tokens');
    if (result.kind !== 'tokens') return;
    const jwtUtil = createJwtUtil(crowi);
    expect(jwtUtil.verifyToken(result.tokens.refreshToken, 'refresh')).toMatchObject({ amr: ['pwd'], authTime: Math.floor(now.getTime() / 1000) });
    expect(jwtUtil.verifyToken(result.tokens.accessToken, 'access')).toMatchObject({ amr: ['pwd'] });
  });

  it('signs a verified passkey in with amr webauthn and no challenge, two-factor enrolled or not', async () => {
    await enrollTotpForTest(crowi, userId);
    const now = new Date();
    const result = await completeInteractiveAuth(crowi, {
      user: await load(),
      source: { kind: 'webauthn' },
      challengePurpose: 'login',
      bindingSecret: '',
      requestOrigin: { origin: undefined, host: 'wiki.test' },
      now,
    });
    expect(result.kind).toBe('tokens');
    if (result.kind !== 'tokens') return;
    expect(createJwtUtil(crowi).verifyToken(result.tokens.accessToken, 'access')).toMatchObject({
      amr: ['webauthn'],
      authTime: Math.floor(now.getTime() / 1000),
    });
    expect(await challenges()).toEqual([]);
    expect(hasMfaAssurance(['webauthn'])).toBe(true);
    await User().collection.updateOne({ _id: userId }, { $unset: { 'mfa.totp': '' } });
  });

  it('issues one challenge and no tokens for an enrolled account', async () => {
    await enrollTotpForTest(crowi, userId);
    const result = await complete(await load(), 'http://wiki.test');
    expect(result).toEqual({
      kind: 'two_factor_required',
      challengeToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expiresIn: 300,
      methods: ['totp', 'backup_code'],
    });
    expect(await challenges()).toEqual([expect.objectContaining({ purpose: 'login', firstFactorAmr: ['pwd'], fenceVersion: 0, expiresAt: expect.any(Date) })]);
  });

  it('refuses an Origin it does not allow without writing a challenge', async () => {
    await enrollTotpForTest(crowi, userId);
    expect(await complete(await load(), 'http://evil.example')).toEqual({ kind: 'origin_rejected' });
    expect(await challenges()).toEqual([]);
  });

  it('reports an account that no longer exists as unavailable', async () => {
    await enrollTotpForTest(crowi, userId);
    const user = await load();
    user._id = new (userId.constructor as typeof Types.ObjectId)();
    expect(await complete(user, 'http://wiki.test')).toEqual({ kind: 'unavailable' });
  });

  it('issues no challenge when a credential change lands after the first factor was checked', async () => {
    await enrollTotpForTest(crowi, userId);
    const user = await load();
    await User().collection.updateOne({ _id: userId }, { $inc: { mfaFenceVersion: 1 } });
    expect(await complete(user, 'http://wiki.test')).toEqual({ kind: 'unavailable' });
    expect(await challenges()).toEqual([]);
  });

  it('adds the factor to amr once', () => {
    expect(buildAssuranceAmr(['pwd'], 'totp')).toEqual(['pwd', 'otp']);
    expect(buildAssuranceAmr(['pwd'], 'backup_code')).toEqual(['pwd', 'recovery']);
    expect(buildAssuranceAmr(['recovery'], 'backup_code')).toEqual(['recovery']);
  });
});
