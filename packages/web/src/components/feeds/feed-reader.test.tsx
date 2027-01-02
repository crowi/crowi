import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FEED_ROLES, LONG_FEED_NAME, makeFeed, makeFeedResponseDefinition, makeFeedSchemaResponse } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, matchMediaImpl, nextLinkMockModule } from '@/lib/test-utils/mocks';

const api = vi.hoisted(() => ({
  get: vi.fn(),
  schema: vi.fn(),
  list: vi.fn(),
  items: vi.fn(),
  counts: vi.fn(),
  readAll: vi.fn(),
  undo: vi.fn(),
  remove: vi.fn(),
  adminRemove: vi.fn(),
  page: vi.fn(),
  read: vi.fn(),
  unread: vi.fn(),
  like: vi.fn(),
  unlike: vi.fn(),
  changes: vi.fn(),
}));
const { useAuth } = vi.hoisted(() => ({ useAuth: vi.fn() }));

// A URL the mocked router writes and the mocked `useSearchParams` follows.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { url: '/_feeds/feed-1' };
  const set = (url: string) => {
    state.url = url;
    for (const listener of listeners) listener();
  };
  return {
    state,
    set,
    push: vi.fn((url: string) => set(url)),
    replace: vi.fn((url: string) => set(url)),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: {
      $get: api.list,
      schema: { $get: api.schema },
      'unread-counts': { $get: api.counts },
      ':id': { $get: api.get, $delete: api.remove, items: { $get: api.items }, 'read-all': { $post: api.readAll, undo: { $post: api.undo } } },
    },
    admin: { feeds: { ':id': { $delete: api.adminRemove } } },
    pages: {
      $get: api.page,
      read: { $post: api.read },
      unread: { $post: api.unread },
      like: { $post: api.like },
      unlike: { $post: api.unlike },
      ':page_id': { changes: { $get: api.changes } },
    },
  },
  apiOrigin: () => '',
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: () => ({ snapshot: { policy: 'strict' }, status: 'strict' }),
}));
vi.mock('@/components/page-view/artifact-view', () => ({ ArtifactView: ({ page }: { page: { path: string } }) => <div data-artifact>{page.path}</div> }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  usePathname: () => '/_feeds/feed-1',
  useSearchParams: () => {
    const url = useSyncExternalStore(nav.subscribe, () => nav.state.url);
    return new URLSearchParams(url.split('?')[1] ?? '');
  },
}));

import * as m from '@paraglide/messages.js';
import { formatDistanceToNow } from '@/lib/date-utils';
import { type NotifyPayload, setNotifyBackend } from '@/lib/notify';
import { added, changed, definition, paragraph as fragmentParagraph, text as fragmentText, unchanged } from '@/lib/test-utils/change-fragments';
import { feedKeys } from '@/lib/use-feeds';
import { FeedReader } from './feed-reader';

const hex = (n: number) => n.toString(16).padStart(24, '0');
const DAY = 86_400_000;

type Stored = {
  _id: string;
  path: string;
  unread: boolean;
  lastRead: string | null;
  updatedAt: string;
  excerpt?: string;
  status?: string;
  contentType: 'markdown' | 'artifact';
  body?: unknown;
  toc?: { level: number; text: string; anchorId: string }[];
  /** The id of the current revision; derived from the page's when left out. */
  rev?: string;
};

const stored = (n: number, overrides: Partial<Stored> = {}): Stored => ({
  _id: hex(n),
  path: `/docs/guide-${n}`,
  unread: true,
  lastRead: null,
  updatedAt: new Date(Date.UTC(2026, 4, 20, 12) - n * 60_000).toISOString(),
  contentType: 'markdown',
  ...overrides,
});

const revisionOf = (row: Stored) => row.rev ?? `r${row._id}`;
const author = { _id: 'u7', username: 'sato', name: 'Sato', email: 'sato@example.com', createdAt: '2026-01-01T00:00:00.000Z' };

const listRow = (row: Stored) => ({
  _id: row._id,
  path: row.path,
  updatedAt: row.updatedAt,
  createdAt: row.updatedAt,
  contentType: row.contentType,
  lastUpdateUser: author,
  revision: { _id: revisionOf(row), contentType: row.contentType },
  commentCount: 2,
  likerCount: 3,
  isLiked: false,
  seenUsersCount: 0,
  access: null,
  ...(row.excerpt === undefined ? {} : { excerpt: row.excerpt }),
  read: { unread: row.unread, lastReadRevisionId: row.lastRead, readAt: row.lastRead ? row.updatedAt : null },
});

const paragraph = (text: string) => ({ type: 'paragraph', children: [{ type: 'text', value: text }] });

const pageOf = (row: Stored) => ({
  ...listRow(row),
  status: row.status ?? 'published',
  redirectTo: null,
  revision: {
    _id: revisionOf(row),
    path: row.path,
    contentType: row.contentType,
    body: 'body',
    format: 'markdown',
    createdAt: row.updatedAt,
    renderedAst: row.body ?? { type: 'root', children: [paragraph(`Body of ${row.path}`)] },
    ...(row.toc ? { meta: { toc: row.toc } } : {}),
  },
});

const changeBlocks = () => [
  unchanged(fragmentParagraph(fragmentText('Same as before'))),
  added(fragmentParagraph(fragmentText('Brand new line'))),
  unchanged(fragmentParagraph(fragmentText('Also the same'))),
  added(fragmentParagraph(fragmentText('Second new line'))),
];

const changesAnswer = (row: Stored, overrides: Record<string, unknown> = {}) =>
  makeApiResponse(200, {
    page_id: row._id,
    current_revision_id: revisionOf(row),
    base_revision_id: hex(900),
    renderer_version: 'test',
    mode: 'changes',
    reason: null,
    blocks: changeBlocks(),
    changed_blocks: 2,
    ...overrides,
  });

/** A small model of the API the screen talks to. */
let pages: Stored[];
let pageSize: number;
let countOverride: { count: number; truncated: boolean } | null;

const find = (id: string) => pages.find((row) => row._id === id);
const unreadCount = () => pages.filter((row) => row.unread).length;

function serve() {
  api.items.mockImplementation(async ({ query }) => {
    const source = query.unread ? pages.filter((row) => row.unread) : pages;
    const from = Number(query.cursor ?? 0);
    const to = from + pageSize;
    return makeApiResponse(200, { items: source.slice(from, to).map(listRow), ...(to < source.length ? { nextCursor: String(to) } : {}) });
  });
  api.counts.mockImplementation(async () =>
    makeApiResponse(200, { counts: [{ feedId: 'feed-1', ...(countOverride ?? { count: unreadCount(), truncated: false }) }], truncated: false }),
  );
  api.page.mockImplementation(async ({ query }) => {
    const row = find(query.page_id);
    return row ? makeApiResponse(200, { page: pageOf(row) }) : makeApiResponse(404, {});
  });
  api.read.mockImplementation(async ({ json }) => {
    const row = find(json.page_id) as Stored;
    const previous = row.lastRead;
    row.unread = false;
    row.lastRead = json.revision_id;
    return makeApiResponse(200, { pageId: row._id, marked: true, revisionId: json.revision_id, previousRevisionId: previous, readAt: row.updatedAt });
  });
  api.changes.mockImplementation(async ({ param }) => changesAnswer(find(param.page_id) as Stored));
  api.unread.mockImplementation(async ({ json }) => {
    const row = find(json.page_id) as Stored;
    row.unread = true;
    row.lastRead = null;
    return makeApiResponse(200, { pageId: row._id, previousRevisionId: null });
  });
}

const toasts: NotifyPayload[] = [];
const dismissed: (string | number)[] = [];
const toast = (message: string) => toasts.find((payload) => payload.message === message);

const signIn = (id = 'u1', admin = false) => useAuth.mockReturnValue({ user: { id, admin, username: 'me' } });
const serveFeed = (feed = makeFeed()) => api.get.mockResolvedValue(makeApiResponse(200, { feed }));

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  nav.push.mockClear();
  nav.replace.mockClear();
  nav.state.url = '/_feeds/feed-1';
  signIn();
  pages = [stored(1), stored(2), stored(3, { unread: false, lastRead: 'r-old' })];
  pageSize = 20;
  countOverride = null;
  serve();
  serveFeed();
  api.schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
  api.list.mockResolvedValue(makeApiResponse(200, { feeds: [makeFeed(), makeFeed({ id: 'feed-2', name: 'Specs' })] }));
  toasts.length = 0;
  dismissed.length = 0;
  setNotifyBackend({ show: (payload) => toasts.push(payload), dismiss: (id) => dismissed.push(id) });
});

function renderReader() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <FeedReader id="feed-1" />
    </QueryClientProvider>,
  );
  return { client, ...view };
}

const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button[data-page-id]'));
const rowOf = (n: number) => document.querySelector<HTMLButtonElement>(`button[data-page-id="${hex(n)}"]`) as HTMLButtonElement;
const loaded = (count = 2) => waitFor(() => expect(rows()).toHaveLength(count));
const pane = () => screen.getByRole('region', { name: m['feeds.reader.pane_label']() });
const statusText = () => screen.getByRole('status').textContent ?? '';
const key = (value: string, init: KeyboardEventInit = {}, target: Element = document.activeElement ?? document.body) =>
  fireEvent.keyDown(target, { key: value, ...init });
const button = (name: string) => screen.queryByRole('button', { name });
const openedPage = () => new URLSearchParams(nav.state.url.split('?')[1] ?? '').get('page');
const bodyShown = (n: number) => screen.findByText(`Body of /docs/guide-${n}`);
const menuItem = async (opener: string, name: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: opener }), { key: 'Enter' });
  return screen.findByRole('menuitem', { name });
};

describe('layout and URL', () => {
  it('has two scrolling panes in three columns that narrow and collapse, and only the list while nothing is open', async () => {
    renderReader();
    await loaded();

    const grid = document.querySelector('[data-feed-reader] > div') as HTMLElement;
    expect(grid.className).toContain('grid-cols-1');
    expect(grid.className).toContain('min-[46rem]:grid-cols-[52px_17rem_minmax(0,1fr)]');
    expect(grid.className).toContain('min-[64.0625rem]:grid-cols-[52px_21rem_minmax(0,1fr)]');
    expect(document.querySelector('[data-feed-reader]')?.className).toContain('overflow-hidden');
    expect(rows()[0].closest('.overflow-y-auto')).not.toBe(pane());
    expect(pane().className).toContain('overflow-y-auto');
    expect(pane().className).toContain('hidden min-[46rem]:block');

    fireEvent.click(rows()[0]);
    await bodyShown(1);
    expect(pane().className).not.toContain('hidden');
    expect(screen.getByRole('region', { name: m['feeds.reader.list_label']() }).className).toContain('hidden min-[46rem]:flex');
  });

  it('shows the overview even on a narrow screen, with a way back to the list', async () => {
    renderReader();
    await loaded();

    fireEvent.click(await menuItem(m['feeds.reader.actions'](), m['feeds.reader.overview']()));
    await waitFor(() => expect(pane().className).not.toContain('hidden'));
    fireEvent.click(within(pane()).getByRole('button', { name: m['feeds.reader.back_to_list']() }));
    expect(pane().className).toContain('hidden min-[46rem]:block');
  });

  it('pushes on the first open and replaces for moves, close and filter, never scrolling', async () => {
    renderReader();
    await loaded();

    fireEvent.click(rows()[0]);
    expect(nav.push).toHaveBeenLastCalledWith(`/_feeds/feed-1?page=${hex(1)}`, { scroll: false });
    fireEvent.click(rows()[1]);
    expect(nav.replace).toHaveBeenLastCalledWith(`/_feeds/feed-1?page=${hex(2)}`, { scroll: false });
    act(() => void key('Escape'));
    expect(nav.replace).toHaveBeenLastCalledWith('/_feeds/feed-1', { scroll: false });
    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.filter_all']() }));
    expect(nav.replace).toHaveBeenLastCalledWith('/_feeds/feed-1?filter=all', { scroll: false });
    expect(nav.push).toHaveBeenCalledTimes(1);
  });

  it('reads the open page and the filter from the URL, ignoring a page that is not an id', async () => {
    nav.state.url = '/_feeds/feed-1?page=nope&filter=all';
    renderReader();
    await loaded(3);

    expect(api.page).not.toHaveBeenCalled();
    act(() => nav.set(`/_feeds/feed-1?page=${hex(2)}&filter=all`));
    await bodyShown(2);
  });

  it('shows one not-found card for a feed or listing that answers 404', async () => {
    api.items.mockResolvedValue(makeApiResponse(404, {}));
    renderReader();

    expect(await screen.findByText(m['feeds.view.not_found_body']())).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('the list', () => {
  it('shows each row with its title, author, marks and excerpt as text', async () => {
    pages = [
      stored(1, { lastRead: 'r-old', excerpt: '<b>bold</b> start', contentType: 'artifact' }),
      stored(2, { path: '/user/sato/memo/2026/12/24', unread: false, lastRead: 'r' }),
      stored(3, { updatedAt: new Date(Date.UTC(2026, 4, 20, 12) - 2 * DAY).toISOString() }),
    ];
    nav.state.url = '/_feeds/feed-1?filter=all';
    renderReader();
    await loaded(3);

    const first = within(rowOf(1));
    expect(first.getByText('guide-1')).toBeInTheDocument();
    expect(first.getByText('Sato')).toBeInTheDocument();
    expect(first.getByText('<b>bold</b> start')).toBeInTheDocument();
    expect(first.getByText(m['feeds.reader.updated_badge']())).toBeInTheDocument();
    expect(rowOf(1).querySelector('[data-artifact-icon]')).not.toBeNull();
    expect(rowOf(1).querySelector('[data-unread-dot]')).not.toBeNull();
    expect(rowOf(1)).toHaveTextContent(m['feeds.unread.label']());
    expect(rowOf(1).querySelector('b')).toBeNull();

    expect(rowOf(2).querySelector('[data-unread-dot]')).toBeNull();
    expect(within(rowOf(2)).getByText('2026/12/24').className).toContain('text-muted-foreground');
    expect(within(rowOf(2)).getByTitle('/user/sato/memo/')).toBeInTheDocument();
    expect(within(rowOf(2)).queryByText(m['feeds.reader.updated_badge']())).not.toBeInTheDocument();
    expect(rowOf(2).textContent).not.toContain('start');
    // Only a number-only title says where it is.
    expect(rowOf(1).textContent).not.toContain('/docs');

    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(2);
  });

  it('heads each local day as today, yesterday, or its date', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 4, 20, 18));
    pages = [new Date(2026, 4, 20, 9), new Date(2026, 4, 19, 9), new Date(2026, 4, 2, 9), new Date(2025, 11, 22, 9)].map((date, index) =>
      stored(index + 1, { updatedAt: date.toISOString() }),
    );
    renderReader();
    await loaded(4);

    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['今日', '昨日', '5月2日', '2025年12月22日']);
    vi.useRealTimers();
  });

  it('says what an artifact is where an excerpt would be', async () => {
    pages = [stored(1, { contentType: 'artifact' }), stored(2)];
    renderReader();
    await loaded();

    expect(within(rowOf(1)).getByText(m['feeds.reader.artifact_excerpt']())).toBeInTheDocument();
    expect(within(rowOf(2)).queryByText(m['feeds.reader.artifact_excerpt']())).not.toBeInTheDocument();
  });

  it('asks for unread only on the unread filter and drops pages repeated across loads', async () => {
    pageSize = 1;
    api.items.mockImplementation(async ({ query }) =>
      makeApiResponse(200, { items: [listRow(pages[0]), ...(query.cursor ? [listRow(pages[1])] : [])], ...(query.cursor ? {} : { nextCursor: 'c1' }) }),
    );
    renderReader();
    await loaded(1);
    expect(api.items.mock.calls[0][0].query).toEqual({ limit: '20', unread: 'true' });

    fireEvent.click(screen.getByRole('button', { name: m['page_list.load_more']() }));
    await loaded(2);
    expect(api.items.mock.calls.at(-1)?.[0].query).toEqual({ limit: '20', unread: 'true', cursor: 'c1' });
  });

  it('loads the next page once, without moving, when n or j runs off the end', async () => {
    pageSize = 1;
    nav.state.url = '/_feeds/feed-1?filter=all';
    renderReader();
    await loaded(1);
    act(() => void key('j'));
    expect(openedPage()).toBe(hex(1));
    api.items.mockClear();
    api.items.mockReturnValue(new Promise(() => {}));

    await bodyShown(1);
    act(() => void key('j'));
    act(() => void key('j'));
    expect(openedPage()).toBe(hex(1));
    expect(api.items.mock.calls.filter(([args]) => args.query.cursor)).toHaveLength(1);
    expect(statusText()).toContain(m['feeds.reader.loading_more']());
  });

  it('tells a feed with no page from one that has been read', async () => {
    pages = [];
    renderReader();

    expect(await screen.findByText(m['feeds.reader.empty_none']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.reader.empty_none_body']())).toBeInTheDocument();
  });

  it('offers the read pages once everything is read, even with a cursor left on the server', async () => {
    api.items.mockImplementation(async ({ query }) =>
      makeApiResponse(200, { items: query.unread ? [] : [listRow(stored(3, { unread: false }))], ...(query.unread ? { nextCursor: 'older' } : {}) }),
    );
    countOverride = { count: 0, truncated: false };
    renderReader();

    expect((await screen.findAllByText(m['feeds.reader.empty_unread_all_read']())).length).toBeGreaterThan(0);
    expect(button(m['page_list.load_more']())).not.toBeInTheDocument();
    expect(button(m['feeds.reader.mark_all']())).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.show_read']() }));
    expect(nav.replace).toHaveBeenLastCalledWith('/_feeds/feed-1?filter=all', { scroll: false });
  });

  it('stops at an exact count and points at All for the older pages', async () => {
    pageSize = 2;
    pages = [stored(1), stored(2), stored(4)];
    countOverride = { count: 1, truncated: false };
    renderReader();
    await loaded(1);

    expect(screen.getByText(m['feeds.reader.unread_window_end']())).toBeInTheDocument();
    expect(button(m['page_list.load_more']())).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['feeds.reader.show_all']() })).toBeInTheDocument();
  });

  it('keeps loading when the count is a lower bound', async () => {
    api.items.mockResolvedValue(makeApiResponse(200, { items: [], nextCursor: 'c1' }));
    countOverride = { count: 0, truncated: true };
    renderReader();

    expect(await screen.findByText(m['feeds.reader.empty_more']())).toBeInTheDocument();
    expect(button(m['page_list.load_more']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.reader.empty_unread_all_read']())).not.toBeInTheDocument();
  });

  it('dots the feed item of the rail and names the count while something is unread', async () => {
    renderReader();
    await loaded();

    const link = screen.getByRole('link', { name: m['feeds.unread.rail_label']({ count: '2' }) });
    expect(link.querySelector('[data-pip]')).not.toBeNull();
  });

  it('leaves the rail without a dot when nothing is unread', async () => {
    countOverride = { count: 0, truncated: false };
    nav.state.url = '/_feeds/feed-1?filter=all';
    renderReader();
    await loaded(3);

    await waitFor(() => expect(button(m['feeds.reader.mark_all']())).toBeDisabled());
    const link = within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('link', { name: m['feeds.nav']() });
    expect(link.querySelector('[data-pip]')).toBeNull();
  });

  it('marks the pressed filter and shows the unread count on it', async () => {
    renderReader();
    await loaded();

    const unread = screen.getByRole('button', { name: `${m['feeds.reader.filter_unread']()} 2` });
    expect(unread).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: m['feeds.reader.filter_all']() })).toHaveAttribute('aria-pressed', 'false');
  });

  it('links the other feeds, on All when nothing of theirs is unread', async () => {
    api.counts.mockResolvedValue(
      makeApiResponse(200, {
        counts: [
          { feedId: 'feed-1', count: 2, truncated: false },
          { feedId: 'feed-2', count: 0, truncated: false },
        ],
        truncated: false,
      }),
    );
    renderReader();
    await loaded();
    expect(api.list).not.toHaveBeenCalled();

    const specs = await menuItem(m['feeds.reader.switch_feed']({ name: 'Daily reports' }), 'Specs');
    expect(specs).toHaveAttribute('href', '/_feeds/feed-2?filter=all');
    expect(screen.getByRole('menuitem', { name: m['feeds.reader.feed_list']() })).toHaveAttribute('href', '/_feeds');
  });
});

describe('keys', () => {
  it('opens the next unread, steps, closes and says when nothing is left', async () => {
    renderReader();
    await loaded();

    act(() => void key('n'));
    expect(openedPage()).toBe(hex(1));
    await bodyShown(1);
    act(() => void key('j'));
    expect(openedPage()).toBe(hex(2));
    act(() => void key('k'));
    expect(openedPage()).toBe(hex(1));
    act(() => void key('Escape'));
    expect(openedPage()).toBeNull();

    // Page 1 is read and stays listed, so the next unread is the second page.
    await waitFor(() => expect(rowOf(1).querySelector('[data-unread-dot]')).toBeNull());
    act(() => void key('n'));
    expect(openedPage()).toBe(hex(2));
    await bodyShown(2);
    await waitFor(() => expect(rowOf(2).querySelector('[data-unread-dot]')).toBeNull());
    expect(toast(m['feeds.reader.no_more_unread']())).toBeUndefined();
    act(() => void key('n'));
    expect(toast(m['feeds.reader.no_more_unread']())).toBeDefined();
  });

  it('does not say nothing is left while the list is still being read', async () => {
    api.items.mockReturnValue(new Promise(() => {}));
    renderReader();
    await screen.findByRole('region', { name: m['feeds.reader.list_label']() });

    act(() => void key('n'));
    act(() => void key(' '));

    expect(toast(m['feeds.reader.no_more_unread']())).toBeUndefined();
    expect(screen.queryByText(m['feeds.reader.no_more_unread'](), { exact: false })).not.toBeInTheDocument();
  });

  it('scrolls the page with Space, then moves to the next unread at the end', async () => {
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    const scrollBy = vi.fn();
    Object.defineProperties(pane(), {
      scrollBy: { value: scrollBy, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });

    act(() => void key(' '));
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 340, behavior: 'smooth' });
    vi.spyOn(window, 'matchMedia').mockImplementation(matchMediaImpl((query) => query.includes('reduced-motion')));
    act(() => void key(' '));
    expect(scrollBy).toHaveBeenLastCalledWith({ top: 340, behavior: 'auto' });

    pane().scrollTop = 600;
    act(() => void key(' '));
    expect(openedPage()).toBe(hex(2));
  });

  it.each(['audio', 'video'])('leaves Space to a focused %s player in the page', async (tag) => {
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    const scrollBy = vi.fn();
    Object.defineProperties(pane(), { scrollBy: { value: scrollBy }, scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    const player = pane().appendChild(document.createElement(tag));

    expect(key(' ', {}, player)).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(openedPage()).toBe(hex(1));
    player.remove();
  });

  it('opens the next unread with Space over the cover, but not from a button', async () => {
    renderReader();
    await loaded();
    Object.defineProperties(pane(), { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });

    expect(key(' ', {}, rows()[1])).toBe(true);
    expect(openedPage()).toBeNull();
    act(() => void key(' ', {}, document.body));
    expect(openedPage()).toBe(hex(1));
  });

  it('opens the page in a new tab with v, once per press', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    act(() => void key('v', { repeat: true }));
    expect(open).not.toHaveBeenCalled();
    expect(key('v')).toBe(false);
    expect(open).toHaveBeenCalledWith('/docs/guide-1', '_blank', 'noopener');
    expect(key('x')).toBe(true);
  });

  it('takes no key while a dialog, a menu or a maximized view is open', async () => {
    renderReader();
    await loaded();

    fireEvent.keyDown(screen.getByRole('button', { name: m['feeds.reader.actions']() }), { key: 'Enter' });
    const menu = await screen.findByRole('menu');
    act(() => void key('n', {}, menu));
    expect(openedPage()).toBeNull();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    const overlay = document.body.appendChild(document.createElement('div'));
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    act(() => void key('n', {}, document.body));
    expect(openedPage()).toBeNull();
    overlay.remove();

    act(() => void key('n', {}, document.body));
    expect(openedPage()).toBe(hex(1));
  });

  it('takes no key while the full screen table of the body is open', async () => {
    const table = {
      type: 'table',
      align: [null],
      children: [{ type: 'tableRow', children: [{ type: 'tableCell', children: [{ type: 'text', value: 'cell' }] }] }],
    };
    pages = [stored(1, { body: { type: 'root', children: [paragraph('Body of /docs/guide-1'), table] } }), stored(2)];
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    fireEvent.click(screen.getByRole('button', { name: m['page.table_fullscreen_open']() }));
    const dialog = await screen.findByRole('dialog');
    act(() => void key('j', {}, dialog));
    expect(openedPage()).toBe(hex(1));
  });
});

describe('the open page', () => {
  it('renders markdown through the body renderer and an artifact through its view', async () => {
    pages = [stored(1), stored(2, { contentType: 'artifact' })];
    renderReader();
    await loaded();

    fireEvent.click(rows()[0]);
    await bodyShown(1);
    expect(pane().querySelector('[data-crowi-content-boundary="document"]')).not.toBeNull();
    fireEvent.click(rows()[1]);
    await waitFor(() => expect(pane().querySelector('[data-artifact]')).toHaveTextContent('/docs/guide-2'));
  });

  it('wires heading links, same-page links and diagrams to the page and the pane, with no table of contents', async () => {
    const heading = (id: string, text: string) => ({ type: 'heading', depth: 2, data: { hProperties: { id } }, children: [{ type: 'text', value: text }] });
    pages = [
      stored(1, {
        toc: [
          { level: 2, text: 'Part', anchorId: 'part' },
          { level: 2, text: 'More', anchorId: 'more' },
        ],
        body: {
          type: 'root',
          children: [
            paragraph('Body of /docs/guide-1'),
            { type: 'paragraph', children: [{ type: 'link', url: '#part', children: [{ type: 'text', value: 'jump' }] }] },
            heading('part', 'Part'),
            heading('more', 'More'),
            { type: 'html', data: { g: 1 }, value: '<img class="diagram-embed fake-diagram-embed" alt="Diagram" src="data:image/svg+xml;base64,PHN2Zy8+">' },
          ],
        },
      }),
    ];
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    renderReader();
    await loaded(1);
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    expect(within(pane()).getByRole('button', { name: m['page.diagram_zoom']() })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: m['page.toc_heading']() })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['page.toc_label']() })).not.toBeInTheDocument();

    fireEvent.click(within(pane()).getAllByRole('button', { name: 'Copy link to this section' })[0]);
    expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}/docs/guide-1#part`);

    const url = nav.state.url;
    scrollIntoView.mockClear();
    expect(fireEvent.click(within(pane()).getByRole('link', { name: 'jump' }))).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(scrollIntoView.mock.contexts[0]).toBe(pane().querySelector('[id="part"]'));
    expect(nav.state.url).toBe(url);
    expect(window.location.hash).toBe('');
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('is announced, labelled and focused, and hands the focus back on close', async () => {
    renderReader();
    await loaded();
    fireEvent.click(rows()[1]);
    await bodyShown(2);

    expect(rows()[1]).toHaveAttribute('aria-current', 'true');
    expect(pane()).toHaveAttribute('tabindex', '0');
    expect(pane()).toHaveFocus();
    const article = within(pane()).getByRole('article');
    expect(document.getElementById(article.getAttribute('aria-labelledby') as string)).toHaveTextContent('guide-2');
    expect(statusText()).toContain(m['feeds.reader.position']({ total: 2, index: 2, unread: '2' }));
    await waitFor(() => expect(statusText()).toContain(m['feeds.reader.marked_read']()));

    act(() => void key('Escape'));
    expect(rows()[1]).toHaveFocus();
  });

  it('lists the keys on the cover', async () => {
    renderReader();
    await loaded();

    for (const text of ['help_next', 'help_step', 'help_space', 'help_change', 'help_unread', 'help_open', 'help_close'] as const) {
      expect(within(pane()).getByText(m[`feeds.reader.${text}`]())).toBeInTheDocument();
    }
  });

  it('records the read once, after the body is shown', async () => {
    let answer: (value: unknown) => void = () => {};
    renderReader();
    await loaded();
    api.page.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    fireEvent.click(rows()[0]);
    expect(api.read).not.toHaveBeenCalled();

    await act(async () => answer(makeApiResponse(200, { page: pageOf(pages[0]) })));
    await waitFor(() => expect(api.read).toHaveBeenCalledWith({ json: { page_id: hex(1), revision_id: revisionOf(pages[0]) } }));
    await bodyShown(1);
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it.each(['deleted', 'draft', 'wip', 'deprecated'])('says a %s page cannot be read here and records nothing', async (status) => {
    pages = [stored(1, { status }), stored(2)];
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);

    expect(await screen.findByText(m['feeds.reader.page_not_readable_title']())).toBeInTheDocument();
    expect(within(pane()).getByRole('button', { name: m['feeds.reader.to_list']() })).toBeInTheDocument();
    expect(api.read).not.toHaveBeenCalled();
  });

  it('does not mark a gone or unreadable page unread with m', async () => {
    pages = [stored(1, { status: 'deleted' }), stored(2)];
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await screen.findByText(m['feeds.reader.page_not_readable_title']());
    act(() => void key('m'));

    api.page.mockResolvedValueOnce(makeApiResponse(404, {}));
    fireEvent.click(rows()[1]);
    await screen.findByText(m['feeds.reader.page_gone_title']());
    act(() => void key('m'));
    await act(async () => {});
    expect(api.unread).not.toHaveBeenCalled();
  });

  it.each([404, 403])('says a page answering %i is gone and offers the next unread', async (status) => {
    renderReader();
    await loaded();
    api.page.mockResolvedValueOnce(makeApiResponse(status, {}));
    fireEvent.click(rows()[0]);

    expect(await screen.findByText(m['feeds.reader.page_gone_title']())).toBeInTheDocument();
    expect(api.read).not.toHaveBeenCalled();
    fireEvent.click(within(pane()).getByRole('button', { name: m['feeds.reader.next_unread']() }));
    expect(openedPage()).toBe(hex(2));
  });

  it('marks a page as updated from the revision read before, once recorded', async () => {
    pages = [stored(1, { lastRead: 'r-old' }), stored(2)];
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(pages[0].unread).toBe(false));

    expect(within(pane()).getByText(m['feeds.reader.updated_badge']())).toBeInTheDocument();
    expect(within(rowOf(1)).getByText(m['feeds.reader.updated_badge']())).toBeInTheDocument();
    fireEvent.click(rows()[1]);
    await bodyShown(2);
    await waitFor(() => expect(pages[1].unread).toBe(false));
    expect(within(pane()).queryByText(m['feeds.reader.updated_badge']())).not.toBeInTheDocument();
  });

  it('shows likes and comments under the body', async () => {
    api.like.mockResolvedValue(makeApiResponse(200, { page: { ...pageOf(stored(1)), isLiked: true, likerCount: 4 } }));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    const like = within(pane()).getByRole('button', { name: m['feeds.reader.like_aria']({ count: 3, action: m['page.like_aria_add']() }) });
    api.page.mockImplementation(async () => makeApiResponse(200, { page: { ...pageOf(pages[0]), isLiked: true, likerCount: 4 } }));
    fireEvent.click(like);
    await waitFor(() => expect(like).toHaveTextContent('4'));
    expect(like).toHaveAttribute('aria-pressed', 'true');

    const comments = within(pane()).getByRole('link', { name: m['feeds.reader.comments_aria']({ count: 2 }) });
    expect(comments).toHaveAttribute('href', '/docs/guide-1#comments-heading');
    expect(comments).toHaveAttribute('rel', 'noopener noreferrer');
    const link = within(pane()).getByRole('link', { name: m['feeds.reader.open_page']() });
    expect(link).toHaveAttribute('href', '/docs/guide-1');
    expect(link).toHaveAttribute('target', '_blank');
    act(() => void key('v'));
    expect(open).toHaveBeenCalled();
  });

  it('names the next unread under the body, with the parent only for a number-only title', async () => {
    pages = [stored(1), stored(2, { path: '/user/sato/memo/2026/12/24' })];
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    const card = within(pane()).getByRole('button', { name: /2026\/12\/24/ });
    expect(card).toHaveTextContent('/user/sato/memo/');
    expect(within(pane()).getByText('/docs/')).toBeInTheDocument();
  });

  it('reads the body again when the list holds a newer revision or the window regains focus', async () => {
    const { client } = renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(pages[0].unread).toBe(false));
    api.page.mockClear();

    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(api.page).toHaveBeenCalledTimes(1));

    api.page.mockClear();
    api.items.mockResolvedValue(makeApiResponse(200, { items: [{ ...listRow(pages[0]), revision: { _id: 'r-new', contentType: 'markdown' } }] }));
    await act(() => client.refetchQueries({ queryKey: feedKeys.itemsOf('feed-1') }));
    await waitFor(() => expect(api.page).toHaveBeenCalled());
  });

  it('reads the body again when the read finds the page has moved on', async () => {
    api.read.mockResolvedValue(makeApiResponse(200, { pageId: hex(1), marked: false, revisionId: 'r-new', previousRevisionId: null, readAt: null }));
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);

    await waitFor(() => expect(api.page).toHaveBeenCalledTimes(2));
    expect(statusText()).toContain(m['feeds.reader.not_marked_read']());
    expect(rowOf(1).querySelector('[data-unread-dot]')).not.toBeNull();
  });
});

describe('kept rows and unread', () => {
  it('keeps a read row in place on the unread list until the filter changes', async () => {
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(api.items.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(rowOf(1).querySelector('[data-unread-dot]')).toBeNull());

    expect(rows().map((row) => row.dataset.pageId)).toEqual([hex(1), hex(2)]);
    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.filter_all']() }));
    await loaded(3);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${m['feeds.reader.filter_unread']()} \\d+$`) }));
    await loaded(1);
    expect(rowOf(2)).not.toBeNull();
  });

  const openAndClose = async (n: number) => {
    fireEvent.click(rowOf(n));
    await bodyShown(n);
    await waitFor(() => expect(rowOf(n).querySelector('[data-unread-dot]')).toBeNull());
    act(() => void key('Escape'));
  };

  it('drops the kept rows when the definition changes', async () => {
    const { client } = renderReader();
    await loaded();
    await openAndClose(1);
    expect(rows()).toHaveLength(2);

    serveFeed(makeFeed({ updatedAt: '2026-06-01T00:00:00.000Z' }));
    await act(() => client.refetchQueries({ queryKey: feedKeys.detail('feed-1', 'u1') }));
    await loaded(1);
    expect(rowOf(1)).toBeNull();
  });

  it('drops the kept rows after marking all read', async () => {
    api.readAll.mockImplementation(async () => {
      for (const row of pages) row.unread = false;
      return makeApiResponse(200, { changes: [{ pageId: hex(2), previousRevisionId: null, previousReadAt: null }], count: 1, truncated: false });
    });
    renderReader();
    await loaded();
    await openAndClose(1);
    expect(rows()).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.mark_all']() }));
    await waitFor(() => expect(rows()).toHaveLength(0));
  });

  it('drops the kept rows after an undo', async () => {
    api.readAll.mockResolvedValue(
      makeApiResponse(200, { changes: [{ pageId: hex(2), previousRevisionId: null, previousReadAt: null }], count: 1, truncated: false }),
    );
    api.undo.mockResolvedValue(makeApiResponse(200, { restored: 1 }));
    renderReader();
    await loaded();
    await openAndClose(1);
    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.mark_all']() }));
    await waitFor(() => expect(toast(m['feeds.reader.mark_all_read_done']({ count: 1 }))).toBeDefined());
    await loaded(1);
    // Read again after mark-all, so a row is kept again before the undo.
    await openAndClose(2);
    expect(rowOf(2)).not.toBeNull();

    await act(async () => toast(m['feeds.reader.mark_all_read_done']({ count: 1 }))?.action?.onClick());
    await waitFor(() => expect(toast(m['feeds.reader.undone']())).toBeDefined());
    await waitFor(() => expect(rowOf(2)).toBeNull());
  });

  it('marks the open page unread with m, keeping its row after the list is read again', async () => {
    countOverride = null;
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(rowOf(1).querySelector('[data-unread-dot]')).toBeNull());
    // The count can lag behind; the kept copy must hold the row anyway.
    countOverride = { count: 0, truncated: false };

    act(() => void key('m'));
    await waitFor(() => expect(toast(m['feeds.reader.marked_unread']())).toBeDefined());
    expect(api.unread).toHaveBeenCalledWith({ json: { page_id: hex(1) } });
    await waitFor(() => expect(rowOf(1).querySelector('[data-unread-dot]')).not.toBeNull());
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(statusText()).toContain(m['feeds.reader.marked_unread']());
  });

  it('disables the button while sending and keeps the state when it fails', async () => {
    let answer: (value: unknown) => void = () => {};
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(rowOf(1).querySelector('[data-unread-dot]')).toBeNull());
    api.unread.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );

    const unreadButton = within(pane()).getByRole('button', { name: m['feeds.reader.mark_unread']() });
    fireEvent.click(unreadButton);
    await waitFor(() => expect(unreadButton).toBeDisabled());
    await act(async () => answer(makeApiResponse(500, {})));
    await waitFor(() => expect(toast(m['feeds.reader.mark_unread_failed']())).toBeDefined());
    expect(rowOf(1).querySelector('[data-unread-dot]')).toBeNull();
  });
});

describe('mark all read', () => {
  const change = (n: number, previous: string | null = null) => ({
    pageId: hex(n),
    previousRevisionId: previous,
    previousReadAt: previous ? '2026-05-01T00:00:00.000Z' : null,
  });
  const readAllAnswer = (changes: unknown[], nextCursor?: string, truncated = false) =>
    makeApiResponse(200, { changes, count: changes.length, truncated, ...(nextCursor ? { nextCursor } : {}) });
  const markAll = () => screen.getByRole('button', { name: m['feeds.reader.mark_all']() });

  it('starts from the beginning every time, closes the page and offers undo only in the toast', async () => {
    api.readAll.mockResolvedValue(readAllAnswer([change(1), change(2)]));
    renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);

    fireEvent.click(markAll());
    await waitFor(() => expect(toast(m['feeds.reader.mark_all_read_done']({ count: 2 }))).toBeDefined());
    expect(openedPage()).toBeNull();
    expect(button(m['feeds.reader.undo']())).not.toBeInTheDocument();
    fireEvent.click(markAll());
    await waitFor(() => expect(api.readAll).toHaveBeenCalledTimes(2));
    expect(api.readAll.mock.calls.map(([args]) => args.json)).toEqual([{}, {}]);
  });

  it('undoes every change of the operation, 100 at a time, with the first state of a page', async () => {
    const many = Array.from({ length: 150 }, (_, i) => change(100 + i));
    api.readAll
      .mockResolvedValueOnce(readAllAnswer(many.slice(0, 100), 'c1'))
      .mockResolvedValueOnce(readAllAnswer(many.slice(100), 'c2'))
      .mockResolvedValueOnce(readAllAnswer([change(100, 'a'.repeat(24))]));
    api.undo.mockResolvedValueOnce(makeApiResponse(200, { restored: 100 })).mockResolvedValueOnce(makeApiResponse(500, {}));
    api.undo.mockResolvedValue(makeApiResponse(200, { restored: 50 }));
    renderReader();
    await loaded();

    fireEvent.click(markAll());
    await waitFor(() => expect(toast(m['feeds.reader.mark_all_read_done']({ count: 151 }))).toBeDefined());
    await act(async () => toast(m['feeds.reader.mark_all_read_done']({ count: 151 }))?.action?.onClick());
    await waitFor(() => expect(toast(m['feeds.reader.undo_failed']())).toBeDefined());
    await act(async () => toast(m['feeds.reader.undo_failed']())?.action?.onClick());
    await waitFor(() => expect(toast(m['feeds.reader.undone']())).toBeDefined());

    const sent = api.undo.mock.calls.map(([args]) => args.json.changes);
    expect(sent.map((changes) => changes.length)).toEqual([100, 50, 50]);
    expect(sent[0][0]).toEqual(change(100));
    expect(sent[2]).toEqual(sent[1]);
  });

  it('is disabled while running and asks no further once the screen is left', async () => {
    let answer: (value: unknown) => void = () => {};
    api.readAll.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const view = renderReader();
    await loaded();

    fireEvent.click(markAll());
    await waitFor(() => expect(markAll()).toBeDisabled());
    expect(statusText()).toContain(m['feeds.reader.mark_all_running']());
    view.unmount();
    await act(async () => answer(readAllAnswer([change(1)], 'c1')));
    expect(api.readAll).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(0);
  });

  it('dismisses the undo toast when the screen is left', async () => {
    api.readAll.mockResolvedValue(readAllAnswer([change(1)]));
    const view = renderReader();
    await loaded();
    fireEvent.click(markAll());
    await waitFor(() => expect(toasts).toHaveLength(1));

    view.unmount();
    expect(dismissed).toEqual([toasts[0].id]);
  });

  it('offers to carry on from where it stopped, and forgets the place when the filter changes', async () => {
    api.readAll.mockResolvedValue(readAllAnswer([], 'stuck'));
    api.readAll.mockResolvedValueOnce(readAllAnswer([change(1)], 'stuck'));
    renderReader();
    await loaded();

    fireEvent.click(markAll());
    await waitFor(() => expect(toast(m['feeds.reader.mark_all_read_partial']({ count: 1 }))).toBeDefined());
    api.readAll.mockClear();
    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.mark_all_read_continue']() }));
    await waitFor(() => expect(api.readAll).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: { cursor: 'stuck' } }));
    await waitFor(() => expect(screen.getByRole('button', { name: m['feeds.reader.mark_all_read_continue']() })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: m['feeds.reader.filter_all']() }));
    expect(button(m['feeds.reader.mark_all_read_continue']())).not.toBeInTheDocument();
  });

  it('keeps what was read and says so when a call fails', async () => {
    api.readAll.mockResolvedValueOnce(readAllAnswer([change(1)], 'c1')).mockResolvedValueOnce(makeApiResponse(503, {}));
    renderReader();
    await loaded();

    fireEvent.click(markAll());
    await waitFor(() => expect(toast(m['feeds.reader.mark_all_read_failed']({ count: 1 }))?.action).toBeDefined());
    expect(button(m['feeds.reader.mark_all_read_continue']())).not.toBeInTheDocument();
  });
});

describe('the feed itself', () => {
  const coverReady = () => screen.findByRole('heading', { level: 1 });

  it('shows the conditions always, with the visibility and the shared note', async () => {
    serveFeed(
      makeFeed({
        visibility: 'workspace',
        definition: makeFeedResponseDefinition({
          match: [
            { field: 'path', op: 'prefix', values: ['/projects'] },
            { field: 'updatedAt', after: { within: '7d' } },
            { field: 'author', users: [{ id: 'u9', username: '', name: '', deleted: true }], viewer: true },
          ],
          exclude: [{ field: 'commenter', query: 'secret' } as never],
        }),
      }),
    );
    renderReader();

    expect(await coverReady()).toHaveTextContent('Daily reports');
    const cover = within(pane());
    expect(cover.getByText('Reports of the team')).toBeInTheDocument();
    expect(cover.getByText('/projects')).toBeInTheDocument();
    expect(cover.getByText(m['feeds.view.within']({ period: `7 ${m['feeds.builder.time_unit_d']()}` }))).toBeInTheDocument();
    expect(cover.getByText(m['users.deleted_user']())).toBeInTheDocument();
    expect(cover.getByText(m['feeds.builder.viewer']())).toBeInTheDocument();
    expect(cover.getByText(m['feeds.view.locked_condition']())).toBeInTheDocument();
    expect(cover.getByText(m['feeds.builder.exclude_heading']())).toBeInTheDocument();
    expect(cover.getByText(m['feeds.list.badge_shared']())).toBeInTheDocument();
    expect(cover.getByRole('note')).toHaveTextContent(m['feeds.view.conditions_visible']());
    expect(pane()).not.toHaveTextContent('secret');
    expect(document.title).toContain('Daily reports');
  });

  it('shows no visibility note on a private feed', async () => {
    renderReader();
    await coverReady();

    expect(screen.queryByText(m['feeds.view.conditions_visible']())).not.toBeInTheDocument();
    expect(screen.queryByText(m['feeds.view.conditions_visible_restricted']())).not.toBeInTheDocument();
    expect(within(pane()).getByText(m['feeds.list.badge_private']())).toBeInTheDocument();
  });

  it('tells a restricted feed apart from one shared with everyone', async () => {
    serveFeed(makeFeed({ visibility: 'restricted' }));
    renderReader();
    await coverReady();

    expect(within(pane()).getByText(m['feeds.list.badge_restricted']())).toBeInTheDocument();
    expect(within(pane()).getByRole('note')).toHaveTextContent(m['feeds.view.conditions_visible_restricted']());
    expect(screen.queryByText(m['feeds.view.conditions_visible']())).not.toBeInTheDocument();
  });

  it('offers the owner edit and delete, and only an administrator the admin delete', async () => {
    renderReader();
    await coverReady();
    expect(within(pane()).getByRole('link', { name: m['feeds.view.edit']() })).toHaveAttribute('href', '/_feeds/feed-1/edit');
    expect(within(pane()).getByRole('button', { name: m['feeds.view.delete']() })).toBeInTheDocument();
    expect(button(m['feeds.view.admin_delete']())).not.toBeInTheDocument();
  });

  it.each([
    ['an administrator', true, true],
    ['another member', false, false],
  ])('offers %s no editing of a feed they do not own', async (_label, admin, offered) => {
    signIn('u3', admin);
    serveFeed(makeFeed({ visibility: 'workspace' }));
    renderReader();
    await coverReady();

    expect(screen.queryByRole('link', { name: m['feeds.view.edit']() })).not.toBeInTheDocument();
    expect(button(m['feeds.view.delete']())).not.toBeInTheDocument();
    expect(button(m['feeds.view.admin_delete']()) !== null).toBe(offered);
  });

  it('returns to the list once the feed is deleted', async () => {
    api.remove.mockResolvedValue(makeApiResponse(200, { ok: true }));
    renderReader();
    await coverReady();

    fireEvent.click(within(pane()).getByRole('button', { name: m['feeds.view.delete']() }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: m['feeds.view.delete_confirm']() }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/_feeds'));
  });

  it('drops the screen and the title when the feed turns 404 while open', async () => {
    const { client } = renderReader();
    await loaded();
    api.get.mockResolvedValue(makeApiResponse(404, {}));
    await act(() => client.refetchQueries({ queryKey: feedKeys.detail('feed-1', 'u1') }));

    expect(await screen.findByText(m['feeds.view.not_found_body']())).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
    expect(document.title).not.toContain('Daily reports');
  });

  it('reads from the first page again after the definition changes, keeping the page open', async () => {
    pageSize = 1;
    nav.state.url = '/_feeds/feed-1?filter=all';
    const { client } = renderReader();
    await loaded(1);
    fireEvent.click(screen.getByRole('button', { name: m['page_list.load_more']() }));
    await loaded(2);
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(pages[0].unread).toBe(false));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    api.items.mockClear();
    api.counts.mockClear();

    serveFeed(makeFeed({ updatedAt: '2026-06-01T00:00:00.000Z' }));
    await act(() => client.refetchQueries({ queryKey: feedKeys.detail('feed-1', 'u1') }));
    await waitFor(() => expect(api.items).toHaveBeenCalled());
    expect(api.items.mock.calls[0][0].query.cursor).toBeUndefined();
    await waitFor(() => expect(api.counts).toHaveBeenCalled());
    expect(openedPage()).toBe(hex(1));
  });

  it('shows a listing failure with its reason and a retry, and a failed load under the rows', async () => {
    serveFeed(makeFeed({ definition: makeFeedResponseDefinition({ match: [{ field: 'text', query: 'release' }] }) }));
    api.items.mockResolvedValueOnce(makeApiResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', keywordUnavailableCode: 'unreachable' } }));
    pageSize = 1;
    renderReader();

    expect(await screen.findByText(m['feeds.view.keyword_error']())).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
    await loaded(1);

    api.items.mockResolvedValueOnce(makeApiResponse(503, {}));
    fireEvent.click(screen.getByRole('button', { name: m['page_list.load_more']() }));
    expect(await screen.findByText(m['feeds.view.timeout']())).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
  });

  it('says search may trail a keyword feed and reads again on request, reading no schema otherwise', async () => {
    const view = renderReader();
    await loaded();
    expect(api.schema).not.toHaveBeenCalled();
    view.unmount();

    serveFeed(makeFeed({ definition: makeFeedResponseDefinition({ match: [{ field: 'text', query: 'release' }] }) }));
    api.schema.mockResolvedValue(
      makeApiResponse(200, {
        ...makeFeedSchemaResponse(),
        conditions: makeFeedSchemaResponse().conditions.map((c) => (c.field === 'text' ? { field: 'text', available: true, indexLagMs: 10_000 } : c)),
      }),
    );
    renderReader();
    expect(await screen.findByText(m['feeds.view.keyword_lag']({ seconds: 10 }))).toBeInTheDocument();
    await loaded();
    api.items.mockClear();
    await waitFor(() => expect(screen.getByRole('button', { name: m['feeds.view.keyword_refresh']() })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: m['feeds.view.keyword_refresh']() }));
    await waitFor(() => expect(api.items).toHaveBeenCalled());
  });

  it('words the degraded clauses and says when role membership is read again', async () => {
    serveFeed(
      makeFeed({
        definition: makeFeedResponseDefinition({ match: [{ field: 'author', roles: [FEED_ROLES[0], { hidden: true }] }] }),
        degraded: { clauses: ['match.0.roles'] },
      }),
    );
    renderReader();

    expect(await screen.findByText(m['feeds.view.degraded_role']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.degraded']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.role_refresh']())).toBeInTheDocument();
    expect(screen.getByText(FEED_ROLES[0].name)).toBeInTheDocument();
    expect(screen.getByText(m['feeds.roles.hidden']())).toBeInTheDocument();
  });

  it('says role conditions are unsupported for a listing refused for them', async () => {
    api.items.mockResolvedValue(
      makeApiResponse(400, {
        error: {
          code: 'VALIDATION_ERROR',
          details: { fieldErrors: { definition: ['definition.match.0.roles: Role conditions require page access policies.'] }, formErrors: [] },
        },
      }),
    );
    renderReader();

    expect(await screen.findByText(m['feeds.view.degraded_role_legacy']())).toBeInTheDocument();
  });

  it('starts over for another account', async () => {
    const { client, rerender } = renderReader();
    await loaded();
    fireEvent.click(rows()[0]);
    await bodyShown(1);
    await waitFor(() => expect(statusText()).toContain(m['feeds.reader.marked_read']()));
    act(() => void key('Escape'));
    pages[0].unread = false;

    signIn('u2');
    rerender(
      <QueryClientProvider client={client}>
        <FeedReader id="feed-1" />
      </QueryClientProvider>,
    );
    // The row the first account kept is not on the second account's list.
    await loaded(1);
    expect(rows()[0].dataset.pageId).toBe(hex(2));
    expect(statusText()).toBe('');
  });
});

describe('narrow and worst-case data', () => {
  it('wraps long text instead of overflowing, adds no motion, and gives the bottom bar the full width', async () => {
    serveFeed(makeFeed({ name: LONG_FEED_NAME, description: 'd'.repeat(300) }));
    pages = [stored(1, { path: `/docs/${'w'.repeat(200)}`, excerpt: 'e'.repeat(120) })];
    renderReader();
    await loaded(1);

    const root = document.querySelector('[data-feed-reader]') as HTMLElement;
    expect(within(rows()[0]).getByText('w'.repeat(200)).className).toContain('[overflow-wrap:anywhere]');
    expect(within(rows()[0]).getByText('w'.repeat(200)).className).toContain('min-w-0');
    expect(within(pane()).getByRole('heading', { level: 1 }).className).toContain('[overflow-wrap:anywhere]');
    expect(root.innerHTML).not.toContain('break-all');
    // The shared buttons bring their own colour transition, so only what this screen adds is checked.
    for (const file of ['feed-reader', 'feed-reader-list', 'feed-reader-pane', 'feed-change-view', 'feed-cover', 'feed-reader-rail', 'unread-count-badge']) {
      expect(readFileSync(path.join(process.cwd(), `src/components/feeds/${file}.tsx`), 'utf8'), file).not.toMatch(/\b(animate|transition|duration)-/);
    }
    const bar = root.querySelector('[data-thumb-bar]') as HTMLElement;
    expect(bar.className).toContain('min-[46rem]:hidden');
    expect(within(bar).getByRole('button', { name: m['feeds.reader.read_unread']({ count: '1' }) }).className).toContain('w-full');

    fireEvent.click(rows()[0]);
    await waitFor(() => expect(within(bar).getByRole('button', { name: m['feeds.reader.next_unread']() })).toBeInTheDocument());
    // Under 64rem the actions over the body are icons that keep their names.
    const unreadButton = await within(pane()).findByRole('button', { name: m['feeds.reader.mark_unread']() });
    expect(within(unreadButton).getByText(m['feeds.reader.mark_unread']()).className).toContain('hidden min-[64.0625rem]:inline');
  });

  it('leaves the bottom bar out when nothing is unread', async () => {
    pages = [stored(1, { unread: false })];
    nav.state.url = '/_feeds/feed-1?filter=all';
    renderReader();
    await loaded(1);
    await waitFor(() => expect(document.querySelector('[data-thumb-bar]')).toBeNull());
  });
});

describe('what changed since the page was read', () => {
  const BASE = hex(900);
  const updatedPage = (n: number, overrides: Partial<Stored> = {}) => stored(n, { lastRead: BASE, rev: hex(500 + n), ...overrides });
  const barCount = (count = 2) => m['feeds.change.bar.count']({ count });
  const sinceText = (at: string) => m['feeds.change.bar.since']({ time: formatDistanceToNow(at) });
  const bar = () => within(pane()).queryByText(barCount());
  const note = () => within(pane()).queryByText(m['feeds.change.unavailable']());
  const badge = () => within(pane()).queryByText(m['feeds.reader.updated_badge']());
  const open = (n: number) => fireEvent.click(rowOf(n));
  const barShown = () => within(pane()).findByText(barCount());
  /** The read response carries the time of this read, unlike the row's earlier one. */
  const readNow = () =>
    api.read.mockImplementation(async ({ json }) => {
      const row = find(json.page_id) as Stored;
      const previous = row.lastRead;
      row.unread = false;
      row.lastRead = json.revision_id;
      return makeApiResponse(200, {
        pageId: row._id,
        marked: true,
        revisionId: json.revision_id,
        previousRevisionId: previous,
        readAt: new Date().toISOString(),
      });
    });

  it('asks once, from the revision read before, only after the read is recorded', async () => {
    pages = [updatedPage(1), stored(2)];
    let answer: (value: unknown) => void = () => {};
    api.read.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderReader();
    await loaded();
    open(1);
    await bodyShown(1);
    await waitFor(() => expect(api.read).toHaveBeenCalled());
    expect(api.changes).not.toHaveBeenCalled();

    await act(async () =>
      answer(makeApiResponse(200, { pageId: hex(1), marked: true, revisionId: hex(501), previousRevisionId: BASE, readAt: new Date().toISOString() })),
    );
    await barShown();
    expect(api.changes).toHaveBeenCalledTimes(1);
    expect(api.changes).toHaveBeenCalledWith({ param: { page_id: hex(1) }, query: { base_revision_id: BASE } });
    expect(within(pane()).getByText('Brand new line')).toBeInTheDocument();
    expect(badge()).not.toBeInTheDocument();
    expect(within(rowOf(1)).getByText(m['feeds.reader.updated_badge']())).toBeInTheDocument();
  });

  it('asks nothing about an artifact or a page never read', async () => {
    pages = [stored(1), updatedPage(2, { contentType: 'artifact' })];
    renderReader();
    await loaded();
    open(1);
    await bodyShown(1);
    await waitFor(() => expect(statusText()).toContain(m['feeds.reader.marked_read']()));
    open(2);
    await waitFor(() => expect(pane().querySelector('[data-artifact]')).not.toBeNull());
    await waitFor(() => expect(pages[1].unread).toBe(false));
    await act(async () => {});

    expect(api.changes).not.toHaveBeenCalled();
  });

  it('keeps the base of a revision when the page is opened again, and takes a new one for a newer revision', async () => {
    pages = [updatedPage(1), stored(2)];
    renderReader();
    await loaded();
    open(1);
    await barShown();

    open(2);
    await bodyShown(2);
    open(1);
    await barShown();
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(bar()).toBeInTheDocument();
    expect(api.changes).toHaveBeenCalledTimes(1);

    pages[0].rev = hex(601);
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(api.changes).toHaveBeenCalledTimes(2));
    expect(api.changes.mock.calls[1][0].query).toEqual({ base_revision_id: hex(501) });
    await barShown();
  });

  it('forgets the bases for another account', async () => {
    pages = [updatedPage(1), stored(2)];
    const { client, rerender } = renderReader();
    await loaded();
    open(1);
    await barShown();

    signIn('u2');
    rerender(
      <QueryClientProvider client={client}>
        <FeedReader id="feed-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(bar()).not.toBeInTheDocument();
  });

  it('says when the page was read before this visit, not when it was read now', async () => {
    pages = [updatedPage(1), stored(2)];
    readNow();
    renderReader();
    await loaded();
    open(1);
    await barShown();
    await act(async () => {});

    expect(within(pane()).getByText(sinceText(pages[0].updatedAt))).toBeInTheDocument();
  });

  it.each([
    ['before the read is answered', false],
    ['after the read is answered', true],
  ])('takes the time from a list row that arrives %s', async (_label, late) => {
    pages = [updatedPage(1), stored(2)];
    const listed = { items: pages.map(listRow) };
    readNow();
    let serveList: () => void = () => {};
    api.items.mockReturnValueOnce(
      new Promise((resolve) => {
        serveList = () => resolve(makeApiResponse(200, listed));
      }),
    );
    let answerRead: () => Promise<void> = async () => {};
    const recorded = api.read.getMockImplementation() as (args: unknown) => Promise<unknown>;
    api.read.mockImplementationOnce(
      (args) =>
        new Promise((resolve) => {
          answerRead = async () => resolve(await recorded(args));
        }),
    );
    nav.state.url = `/_feeds/feed-1?page=${hex(1)}`;
    renderReader();
    await bodyShown(1);
    await waitFor(() => expect(api.read).toHaveBeenCalled());
    if (late) {
      await act(async () => answerRead());
      await barShown();
      await act(async () => serveList());
    } else {
      await act(async () => serveList());
      await loaded();
      await act(async () => answerRead());
    }

    expect(await within(pane()).findByText(sinceText(pages[0].updatedAt))).toBeInTheDocument();
  });

  it('shows no time from a row that already records this read', async () => {
    pages = [updatedPage(1), stored(2)];
    api.items.mockResolvedValue(makeApiResponse(200, { items: [listRow({ ...pages[0], lastRead: hex(501) })] }));
    api.read.mockResolvedValue(
      makeApiResponse(200, { pageId: hex(1), marked: true, revisionId: hex(501), previousRevisionId: BASE, readAt: new Date().toISOString() }),
    );
    renderReader();
    await loaded(1);
    open(1);
    await barShown();

    expect(within(pane()).queryByText(m['feeds.change.bar.since']({ time: '' }).trim(), { exact: false })).not.toBeInTheDocument();
  });

  it('shows no time when the row had read a different revision than the one compared with', async () => {
    pages = [updatedPage(1, { lastRead: hex(899) }), stored(2)];
    api.read.mockResolvedValue(
      makeApiResponse(200, { pageId: hex(1), marked: true, revisionId: hex(501), previousRevisionId: BASE, readAt: new Date().toISOString() }),
    );
    renderReader();
    await loaded();
    open(1);
    await barShown();

    expect(within(pane()).queryByText(sinceText(pages[0].updatedAt))).not.toBeInTheDocument();
  });

  it('moves to the next change with c and with the button, and scrolls the pane to it', async () => {
    pages = [updatedPage(1), stored(2)];
    renderReader();
    await loaded();
    open(1);
    await barShown();
    const changes = Array.from(pane().querySelectorAll<HTMLElement>('[data-ch]'));
    expect(changes).toHaveLength(2);
    changes.forEach((element, index) => {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 100 * (index + 1) } as DOMRect);
    });
    Object.defineProperties(pane(), {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    pane().scrollTop = 0;

    expect(key('c')).toBe(false);
    expect(changes[0]).toHaveFocus();
    expect(pane().scrollTop).toBe(80);
    act(() => void key('c'));
    expect(changes[1]).toHaveFocus();

    fireEvent.click(within(pane()).getByRole('button', { name: m['feeds.change.bar.full']() }));
    fireEvent.click(within(pane()).getByRole('button', { name: new RegExp(m['feeds.change.bar.next']()) }));
    expect(pane().querySelector('[data-ch]')).toHaveFocus();
  });

  it.each([
    ['too_large', true],
    ['no_change', false],
  ])('shows the whole body for a full answer (%s)', async (reason, noted) => {
    pages = [updatedPage(1), stored(2)];
    api.changes.mockImplementation(async () => changesAnswer(pages[0], { mode: 'full', reason, blocks: [], changed_blocks: 0 }));
    renderReader();
    await loaded();
    open(1);
    await waitFor(() => expect(api.changes).toHaveBeenCalled());
    await act(async () => {});

    expect(await bodyShown(1)).toBeInTheDocument();
    expect(note() !== null).toBe(noted);
    expect(bar()).not.toBeInTheDocument();
    expect(badge()).toBeInTheDocument();
  });

  it('shows the whole body and the line when only a definition changed', async () => {
    pages = [updatedPage(1), stored(2)];
    const blocks = [changed({ node: definition('a', 'https://example.com/new'), previous: definition('a', 'https://example.com/old') })];
    api.changes.mockImplementation(async () => changesAnswer(pages[0], { blocks, changed_blocks: 1 }));
    renderReader();
    await loaded();
    open(1);

    expect(await within(pane()).findByText(m['feeds.change.unavailable']())).toBeInTheDocument();
    expect(await bodyShown(1)).toBeInTheDocument();
    expect(badge()).toBeInTheDocument();
  });

  it('keeps the body and the read when the request fails, and asks again only on a new open', async () => {
    pages = [updatedPage(1), stored(2)];
    api.changes.mockImplementation(async () => makeApiResponse(500, {}));
    renderReader();
    await loaded();
    open(1);

    expect(await within(pane()).findByText(m['feeds.change.unavailable']())).toBeInTheDocument();
    expect(await bodyShown(1)).toBeInTheDocument();
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(0);
    act(() => void window.dispatchEvent(new Event('focus')));
    await act(async () => {});
    expect(api.changes).toHaveBeenCalledTimes(1);

    open(2);
    await bodyShown(2);
    open(1);
    await waitFor(() => expect(api.changes).toHaveBeenCalledTimes(2));
  });

  it('draws nothing of another revision and reads the page again only once', async () => {
    pages = [updatedPage(1), stored(2)];
    api.changes.mockImplementation(async () => changesAnswer(pages[0], { current_revision_id: hex(777) }));
    renderReader();
    await loaded();
    open(1);

    await waitFor(() => expect(api.page).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(api.page).toHaveBeenCalledTimes(2);
    expect(bar()).not.toBeInTheDocument();
    expect(note()).not.toBeInTheDocument();
    expect(await bodyShown(1)).toBeInTheDocument();

    pages[0].rev = hex(601);
    api.changes.mockImplementation(async () => changesAnswer(pages[0]));
    act(() => void window.dispatchEvent(new Event('focus')));
    await barShown();
    expect(api.changes).toHaveBeenCalledTimes(2);
  });
});
