import type { Backlink, GetBacklinksResponse, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The real `useBacklinks` runs against a fake `/api/backlinks` that holds
// `total` backlinks and answers any `limit` the way the API does.
const { backlinksGet } = vi.hoisted(() => ({ backlinksGet: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClient: { backlinks: { $get: backlinksGet } } }));
vi.mock('@/lib/use-likers', () => ({
  useLikers: () => ({ data: { users: [], totalCount: 0 }, isLoading: false }),
  likersKeys: { pagePrefix: (id: string) => ['likers', id] },
}));
vi.mock('@/lib/use-seen', () => ({ useSeenUsers: () => ({ data: { seenUsers: [], seenUsersCount: 0 }, isLoading: false }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { BacklinkList } from './backlink-list';
import { MetaChipRow } from './meta-chip-row';

function makeBacklink(index: number): Backlink {
  return {
    _id: `b${index}`,
    page: 'page-1',
    fromPage: { _id: `f${index}`, path: `/from/${index}` },
    fromRevision: { _id: `r${index}`, author: null },
    updatedAt: '2026-05-01T00:00:00.000Z',
  } as Backlink;
}

function serveBacklinks(total: number) {
  backlinksGet.mockImplementation(async ({ query }: { query: { limit: string; offset: string } }) => {
    const limit = Number(query.limit);
    const offset = Number(query.offset);
    const body: GetBacklinksResponse = {
      backlinks: Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => makeBacklink(offset + i)),
      hasNext: offset + limit < total,
    };
    return { ok: true, json: async () => body };
  });
}

const page = {
  _id: 'page-1',
  path: '/docs/example',
  revision: { _id: 'rev-1', path: '/docs/example', body: '# hi', format: 'markdown', createdAt: '2026-05-01T00:00:00.000Z', author: null },
  creator: null,
  lastUpdateUser: null,
  commentCount: 0,
  createdAt: '2026-05-01T00:00:00.000Z',
  updatedAt: '2026-05-10T00:00:00.000Z',
  likerCount: 0,
  seenUsersCount: 0,
} as unknown as PageWithRevision;

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const rows = () => screen.queryAllByRole('link').filter((a) => a.getAttribute('href')?.startsWith('/from/'));
const readMore = () => screen.queryByRole('button', { name: m['page.backlinks_read_more']() });

async function clickReadMore() {
  const button = readMore();
  if (!button) throw new Error('no read-more button');
  await act(async () => {
    fireEvent.click(button);
  });
}

beforeAll(() => {
  // Radix Tooltip (MetaChipRow) measures through ResizeObserver, absent in jsdom.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  backlinksGet.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('BacklinkList', () => {
  it('shares one backlinks request with the header count on a page view', async () => {
    serveBacklinks(6);
    renderWithQuery(
      <>
        <MetaChipRow page={page} />
        <BacklinkList pageId="page-1" />
      </>,
    );
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(screen.getByRole('button', { name: m['page.meta_backlinks_aria']({ count: 6 }) })).toBeTruthy();
    expect(backlinksGet).toHaveBeenCalledTimes(1);
    expect(backlinksGet).toHaveBeenCalledWith({ query: { page_id: 'page-1', limit: '50', offset: '0' } });
  });

  it('renders nothing for a page with no backlinks', async () => {
    serveBacklinks(0);
    const { container } = renderWithQuery(<BacklinkList pageId="page-1" />);
    await waitFor(() => expect(backlinksGet).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container.firstChild).toBeNull();
  });

  it('shows all 5 without a read-more button', async () => {
    serveBacklinks(5);
    renderWithQuery(<BacklinkList pageId="page-1" />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(readMore()).toBeNull();
  });

  it('opens the 6th from the fetched data without another request', async () => {
    serveBacklinks(6);
    renderWithQuery(<BacklinkList pageId="page-1" />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    await clickReadMore();
    expect(rows()).toHaveLength(6);
    expect(readMore()).toBeNull();
    expect(backlinksGet).toHaveBeenCalledTimes(1);
  });

  it('opens all 50 five at a time from the single fetch', async () => {
    serveBacklinks(50);
    renderWithQuery(<BacklinkList pageId="page-1" />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    for (let shown = 10; shown <= 50; shown += 5) {
      await clickReadMore();
      expect(rows()).toHaveLength(shown);
    }
    expect(readMore()).toBeNull();
    expect(backlinksGet).toHaveBeenCalledTimes(1);
  });

  it('re-fetches only when read-more goes past the 50 already fetched', async () => {
    serveBacklinks(51);
    renderWithQuery(<BacklinkList pageId="page-1" />);
    await waitFor(() => expect(rows()).toHaveLength(5));
    for (let shown = 10; shown <= 50; shown += 5) {
      await clickReadMore();
      expect(rows()).toHaveLength(shown);
    }
    expect(backlinksGet).toHaveBeenCalledTimes(1);
    // The API reported more past the fetch limit, so read-more stays.
    expect(readMore()).not.toBeNull();

    // Hold the re-fetch so the in-flight state can be observed: the 50 rows
    // stay on screen with the spinner instead of the panel disappearing.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const serve = backlinksGet.getMockImplementation();
    backlinksGet.mockImplementationOnce(async (args: unknown) => {
      await gate;
      return serve?.(args);
    });
    await clickReadMore();
    await waitFor(() => expect(screen.getByRole('button', { name: m['common.loading']() })).toBeTruthy());
    expect(rows()).toHaveLength(50);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(rows()).toHaveLength(51));
    expect(backlinksGet).toHaveBeenCalledTimes(2);
    expect(backlinksGet).toHaveBeenLastCalledWith({ query: { page_id: 'page-1', limit: '55', offset: '0' } });
    expect(readMore()).toBeNull();
  });

  it("does not show the previous page's backlinks while another page loads", async () => {
    serveBacklinks(3);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <BacklinkList pageId="page-1" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(rows()).toHaveLength(3));

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backlinksGet.mockImplementationOnce(async () => {
      await gate;
      const body: GetBacklinksResponse = { backlinks: [], hasNext: false };
      return { ok: true, json: async () => body };
    });
    rerender(
      <QueryClientProvider client={client}>
        <BacklinkList pageId="page-2" />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(backlinksGet).toHaveBeenCalledTimes(2));
    expect(rows()).toHaveLength(0);

    await act(async () => {
      release();
    });
    expect(rows()).toHaveLength(0);
  });
});
