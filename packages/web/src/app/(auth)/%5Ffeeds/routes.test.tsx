import { act, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { describe, expect, it, vi } from 'vitest';

const { searchParamsGet } = vi.hoisted(() => ({ searchParamsGet: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: searchParamsGet }), useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/components/feeds/feed-view', () => ({ FeedView: ({ id }: { id: string }) => <div>view {id}</div> }));
// The list route only has to hand the URL's scope to the list itself.
vi.mock('@/components/feeds/feed-list', async () => {
  const { useSearchParams } = await import('next/navigation');
  return { FeedListPage: () => <div>list {useSearchParams().get('scope')}</div> };
});

import FeedPage from './[id]/page';
import FeedsPage from './page';

describe('feed routes', () => {
  it('renders the list, which reads the scope from the URL', () => {
    searchParamsGet.mockImplementation((key: string) => (key === 'scope' ? 'mine' : null));
    render(<FeedsPage />);

    expect(screen.getByText('list mine')).toBeInTheDocument();
  });

  it('renders the view for the id in the path', async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <FeedPage params={Promise.resolve({ id: 'feed-9' })} />
        </Suspense>,
      );
    });

    expect(screen.getByText('view feed-9')).toBeInTheDocument();
  });
});
