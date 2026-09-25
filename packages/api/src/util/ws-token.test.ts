import { equalSerializedAccessVector, SerializedAccessVectorV1Schema, WsTokenPayloadSchema } from '@crowi/api-contract';
import { createWsTokenUtil } from './ws-token';

/**
 * The independent `SerializedAccessVectorV1` schema was added beside the token schema without touching it. The realtime
 * token still carries no access vector — that lands with the issuer/verifier change of the realtime-revocation phase — so
 * the current issuer payload has to keep signing, verifying and parsing exactly as before.
 */
describe('ws-token after the independent access vector schema', () => {
  const claims = { userId: '0123456789abcdef01234567', pageId: '76543210fedcba9876543210', readonly: false, epoch: 3 };

  it('round trips the current issuer payload after the independent vector schema is added', () => {
    const util = createWsTokenUtil();
    const { token, expiresAt } = util.signWsToken(claims);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    const payload = util.verifyWsToken(token);
    expect(payload).toMatchObject(claims);
    expect(WsTokenPayloadSchema.safeParse(payload).success).toBe(true);
    // The token payload has exactly its own claims: no access vector was smuggled in.
    expect(Object.keys(payload ?? {}).sort()).toEqual(['epoch', 'exp', 'iat', 'pageId', 'readonly', 'userId']);

    // A tampered token still fails verification.
    expect(util.verifyWsToken(`${token}x`)).toBeNull();
  });

  it('keeps the token schema and the vector schema independent', () => {
    const legacy = {
      version: 1,
      authorityMode: 'legacy',
      pageId: claims.pageId,
      pageAccessGeneration: 0,
      effectivePolicyId: null,
      actorId: claims.userId,
      authorityVersion: 0,
      legacyPageAuthorizationDigest: 'a'.repeat(64),
    };
    // A token payload is not a vector, and a vector is not a token payload.
    expect(SerializedAccessVectorV1Schema.safeParse({ ...claims, iat: 1, exp: 2 }).success).toBe(false);
    expect(WsTokenPayloadSchema.safeParse(legacy).success).toBe(false);
    const parsed = SerializedAccessVectorV1Schema.parse(legacy);
    expect(equalSerializedAccessVector(parsed, parsed)).toBe(true);
  });
});
