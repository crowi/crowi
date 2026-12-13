import { describe, expect, it } from 'vitest';
import { postLoginDestination, safeContinueUrl } from './login-redirect';

const staysOnOrigin = (value: string) => new URL(value, window.location.origin).origin === window.location.origin;

describe('continue sanitising', () => {
  it.each([
    'https://evil.example/',
    '//evil.example/',
    '/\\evil.example',
    '/\t/evil.example',
    '/a/..//evil.example',
  ])('sends the off-origin value %j to /', (value) => {
    expect(safeContinueUrl(value)).toBe('/');
    expect(postLoginDestination(value, 'alice')).toBe('/');
    expect(staysOnOrigin(postLoginDestination(value, 'alice'))).toBe(true);
  });

  it.each([
    '/login',
    '/login#x',
    '/login?continue=/x',
    '/foo/../login',
    '/login/complete',
  ])('lands on the user page instead of going back to the login screen for %j', (value) => {
    expect(postLoginDestination(value, 'alice')).toBe('/user/alice');
    expect(staysOnOrigin(safeContinueUrl(value))).toBe(true);
  });
});

describe('postLoginDestination', () => {
  it('lands on the user page without a continue', () => {
    expect(postLoginDestination(null, 'alice')).toBe('/user/alice');
    expect(postLoginDestination('', 'alice')).toBe('/user/alice');
  });

  it('keeps the query and fragment of the continue path', () => {
    expect(postLoginDestination('/foo?a=1#b', 'alice')).toBe('/foo?a=1#b');
  });

  it('does not treat a path that merely starts with the letters of /login as the login screen', () => {
    expect(postLoginDestination('/login-help', 'alice')).toBe('/login-help');
  });
});
