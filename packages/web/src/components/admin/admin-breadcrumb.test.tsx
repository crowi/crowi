import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { usePathname } = vi.hoisted(() => ({ usePathname: vi.fn() }));
vi.mock('next/navigation', () => ({ usePathname }));
vi.mock('@/lib/use-admin-plugins', () => ({ useAdminPlugins: vi.fn() }));
vi.mock('@/lib/use-admin-users', () => ({ useAdminPendingUsersCount: vi.fn() }));

import * as m from '@paraglide/messages.js';
import { AdminBreadcrumb } from './admin-breadcrumb';
import { isAdminSectionKey } from './admin-sections';
import { ADMIN_NAV_GROUPS } from './admin-sidebar';

afterEach(() => {
  cleanup();
});

describe('AdminBreadcrumb', () => {
  it.each([
    ['/admin/access', () => m['admin.nav_access']()],
    ['/admin/roles', () => m['admin.nav_roles']()],
    ['/admin/users', () => m['admin.nav_users']()],
  ])('names %s by its localised label, not its slug', (path, label) => {
    usePathname.mockReturnValue(path);
    render(<AdminBreadcrumb />);
    const nav = screen.getByRole('navigation', { name: m['admin.breadcrumb_root']() });
    expect(nav).toHaveTextContent(label());
    expect(nav).not.toHaveTextContent(path.split('/')[2]);
  });

  it('has a label for every section the sidebar links to', () => {
    const slugs = ADMIN_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.href.split('/')[2]));
    expect(slugs.filter((slug) => !isAdminSectionKey(slug))).toEqual([]);
  });
});
