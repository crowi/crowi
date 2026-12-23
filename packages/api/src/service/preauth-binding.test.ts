import { preauthBindingCookieOptions, readOrIssuePreauthBinding } from './preauth-binding';

describe('preauth binding cookie', () => {
  it('is an HttpOnly, SameSite=Strict, host-only cookie under /api for the challenge lifetime', () => {
    expect(preauthBindingCookieOptions('development')).toEqual({ httpOnly: true, sameSite: 'Strict', secure: false, path: '/api', maxAge: 300 });
    expect(preauthBindingCookieOptions('production').secure).toBe(true);
    expect(preauthBindingCookieOptions('test').secure).toBe(false);
  });

  it('keeps a well-formed value and issues a new one otherwise', () => {
    const issued = readOrIssuePreauthBinding(undefined);
    expect(issued).toEqual({ value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), issued: true });
    expect(readOrIssuePreauthBinding(issued.value)).toEqual({ value: issued.value, issued: false });
    expect(readOrIssuePreauthBinding('short').value).not.toBe('short');
  });
});
