import type { Scope, WsCredentialRef } from '@crowi/api-contract';
import { type Context, Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { createJwtAuth, type HonoAuthVariables } from 'src/hono/middleware/auth';
import { setPasswordSignInScope } from 'src/test/password-sign-in';
import { saveTwoFactorRequirement } from 'src/service/two-factor-requirement';
import { crowi, Fixture } from 'src/test/setup';
import { createJwtUtil } from './jwt';
import { resolveSignedTokenSecret } from './signed-token-factory';
import { checkWsCredential, credentialRefOf } from './ws-credential';

describe('liveness rules per credential kind and refs from each auth context', () => {
  // biome-ignore lint/suspicious/noExplicitAny: test fixtures are untyped documents
  let user: any;
  let userId: string;

  const issuePat = async (fields: Record<string, unknown> = {}) => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token, tokenHash } = PersonalAccessToken.generateToken();
    const row = await PersonalAccessToken.create({ tokenHash, userId, name: 'ws-credential', scopes: ['pages:read'], ...fields });
    return { token, tokenId: row._id.toString() };
  };

  beforeAll(async () => {
    const User = crowi.model('User');
    [user] = await Fixture.generate('User', [
      { name: 'Ws Credential', username: 'ws-credential', email: 'ws-credential@example.com', status: User.STATUS_ACTIVE },
    ]);
    userId = user._id.toString();
  });

  it('liveness rules per credential kind', async () => {
    const check = (cred: WsCredentialRef, scope: Scope = 'pages:read', id = userId) => checkWsCredential(crowi, id, cred, scope);
    const now = Math.floor(Date.now() / 1000);
    const web: WsCredentialRef = { kind: 'web', authVersion: 0 };

    expect(await check(web, 'pages:write')).toBe('live');
    expect(await check({ kind: 'web', authVersion: 1 })).toBe('revoked');
    expect(await check(web, 'pages:read', new Types.ObjectId().toHexString())).toBe('revoked');
    expect(await check(web, 'pages:read', 'not-an-id')).toBe('revoked');

    expect(await check({ kind: 'oauth', clientId: 'client', expiresAt: now + 60, apiCredentialVersion: 1 }, 'pages:write')).toBe('live');
    expect(await check({ kind: 'oauth', clientId: 'client', expiresAt: now, apiCredentialVersion: 1 })).toBe('revoked');

    const pat = async (fields: Record<string, unknown> = {}): Promise<WsCredentialRef> => ({ kind: 'pat', tokenId: (await issuePat(fields)).tokenId });
    expect(await check(await pat())).toBe('live');
    expect(await check(await pat({ scopes: ['pages:write'] }), 'pages:write')).toBe('live');
    expect(await check(await pat({ expiresAt: new Date(Date.now() + 60_000) }))).toBe('live');
    expect(await check(await pat(), 'pages:write')).toBe('revoked');
    expect(await check(await pat(), 'notifications:read')).toBe('revoked');
    expect(await check(await pat({ revokedAt: new Date() }))).toBe('revoked');
    expect(await check(await pat({ expiresAt: new Date(Date.now() - 1000) }))).toBe('revoked');
    expect(await check(await pat({ userId: new Types.ObjectId() }))).toBe('revoked');
    expect(await check({ kind: 'pat', tokenId: new Types.ObjectId().toHexString() })).toBe('revoked');

    const User = crowi.model('User');
    await User.updateOne({ _id: user._id }, { $set: { authVersion: 2 } });
    expect(await check(web)).toBe('revoked');
    expect(await check({ kind: 'web', authVersion: 2 })).toBe('live');
    await User.updateOne({ _id: user._id }, { $set: { status: User.STATUS_SUSPENDED } });
    for (const cred of [
      { kind: 'web', authVersion: 2 },
      { kind: 'oauth', clientId: 'client', expiresAt: now + 60, apiCredentialVersion: 1 },
      await pat(),
    ] as WsCredentialRef[]) {
      expect(await check(cred)).toBe('revoked');
    }
    await User.updateOne({ _id: user._id }, { $set: { status: User.STATUS_ACTIVE, authVersion: 0 } });
  });

  it('oauth and pat refs end when the API credential version moves, web refs do not', async () => {
    const now = Math.floor(Date.now() / 1000);
    const User = crowi.model('User');
    const check = (cred: WsCredentialRef) => checkWsCredential(crowi, userId, cred, 'pages:read');
    const oauth = (version: number): WsCredentialRef => ({ kind: 'oauth', clientId: 'client', expiresAt: now + 60, apiCredentialVersion: version });
    const pat: WsCredentialRef = { kind: 'pat', tokenId: (await issuePat({ apiCredentialVersion: 1 })).tokenId };
    const web: WsCredentialRef = { kind: 'web', authVersion: 0 };
    for (const cred of [oauth(1), pat, web]) expect(await check(cred)).toBe('live');

    await User.updateOne({ _id: user._id }, { $set: { apiCredentialVersion: 2 } });
    try {
      for (const cred of [oauth(1), pat]) expect(await check(cred)).toBe('revoked');
      expect(await check(oauth(2))).toBe('live');
      expect(await check(web)).toBe('live');
    } finally {
      await User.updateOne({ _id: user._id }, { $set: { apiCredentialVersion: 1 } });
    }
  });

  it('with two-factor required, ends the web refs of accounts that have not set it up, unless the sign-in was exempt', async () => {
    const User = crowi.model('User');
    const check = (cred: WsCredentialRef) => checkWsCredential(crowi, userId, cred, 'pages:read');
    const password: WsCredentialRef = { kind: 'web', authVersion: 0 };
    const exempt: WsCredentialRef = { kind: 'web', authVersion: 0, secondFactor: true };
    const pat: WsCredentialRef = { kind: 'pat', tokenId: (await issuePat({ apiCredentialVersion: 1 })).tokenId };

    await saveTwoFactorRequirement(crowi, true);
    try {
      expect(await check(password)).toBe('revoked');
      for (const cred of [exempt, pat]) expect(await check(cred)).toBe('live');

      await User.collection.updateOne({ _id: user._id }, { $set: { 'mfa.totp.enabledAt': new Date() } });
      expect(await check(password)).toBe('live');
    } finally {
      await User.collection.updateOne({ _id: user._id }, { $unset: { mfa: '' } });
      await saveTwoFactorRequirement(crowi, false);
    }
    expect(await check(password)).toBe('live');
  });

  it('a failed read throws instead of answering revoked', async () => {
    const User = crowi.model('User');
    const spy = jest.spyOn(User, 'findOne').mockImplementation(() => {
      throw new Error('primary unreachable');
    });
    await expect(checkWsCredential(crowi, userId, { kind: 'web', authVersion: 0 }, 'pages:read')).rejects.toThrow('primary unreachable');
    spy.mockRestore();
  });

  it('refs from each auth context', async () => {
    const app = new Hono<{ Variables: HonoAuthVariables }>();
    app.use('*', createJwtAuth(crowi));
    app.get('/', (c: Context<{ Variables: HonoAuthVariables }>) => c.json(credentialRefOf(c)));
    const refFor = async (token: string) => (await app.request('/', { headers: { authorization: `Bearer ${token}` } })).json();
    const jwtUtil = createJwtUtil(crowi);

    await crowi.model('User').updateOne({ _id: user._id }, { $set: { authVersion: 4 } });
    const session = jwtUtil.generateTokens(await crowi.model('User').findById(user._id)).accessToken;
    expect(await refFor(session)).toEqual({ kind: 'web', authVersion: 4 });

    for (const [amr, secondFactor] of [
      [['webauthn'], true],
      [['ext', 'otp'], true],
      [['pwd', 'otp'], undefined],
      [['recovery'], undefined],
    ] as const) {
      const tokens = jwtUtil.generateTokens(await crowi.model('User').findById(userId), { amr: [...amr], authTime: Math.floor(Date.now() / 1000) });
      expect(await refFor(tokens.accessToken)).toEqual({ kind: 'web', authVersion: 4, ...(secondFactor ? { secondFactor } : {}) });
    }

    const { token, tokenId } = await issuePat();
    expect(await refFor(token)).toEqual({ kind: 'pat', tokenId });

    const before = Math.floor(Date.now() / 1000);
    const oauth = jwtUtil.signOauthAccessToken({ apiCredentialVersion: 1, user, clientId: 'client-1', scopes: ['pages:read'] });
    const ref = await refFor(oauth);
    expect(ref).toMatchObject({ kind: 'oauth', clientId: 'client-1', apiCredentialVersion: 1 });
    expect(ref.expiresAt).toBeGreaterThan(before);
  });

  it('rejects an oauth_access token whose exp is missing or not an integer', async () => {
    const app = new Hono();
    app.use('*', createJwtAuth(crowi));
    app.get('/', (c) => c.json({ ok: true }));
    const statusFor = async (claims: { exp?: number }) => {
      const payload = { userId, email: user.email, type: 'oauth_access', scope: 'pages:read', client_id: 'client-1', ...claims };
      const token = jwt.sign(payload, resolveSignedTokenSecret(), { issuer: 'crowi' });
      return (await app.request('/', { headers: { authorization: `Bearer ${token}` } })).status;
    };
    const later = Math.floor(Date.now() / 1000) + 60;

    expect(await statusFor({ exp: later })).toBe(200);
    expect(await statusFor({})).toBe(401);
    expect(await statusFor({ exp: later + 0.5 })).toBe(401);
  });
});

describe('saving who may sign in with a password', () => {
  it('keeps the connection credential of an existing web session alive', async () => {
    const User = crowi.model('User');
    const [user] = await Fixture.generate('User', [{ name: 'Ws Scope', username: 'ws-scope', email: 'ws-scope@example.com', status: User.STATUS_ACTIVE }]);
    await setPasswordSignInScope('admins-only');
    try {
      expect(await checkWsCredential(crowi, String(user._id), { kind: 'web', authVersion: 0 }, 'pages:read')).toBe('live');
    } finally {
      await setPasswordSignInScope('all');
    }
  });
});
