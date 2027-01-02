import { buildOtpauthUri } from './otpauth-uri';

describe('util/otpauth-uri', () => {
  it('escapes the issuer and account and repeats the issuer in the query', () => {
    const uri = buildOtpauthUri({ issuer: 'My Wiki: 社内', account: 'a+b@example.com', secret: 'JBSWY3DPEHPK3PXP' });
    const issuer = encodeURIComponent('My Wiki: 社内');
    expect(uri).toBe(`otpauth://totp/${issuer}:a%2Bb%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`);

    const url = new URL(uri);
    const [labelIssuer, labelAccount] = url.pathname.slice(1).split(':');
    expect(decodeURIComponent(labelIssuer)).toBe(url.searchParams.get('issuer'));
    expect(decodeURIComponent(labelAccount)).toBe('a+b@example.com');
  });
});
