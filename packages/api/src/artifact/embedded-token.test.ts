import crypto from 'node:crypto';

import { ARTIFACT_TOKEN_TTL_SECONDS, deriveArtifactTokenKey, mintArtifactToken, verifyArtifactToken } from './delivery';
import { type ArtifactEmbeddedTokenPayload, deriveArtifactEmbeddedTokenKey, mintArtifactEmbeddedToken, verifyArtifactEmbeddedToken } from './embedded-token';

const SECRET = 'a-real-secret-value-for-embedded-tests';
const EXPECTED = { pageId: '507f1f77bcf86cd799439011', attachmentId: '507f191e810c19729de860ea' } as const;

const payload = (overrides?: Partial<ArtifactEmbeddedTokenPayload>): ArtifactEmbeddedTokenPayload => ({
  p: EXPECTED.pageId,
  a: EXPECTED.attachmentId,
  u: '507f1f77bcf86cd799439099',
  e: Date.now() + ARTIFACT_TOKEN_TTL_SECONDS * 1000,
  ...overrides,
});

describe('embedded artifact token (AC-12)', () => {
  const key = deriveArtifactEmbeddedTokenKey(SECRET);
  const sign = (value: unknown) => {
    const part = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part}.${crypto.createHmac('sha256', key).update(part).digest('base64url')}`;
  };

  it('carries exactly p, a, u, e, lives 60 seconds, and round-trips', () => {
    expect(ARTIFACT_TOKEN_TTL_SECONDS).toBe(60);
    const minted = payload();
    const token = mintArtifactEmbeddedToken(key, { ...minted, extra: 'dropped' } as ArtifactEmbeddedTokenPayload);
    expect(Object.keys(JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')))).toEqual(['p', 'a', 'u', 'e']);
    expect(verifyArtifactEmbeddedToken(key, token, EXPECTED, Date.now())).toEqual(minted);
  });

  it('rejects an expired token and mismatched ids', () => {
    const now = Date.now();
    const token = mintArtifactEmbeddedToken(key, payload({ e: now + 1 }));
    expect(verifyArtifactEmbeddedToken(key, token, EXPECTED, now + 1)).toBeNull();
    expect(verifyArtifactEmbeddedToken(key, token, { ...EXPECTED, attachmentId: '507f191e810c19729de860eb' }, now)).toBeNull();
    expect(verifyArtifactEmbeddedToken(key, token, { ...EXPECTED, pageId: '507f1f77bcf86cd799439012' }, now)).toBeNull();
    expect(verifyArtifactEmbeddedToken(key, token, { ...EXPECTED, pageId: EXPECTED.pageId.toUpperCase() }, now)).toBeNull();
  });

  it('rejects a tampered token, a signed payload of another shape, and malformed input', () => {
    const token = mintArtifactEmbeddedToken(key, payload());
    const [part, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify(payload({ u: '507f1f77bcf86cd799439000' }))).toString('base64url');
    for (const candidate of [
      `${forged}.${mac}`,
      `${part}.${mac.slice(0, -1)}`,
      sign({ ...payload(), x: 1 }),
      sign({ p: EXPECTED.pageId, a: EXPECTED.attachmentId, e: Date.now() + 1000 }),
      sign({ ...payload(), e: 'later' }),
      sign(null),
      '',
      'a.b.c',
      'not-a-token',
      `${part}.${mac}=`,
    ]) {
      expect(verifyArtifactEmbeddedToken(key, candidate, EXPECTED, Date.now())).toBeNull();
    }
  });

  it('AC-13: neither token verifies as the other', () => {
    const pageKey = deriveArtifactTokenKey(SECRET);
    const embedded = mintArtifactEmbeddedToken(key, payload());
    const page = mintArtifactToken(pageKey, { p: EXPECTED.pageId, r: EXPECTED.attachmentId, u: payload().u, e: Date.now() + 60_000 });
    const expectedPage = { pageId: EXPECTED.pageId, revisionId: EXPECTED.attachmentId };

    expect(verifyArtifactToken(pageKey, embedded, expectedPage, Date.now())).toBeNull();
    expect(verifyArtifactEmbeddedToken(key, page, EXPECTED, Date.now())).toBeNull();
    // Even under the same key, the payload shapes do not cross.
    expect(verifyArtifactToken(key, embedded, expectedPage, Date.now())).toBeNull();
    expect(verifyArtifactEmbeddedToken(pageKey, page, EXPECTED, Date.now())).toBeNull();
  });
});
