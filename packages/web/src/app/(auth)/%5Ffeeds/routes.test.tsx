import { act, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { describe, expect, it, vi } from 'vitest';

const { searchParamsGet, detail, useFeedOptions } = vi.hoisted(() => ({
  searchParamsGet: vi.fn(),
  detail: { owner: 'u1', fetched: true },
  useFeedOptions: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: searchParamsGet }), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/components/feeds/feed-builder', () => ({
  FeedBuilder: ({ mode, feed }: { mode: string; feed?: { id: string } }) => (
    <div>
      builder {mode} {feed?.id}
    </div>
  ),
}));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/lib/use-feeds', () => ({
  FeedNotFoundError: class extends Error {},
  useFeed: (id: string, options: unknown) => {
    useFeedOptions(options);
    return { data: { id, owner: { id: detail.owner } }, isFetchedAfterMount: detail.fetched };
  },
}));
vi.mock('@/components/feeds/feed-reader', () => ({ FeedReader: ({ id }: { id: string }) => <div>reader {id}</div> }));
vi.mock('@/components/feeds/feed-notify-settings', () => ({ FeedNotifySettings: ({ id }: { id: string }) => <div>notify {id}</div> }));
// The list route only has to hand the URL's scope to the list itself.
vi.mock('@/components/feeds/feed-list', async () => {
  const { useSearchParams } = await import('next/navigation');
  return { FeedListPage: () => <div>list {useSearchParams().get('scope')}</div> };
});

import * as m from '@paraglide/messages.js';
import EditFeedPage from './[id]/edit/page';
import FeedNotifyPage from './[id]/notify/page';
import FeedPage from './[id]/page';
import NewFeedPage from './new/page';
import FeedsPage from './page';

describe('feed routes', () => {
  it('renders the list, which reads the scope from the URL', () => {
    searchParamsGet.mockImplementation((key: string) => (key === 'scope' ? 'mine' : null));
    render(<FeedsPage />);

    expect(screen.getByText('list mine')).toBeInTheDocument();
  });

  it('renders the reading screen for the id in the path', async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <FeedPage params={Promise.resolve({ id: 'feed-9' })} />
        </Suspense>,
      );
    });

    expect(screen.getByText('reader feed-9')).toBeInTheDocument();
  });

  it('renders the notification settings for the id in the path', async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <FeedNotifyPage params={Promise.resolve({ id: 'feed-9' })} />
        </Suspense>,
      );
    });

    expect(screen.getByText('notify feed-9')).toBeInTheDocument();
  });

  it('renders the builder for a new feed', () => {
    render(<NewFeedPage />);

    expect(screen.getByText('builder create')).toBeInTheDocument();
  });

  it.each([
    ['the owner', 'u1', true, 'builder edit feed-9'],
    ['anyone else', 'u2', true, m['feeds.builder.forbidden']()],
    ['the owner with only a cached copy', 'u1', false, m['feeds.builder.loading']()],
  ])('shows %s the right edit screen', async (_label, owner, fetched, text) => {
    detail.owner = owner;
    detail.fetched = fetched;
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <EditFeedPage params={Promise.resolve({ id: 'feed-9' })} />
        </Suspense>,
      );
    });

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(useFeedOptions).toHaveBeenLastCalledWith({ refetchOnMount: 'always' });
  });
});
