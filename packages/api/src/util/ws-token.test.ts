import { equalSerializedAccessVector, type SerializedAccessVectorV1, SerializedAccessVectorV1Schema, WsTokenPayloadSchema } from '@crowi/api-contract';
import { createWsTokenUtil } from './ws-token';

/**
 * The realtime token signs the whole access vector its mint decision was made under (`av`). A token without one, or
 * whose vector names another actor or Page, no longer verifies: the client fetches a fresh token.
 */
describe('ws-token access vector claim', () => {
  const userId = '0123456789abcdef01234567';
  const pageId = '76543210fedcba9876543210';
  const av: SerializedAccessVectorV1 = {
    version: 1,
    authorityMode: 'legacy',
    pageId,
    pageAccessGeneration: 0,
    effectivePolicyId: null,
    actorId: userId,
    authorityVersion: 0,
    legacyPageAuthorizationDigest: 'a'.repeat(64),
  };
  const claims = { userId, pageId, readonly: false, epoch: 3, av, cred: { kind: 'web' as const, authVersion: 0 } };

  it('round trips the payload with its whole vector', () => {
    const util = createWsTokenUtil();
    const { token, expiresAt } = util.signWsToken(claims);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    const payload = util.verifyWsToken(token);
    expect(payload).toMatchObject(claims);
    expect(payload && equalSerializedAccessVector(payload.av, av)).toBe(true);
    expect(Object.keys(payload ?? {}).sort()).toEqual(['av', 'cred', 'epoch', 'exp', 'iat', 'pageId', 'readonly', 'userId']);
    expect(util.verifyWsToken(`${token}x`)).toBeNull();
  });

  it('refuses a token without a vector, with an unknown variant, or with another actor’s or Page’s vector', () => {
    const util = createWsTokenUtil();
    const sign = util.signWsToken as unknown as (input: Record<string, unknown>) => { token: string };
    const { av: _omit, ...withoutVector } = claims;
    expect(util.verifyWsToken(sign(withoutVector).token)).toBeNull();
    expect(util.verifyWsToken(sign({ ...claims, av: { ...av, authorityMode: 'hybrid' } }).token)).toBeNull();
    expect(util.verifyWsToken(sign({ ...claims, av: { ...av, actorId: 'b'.repeat(24) } }).token)).toBeNull();
    expect(util.verifyWsToken(sign({ ...claims, av: { ...av, pageId: 'c'.repeat(24) } }).token)).toBeNull();
    expect(util.verifyWsToken(sign({ ...claims, epoch: -1 }).token)).toBeNull();
  });

  it('keeps the vector schema strict on its own', () => {
    expect(SerializedAccessVectorV1Schema.safeParse({ ...claims, iat: 1, exp: 2 }).success).toBe(false);
    expect(WsTokenPayloadSchema.safeParse(av).success).toBe(false);
    expect(WsTokenPayloadSchema.safeParse({ ...claims, iat: 1, exp: 2 }).success).toBe(true);
  });
});
