import jwt from 'jsonwebtoken';
import type Crowi from 'src/crowi';
import { createJwtUtil } from 'src/util/jwt';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';

describe('verifyToken issuer and audience options', () => {
  const util = createJwtUtil({} as unknown as Crowi);
  const secret = resolveSignedTokenSecret();
  const ISS = 'https://wiki.example.com';
  const AUD = 'https://wiki.example.com/api/mcp';
  const sign = (claims: object, opts: jwt.SignOptions) =>
    jwt.sign({ userId: 'u1', type: 'oauth_access', scope: 'pages:read', client_id: 'crowi-cli', ...claims }, secret, { expiresIn: 60, ...opts });

  it('issuer option: only an exact match passes; absent keeps the literal crowi issuer', () => {
    const bound = sign({}, { issuer: ISS, audience: AUD });
    expect(util.verifyToken(bound, 'oauth_access', { issuer: ISS })).not.toBeNull();
    expect(util.verifyToken(bound, 'oauth_access', { issuer: 'https://other.example.com' })).toBeNull();
    expect(util.verifyToken(bound, 'oauth_access')).toBeNull();
    expect(util.verifyToken(sign({}, { issuer: 'crowi' }), 'oauth_access')).not.toBeNull();
    expect(util.verifyToken(sign({}, { issuer: 'crowi' }), 'oauth_access', { issuer: ISS })).toBeNull();
  });

  it('audience option: only a matching aud passes; absent does not check aud', () => {
    const bound = sign({}, { issuer: ISS, audience: AUD });
    expect(util.verifyToken(bound, 'oauth_access', { issuer: ISS, audience: AUD })).not.toBeNull();
    expect(util.verifyToken(bound, 'oauth_access', { issuer: ISS, audience: `${AUD}/x` })).toBeNull();
    expect(util.verifyToken(sign({}, { issuer: ISS }), 'oauth_access', { issuer: ISS, audience: AUD })).toBeNull();
    // a token carrying aud, verified without options on its own issuer, ignores aud
    expect(util.verifyToken(sign({}, { issuer: 'crowi', audience: AUD }), 'oauth_access')).not.toBeNull();
  });
});
