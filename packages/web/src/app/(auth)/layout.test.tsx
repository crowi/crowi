import { render, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/_feeds' }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1', username: 'me' }, isLoading: false, isAuthenticated: true, logout: vi.fn() }) }));
vi.mock('@/lib/connection-context', () => ({ useConnection: () => ({ state: 'connected' }) }));
vi.mock('@/lib/use-notifications-socket', () => ({ useNotificationsSocket: () => {} }));
vi.mock('@/components/page-sidebar/page-sidebar', () => ({ PageSidebar: () => <aside data-testid="sidebar" /> }));
vi.mock('@/components/page-sidebar/sidebar-flyout', () => ({
  SidebarFlyoutProvider: ({ enabled, children }: PropsWithChildren<{ enabled: boolean }>) => <div data-drawer={String(enabled)}>{children}</div>,
  SidebarFlyoutTrigger: () => null,
}));
vi.mock('@/components/page-view/page-content-boundary', () => ({ PageContentOverlayProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('@/components/page-view/reading-width-provider', () => ({ ReadingWidthProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('@/components/connection-banner', () => ({ ConnectionBanner: () => null }));
vi.mock('@/components/server-error-modal', () => ({ ServerErrorModal: () => null }));
vi.mock('@/components/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/create-page/create-page-dialog', () => ({ CreatePageButton: () => null }));
vi.mock('@/components/user-menu-items', () => ({ UserMenuItems: () => null }));
vi.mock('@/components/user-dropdown-identity', () => ({ UserDropdownIdentity: () => null }));
vi.mock('@/components/user-avatar', () => ({ UserAvatar: () => null }));
vi.mock('@/components/site-brand', () => ({ SiteBrand: () => null }));
vi.mock('@/components/locale-sync', () => ({ LocaleSync: () => null }));
vi.mock('@/components/theme-sync', () => ({ ThemeSync: () => null }));
vi.mock('@/components/renderer-stylesheets', () => ({ RendererStylesheets: () => null }));
vi.mock('@/components/confidential-notice', () => ({ ConfidentialNotice: () => null }));
vi.mock('@/components/search/global-search-input', () => ({ GlobalSearchInput: () => null }));
vi.mock('@/components/search/mobile-search', () => ({ MobileSearch: () => null }));
vi.mock('@/components/admin/plugin-readiness-banner', () => ({ PluginReadinessBanner: () => null }));
vi.mock('@/components/ui/sonner', () => ({ Toaster: () => null }));

import AuthLayout from './layout';

function renderAt(pathname: string) {
  nav.pathname = pathname;
  return render(<AuthLayout>child</AuthLayout>);
}

describe('AuthLayout sidebar on feed routes', () => {
  it('drops the sidebar and the header width cap on the reading screen', () => {
    const { container } = renderAt('/_feeds/abc');

    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();
    expect(container.querySelector('.crowi-reading-app-row')?.className).toContain('max-w-none');
  });

  it('keeps the sidebar drawer on the reading screen, unlike the editor', () => {
    expect(renderAt('/_feeds/abc').container.querySelector('[data-drawer]')).toHaveAttribute('data-drawer', 'true');
    expect(renderAt('/_edit/abc').container.querySelector('[data-drawer]')).toHaveAttribute('data-drawer', 'false');
  });

  it.each(['/_feeds', '/_feeds/new', '/_feeds/abc/edit'])('keeps them on %s', (pathname) => {
    const { container } = renderAt(pathname);

    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    expect(container.querySelector('.crowi-reading-app-row')?.className).not.toContain('max-w-none');
  });
});
