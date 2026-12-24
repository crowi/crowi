import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/theme-toggle', () => ({ ThemeToggle: () => <button type="button">theme</button> }));
vi.mock('@/components/locale-switcher', () => ({ LocaleSwitcher: () => <button type="button">locale</button> }));

import { LoginPreferences } from './login-preferences';

afterEach(cleanup);

const switches = (continueTo: string | string[] | undefined) => {
  const { container } = render(<LoginPreferences continueTo={continueTo} />);
  return container.querySelectorAll('button').length;
};

describe('LoginPreferences', () => {
  it('leaves the switches out when the iOS app opened the sign-in screen', () => {
    expect(switches('/oauth/authorize?response_type=code&client_id=crowi-ios&redirect_uri=crowi-ios%3A%2F%2Fcallback')).toBe(0);
  });

  it.each([
    undefined,
    '/',
    '/notes?client_id=crowi-ios',
    '/oauth/authorize?client_id=crowi-cli',
    '/oauth/authorize',
    ['/oauth/authorize?client_id=crowi-ios', '/'],
  ])('keeps them for %j', (continueTo) => {
    expect(switches(continueTo)).toBe(2);
  });
});
