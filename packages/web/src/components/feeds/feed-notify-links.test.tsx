import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFeed, makeFeedSchemaResponse } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule } from '@/lib/test-utils/mocks';

const api = vi.hoisted(() => ({ get: vi.fn(), schema: vi.fn(), list: vi.fn(), items: vi.fn(), counts: vi.fn() }));

// Only what the reader itself reads: the notification settings and the channel list are not offered,
// so a request for either would fail the test.
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: { $get: api.list, schema: { $get: api.schema }, 'unread-counts': { $get: api.counts }, ':id': { $get: api.get, items: { $get: api.items } } },
  },
  apiOrigin: () => '',
}));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'u9', admin: false, username: 'reader' } }) }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/_feeds/feed-1',
  useSearchParams: () => new URLSearchParams(),
}));

import * as m from '@paraglide/messages.js';
import { slackSummaryText } from '@/lib/feed-notify';
import { FeedCover } from './feed-cover';
import { FeedReader } from './feed-reader';

const slack = { channelName: 'dev', timing: 'daily', timeOfDay: '09:00' } as const;

function renderCover(feed: ReturnType<typeof makeFeed>) {
  render(
    <FeedCover
      feed={feed}
      clauses={[]}
      count={null}
      countText={null}
      noPages={undefined}
      canEdit
      canDelete={false}
      canAdminDelete={false}
      onDelete={vi.fn()}
      onNextUnread={vi.fn()}
      onBack={vi.fn()}
    />,
  );
}
const row = () => screen.getByText(m['feeds.notify.title'](), { selector: 'dt' }).nextElementSibling;

describe('the ways to the notification settings', () => {
  it('has a button before edit and a row under the visibility on the cover', () => {
    renderCover(makeFeed({ slack }));

    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/_feeds/feed-1/notify', '/_feeds/feed-1/edit']);
    expect(row()).toHaveTextContent(slackSummaryText(slack));
    const terms = screen.getAllByRole('term').map((term) => term.textContent);
    expect(terms.indexOf(m['feeds.notify.title']())).toBe(terms.indexOf(m['feeds.builder.visibility']()) + 1);
  });

  it.each([null, undefined])('says there is none when the feed has %s', (value) => {
    renderCover(makeFeed({ slack: value }));

    expect(row()).toHaveTextContent(m['feeds.notify.cover_none']());
    fireEvent.click(screen.getByRole('link', { name: m['feeds.notify.title']() }));
  });
});

describe('the reader menu', () => {
  beforeEach(() => {
    api.get.mockResolvedValue(makeApiResponse(200, { feed: makeFeed({ slack }) }));
    api.list.mockResolvedValue(makeApiResponse(200, { feeds: [makeFeed({ slack })] }));
    api.schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
    api.items.mockResolvedValue(makeApiResponse(200, { items: [] }));
    api.counts.mockResolvedValue(makeApiResponse(200, { counts: [], truncated: false }));
  });

  it('offers the notification settings after the overview, to a reader who cannot edit, without a request', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <FeedReader id="feed-1" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: m['feeds.reader.actions']() })).toBeInTheDocument());
    await waitFor(() => expect(api.items).toHaveBeenCalled());
    const requests = () => Object.values(api).reduce((total, mock) => total + mock.mock.calls.length, 0);
    const before = requests();

    fireEvent.keyDown(screen.getByRole('button', { name: m['feeds.reader.actions']() }), { key: 'Enter' });
    const notify = await screen.findByRole('menuitem', { name: m['feeds.notify.title']() });

    const names = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).not.toContain(m['feeds.view.edit']());
    expect(names.indexOf(m['feeds.notify.title']())).toBe(names.indexOf(m['feeds.reader.overview']()) + 1);
    expect(notify).toHaveAttribute('href', '/_feeds/feed-1/notify');
    expect(requests()).toBe(before);
  });
});
