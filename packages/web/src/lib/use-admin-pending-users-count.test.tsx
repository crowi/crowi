import { UserStatusEnum } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { pathname, auth, server, getCount, getUsers } = vi.hoisted(() => ({
  pathname: { current: '/some/page' },
  auth: { admin: true },
  server: { count: 0 },
  getCount: vi.fn(),
  getUsers: vi.fn(),
}));
vi.mock('next/navigation', () => ({ usePathname: () => pathname.current, useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { username: 'alice', admin: auth.admin } }) }));
vi.mock('@/lib/use-admin-plugins', () => ({ useAdminPlugins: () => ({ data: { plugins: [] } }) }));
vi.mock('./api-client', () => ({ apiClient: { admin: { users: { $get: getUsers, 'pending-count': { $get: getCount } } } } }));

import { AdminSidebar } from '@/components/admin/admin-sidebar';
import { SidebarNavLinks } from '@/components/page-sidebar/sidebar-nav-links';
import { adminUsersKeys, useAdminUsers } from './use-admin-users';

const ok = (body: unknown) => ({ status: 200, json: async () => body });

function PendingList() {
  const { data } = useAdminUsers({ status: UserStatusEnum.REGISTERED });
  return <output>{data?.users.length}</output>;
}

const renderSidebars = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={client}>
      <SidebarNavLinks />
      <AdminSidebar />
      <PendingList />
    </QueryClientProvider>
  );
  const view = render(ui());
  return { navigate: (to: string) => ((pathname.current = to), view.rerender(ui())) };
};

const adminLink = () => screen.getByRole('link', { name: /^管理画面/ });
const approvalLink = () => screen.queryByRole('link', { name: /^ユーザー承認/ });

/** Lets the first load finish, so that a later request is a new one and not a shared one. */
const settled = () => act(() => vi.advanceTimersByTimeAsync(100));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  pathname.current = '/some/page';
  auth.admin = true;
  server.count = 0;
  getCount.mockImplementation(async () => ok({ count: server.count }));
  getUsers.mockImplementation(async () => ok({ users: Array.from({ length: server.count }, (_, i) => ({ _id: String(i) })), pager: {} }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('the pending-approval badge', () => {
  it('shows the count on the admin link outside the admin area', async () => {
    server.count = 2;
    renderSidebars();
    await waitFor(() => expect(adminLink()).toHaveTextContent('2'));
    expect(adminLink()).toHaveAccessibleName(/^管理画面\s*承認待ち 2 人$/);
  });

  it('shows nothing on the admin link while nobody is waiting', async () => {
    renderSidebars();
    await waitFor(() => expect(getCount).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(adminLink()).toHaveAccessibleName('管理画面');
  });

  it('picks up a new sign-up on the next navigation, without a reload', async () => {
    const { navigate } = renderSidebars();
    await settled();
    server.count = 1;
    expect(approvalLink()).toBeNull();

    navigate('/admin/users');
    await waitFor(() => expect(approvalLink()).toHaveTextContent('1'));
    expect(adminLink()).toHaveTextContent('1');
    expect(getCount).toHaveBeenCalledTimes(2);
  });

  it('picks up a new sign-up when the window regains focus', async () => {
    renderSidebars();
    await settled();
    server.count = 1;

    fireEvent.focus(window);
    await waitFor(() => expect(adminLink()).toHaveTextContent('1'));
    expect(getCount).toHaveBeenCalledTimes(2);
  });

  it('picks up a new sign-up when a sidebar mounts over a just-cached count', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (ui: ReactNode) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
    const view = render(wrap(<AdminSidebar key="admin" />));
    await waitFor(() => expect(client.getQueryState(adminUsersKeys.pendingCount())?.status).toBe('success'));
    server.count = 1;

    view.rerender(wrap(<SidebarNavLinks key="wiki" />));
    await waitFor(() => expect(adminLink()).toHaveTextContent('1'));
    expect(getCount).toHaveBeenCalledTimes(2);
  });

  it('refreshes the user lists along with the count', async () => {
    const { navigate } = renderSidebars();
    await settled();
    expect(screen.getByRole('status')).toHaveTextContent('0');
    server.count = 1;

    navigate('/admin/users/pending');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1'));
  });

  it('never asks for the count on behalf of a non-admin', async () => {
    auth.admin = false;
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SidebarNavLinks />
      </QueryClientProvider>,
    );
    fireEvent.focus(window);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(getCount).not.toHaveBeenCalled();
  });
});
