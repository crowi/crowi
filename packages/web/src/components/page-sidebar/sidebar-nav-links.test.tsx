import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextLinkMockModule } from '@/lib/test-utils/mocks';

const { usePathname } = vi.hoisted(() => ({ usePathname: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { username: 'alice', admin: true } }) }));
vi.mock('@/lib/use-admin-users', () => ({ useAdminPendingUsersCount: () => ({ data: undefined }) }));
vi.mock('@/lib/use-reload-on-current-route', () => ({ useReloadOnCurrentRoute: () => ({ isCurrent: false, onClick: undefined }) }));

import { m } from '@paraglide/messages.js';
import { SidebarNavLinks } from './sidebar-nav-links';

beforeEach(() => usePathname.mockReturnValue('/'));

const feeds = () => screen.getByRole('link', { name: m['feeds.nav']() });

describe('SidebarNavLinks', () => {
  it('lists feeds after notifications and before the admin divider', () => {
    render(<SidebarNavLinks />);

    const names = screen.getAllByRole('link').map((link) => link.textContent);
    expect(names.indexOf(m['feeds.nav']())).toBe(names.indexOf(m['sidebar.nav_notifications']()) + 1);
    expect(names.indexOf(m['feeds.nav']())).toBeLessThan(names.indexOf(m['sidebar.nav_admin']()));
    expect(feeds()).toHaveAttribute('href', '/_feeds');
    expect(feeds()).not.toHaveAttribute('aria-current');
  });

  it.each(['/_feeds', '/_feeds/new', '/_feeds/abc/edit'])('marks feeds as the current page on %s', (pathname) => {
    usePathname.mockReturnValue(pathname);
    render(<SidebarNavLinks />);

    expect(feeds()).toHaveAttribute('aria-current', 'page');
  });
});
