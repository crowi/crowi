import jwt from 'jsonwebtoken';
import type Crowi from 'src/crowi';
import { createJwtUtil, isCurrentApiCredentialVersion } from 'src/util/jwt';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';

const FAKE_USER = { _id: { toString: () => 'user-1' }, email: 'user-1@example.com' };
const BINDING = { issuer: 'https://wiki.example.com', audience: 'https://wiki.example.com/api/mcp', familyId: 'fam-1' };

describe('signOauthAccessToken', () => {
  const util = createJwtUtil({} as unknown as Crowi);
  const secret = resolveSignedTokenSecret();

  it('without a binding keeps the generic claims (issuer crowi, email, no aud / family_id)', () => {
    const token = util.signOauthAccessToken({ apiCredentialVersion: 1, user: FAKE_USER, scopes: ['pages:read'], clientId: 'crowi-cli' });
    const claims = jwt.verify(token, secret, { issuer: 'crowi' }) as jwt.JwtPayload;
    expect(claims).toMatchObject({
      userId: 'user-1',
      email: 'user-1@example.com',
      type: 'oauth_access',
      scope: 'pages:read',
      client_id: 'crowi-cli',
      iss: 'crowi',
    });
    expect(claims.aud).toBeUndefined();
    expect(claims.family_id).toBeUndefined();
  });

  it('with a binding mints aud / iss / family_id, omits email, and expires in one hour', () => {
    const token = util.signOauthAccessToken({
      apiCredentialVersion: 1,
      user: FAKE_USER,
      scopes: ['pages:read', 'pages:write'],
      clientId: 'crowi-cli',
      binding: BINDING,
    });
    const claims = jwt.verify(token, secret, { issuer: BINDING.issuer, audience: BINDING.audience }) as jwt.JwtPayload;
    expect(claims).toMatchObject({
      userId: 'user-1',
      type: 'oauth_access',
      scope: 'pages:read pages:write',
      client_id: 'crowi-cli',
      family_id: 'fam-1',
      aud: BINDING.audience,
      iss: BINDING.issuer,
    });
    expect(claims.email).toBeUndefined();
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(3600);
  });

  it('a bound token fails verification under a different issuer or audience, but passes with no audience option', () => {
    const token = util.signOauthAccessToken({ apiCredentialVersion: 1, user: FAKE_USER, scopes: ['pages:read'], clientId: 'crowi-cli', binding: BINDING });
    expect(() => jwt.verify(token, secret, { issuer: BINDING.issuer, audience: 'https://other.example.com/api/mcp' })).toThrow();
    expect(() => jwt.verify(token, secret, { issuer: 'https://other.example.com', audience: BINDING.audience })).toThrow();
    expect(() => jwt.verify(token, secret, { issuer: BINDING.issuer })).not.toThrow();
  });
});

describe('isCurrentApiCredentialVersion', () => {
  it.each([
    [undefined, undefined, true],
    [undefined, 1, true],
    [null, 1, true],
    [1, undefined, true],
    [2, 2, true],
    [undefined, 2, false],
    [1, 2, false],
    [3, 2, false],
  ])('credential %s against user %s is %s', (credential, current, expected) => {
    expect(isCurrentApiCredentialVersion(credential, { apiCredentialVersion: current })).toBe(expected);
  });
});

describe('signOauthAccessToken acv claim', () => {
  const util = createJwtUtil({} as unknown as Crowi);

  it.each([undefined, BINDING])('stamps the given version (binding: %p)', (binding) => {
    const token = util.signOauthAccessToken({ apiCredentialVersion: 7, user: FAKE_USER, scopes: ['pages:read'], clientId: 'crowi-cli', binding });
    expect((jwt.decode(token) as jwt.JwtPayload).acv).toBe(7);
  });
});
