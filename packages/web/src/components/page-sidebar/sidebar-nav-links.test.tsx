import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextLinkMockModule } from '@/lib/test-utils/mocks';

const { usePathname, useAuth, useSidebarFeeds, useFeedUnreadCounts } = vi.hoisted(() => ({
  usePathname: vi.fn(),
  useAuth: vi.fn(),
  useSidebarFeeds: vi.fn(),
  useFeedUnreadCounts: vi.fn(),
}));
vi.mock('@/lib/feed-api', () => ({ useSidebarFeeds }));
vi.mock('@/lib/use-feed-read', () => ({ useFeedUnreadCounts }));
vi.mock('next/navigation', () => ({ usePathname }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-admin-users', () => ({ useAdminPendingUsersCount: () => ({ data: undefined }) }));
vi.mock('@/lib/use-reload-on-current-route', () => ({ useReloadOnCurrentRoute: () => ({ isCurrent: false, onClick: undefined }) }));

import * as m from '@paraglide/messages.js';
import { SidebarNavLinks } from './sidebar-nav-links';

beforeEach(() => {
  usePathname.mockReturnValue('/');
  useAuth.mockReturnValue({ user: { username: 'alice', admin: true } });
  serveFeeds(undefined);
  serveCounts(undefined);
});

/** `useSidebarFeeds` reads at most as many as the sidebar shows, so what it returns is what is listed. */
function serveFeeds(feeds: { id: string; name: string }[] | undefined) {
  useSidebarFeeds.mockReturnValue({ data: feeds && { feeds } });
}

function serveCounts(entries: [feedId: string, count: number, truncated?: boolean][] | undefined, truncated = false) {
  useFeedUnreadCounts.mockReturnValue({
    data: entries && { counts: entries.map(([feedId, count, bound = false]) => ({ feedId, count, truncated: bound })), truncated },
  });
}

const feedLink = (name: string) => screen.getByTitle(name);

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

  it('lists a link per feed under the feeds entry, in the order it was given', () => {
    serveFeeds([
      { id: 'a', name: 'Daily' },
      { id: 'b', name: 'Search' },
    ]);
    render(<SidebarNavLinks />);

    const links = screen.getAllByRole('link');
    const entry = links.indexOf(feeds());
    expect(links.slice(entry + 1, entry + 3)).toEqual([feedLink('Daily'), feedLink('Search')]);
    expect(feedLink('Daily')).toHaveClass('pl-8');
    expect(feedLink('Daily').querySelector('span')).toHaveClass('truncate');
  });

  it('shows the unread count of each feed, and no total', () => {
    serveFeeds(['exact', 'bound', 'many', 'partial', 'zero', 'dropped'].map((id) => ({ id, name: id })));
    serveCounts(
      [
        ['exact', 3],
        ['bound', 4, true],
        ['many', 100],
        ['partial', 0, true],
        ['zero', 0],
      ],
      true,
    );
    render(<SidebarNavLinks />);

    const label = m['feeds.unread.label']();
    expect(feedLink('exact').textContent).toBe(`exact3${label}`);
    expect(feedLink('bound').textContent).toBe(`bound4+${label}`);
    expect(feedLink('many').textContent).toBe(`many99+${label}`);
    expect(feedLink('exact').querySelector('.sr-only')).toHaveTextContent(label);
    expect(feedLink('partial').textContent).toBe(`partial${m['feeds.unread.partial']()}`);
    expect(feedLink('zero').textContent).toBe('zero');
    expect(feedLink('dropped').textContent).toBe('dropped');
    expect(feeds().textContent).toBe(m['feeds.nav']());
  });

  it('opens a feed with nothing unread on all its pages, and any other on the unread ones', () => {
    serveFeeds(['zero', 'some', 'bound', 'unknown'].map((id) => ({ id, name: id })));
    serveCounts([
      ['zero', 0],
      ['some', 2],
      ['bound', 0, true],
    ]);
    render(<SidebarNavLinks />);

    expect(feedLink('zero')).toHaveAttribute('href', '/_feeds/zero?filter=all');
    for (const id of ['some', 'bound', 'unknown']) expect(feedLink(id)).toHaveAttribute('href', `/_feeds/${id}`);
  });

  it.each(['/_feeds/a', '/_feeds/a/edit'])('marks the feed, not the feeds entry, as current on %s', (pathname) => {
    usePathname.mockReturnValue(pathname);
    serveFeeds([
      { id: 'a', name: 'Daily' },
      { id: 'ab', name: 'Other' },
    ]);
    render(<SidebarNavLinks />);

    expect(feedLink('Daily')).toHaveAttribute('aria-current', 'page');
    expect(feedLink('Other')).not.toHaveAttribute('aria-current');
    expect(feeds()).not.toHaveAttribute('aria-current');
  });

  it('marks the feeds entry on a feed that has no link of its own', () => {
    usePathname.mockReturnValue('/_feeds/ninth');
    serveFeeds([{ id: 'a', name: 'Daily' }]);
    render(<SidebarNavLinks />);

    expect(feeds()).toHaveAttribute('aria-current', 'page');
    expect(feedLink('Daily')).not.toHaveAttribute('aria-current');
  });

  it('has no feed links while the feeds are unread, and keeps them without counts', () => {
    render(<SidebarNavLinks />);
    expect(screen.queryByTitle('Daily')).not.toBeInTheDocument();
    cleanup();

    serveFeeds([{ id: 'a', name: 'Daily' }]);
    render(<SidebarNavLinks />);
    expect(feedLink('Daily').textContent).toBe('Daily');
  });
});
