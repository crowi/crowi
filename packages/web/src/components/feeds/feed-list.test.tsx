import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFeedSchemaResponse, makeFeedSummary } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule, nextNavigationMockModule } from '@/lib/test-utils/mocks';

const { list, schema, remove, adminRemove, useAuth, useFeedUnreadCounts, replace, searchParamsGet } = vi.hoisted(() => ({
  useFeedUnreadCounts: vi.fn(),
  list: vi.fn(),
  schema: vi.fn(),
  remove: vi.fn(),
  adminRemove: vi.fn(),
  useAuth: vi.fn(),
  replace: vi.fn(),
  searchParamsGet: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  apiClient: { feeds: { $get: list, schema: { $get: schema }, ':id': { $delete: remove } }, admin: { feeds: { ':id': { $delete: adminRemove } } } },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-feed-read', () => ({ useFeedUnreadCounts }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => nextNavigationMockModule({ push: vi.fn(), replace, searchParamsGet }));

import * as m from '@paraglide/messages.js';
import { slackSummaryText } from '@/lib/feed-notify';
import { FeedList, FeedListPage } from './feed-list';

type Summary = ReturnType<typeof makeFeedSummary>;
const other = { id: 'u2', username: 'bob', name: 'Bob' };

/** Serves `feeds` to the list request; the own-count request (limit 100) gets the caller's own ones. */
function serve(feeds: Summary[], { own = feeds.filter((f) => f.owner.id === 'u1').length, nextCursor }: { own?: number; nextCursor?: string } = {}) {
  list.mockImplementation(async ({ query }: { query: { limit: string } }) =>
    query.limit === '100'
      ? makeApiResponse(200, { feeds: Array.from({ length: own }, (_, i) => makeFeedSummary({ id: `own-${i}` })) })
      : makeApiResponse(200, { feeds, ...(nextCursor ? { nextCursor } : {}) }),
  );
}

function renderWith(element: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

const renderList = (scope: 'all' | 'mine' | 'shared' = 'all') => renderWith(<FeedList scope={scope} onScopeChange={vi.fn()} />);
const signIn = (admin = false, id = 'u1') => useAuth.mockReturnValue({ user: { id, admin } });
const menu = (name: string) => screen.queryByRole('button', { name: m['feeds.list.menu_aria']({ name }) });
const openMenu = (name: string) => fireEvent.keyDown(menu(name) as HTMLElement, { key: 'Enter' });
const itemNames = () => screen.queryAllByRole('menuitem').map((item) => item.textContent);

type Count = { feedId: string; count: number; truncated?: boolean; latest?: ReturnType<typeof latestPage> | null };
const serveCounts = (counts: Count[] | undefined, truncated = false) =>
  useFeedUnreadCounts.mockReturnValue({ data: counts && { counts: counts.map((entry) => ({ truncated: false, ...entry })), truncated } });
const latestPage = (path: string, title: string, updatedBy: typeof other | null = other) => ({ path, title, updatedBy, updatedAt: new Date().toISOString() });
/** The row's link, whose name is the feed's. */
const row = (name: string) => screen.getByRole('link', { name });

beforeEach(() => {
  signIn();
  serveCounts(undefined);
  schema.mockReset().mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
  list.mockReset();
  remove.mockReset();
  adminRemove.mockReset();
  replace.mockReset();
  searchParamsGet.mockReset().mockReturnValue(null);
});

describe('FeedList', () => {
  it('reads 50 feeds of every scope and shows each as a row, without its definition or a total', async () => {
    serve([
      makeFeedSummary({ name: 'Daily', description: 'About the day', visibility: 'workspace' }),
      makeFeedSummary({ id: 'feed-2', name: 'Old', description: null, owner: { id: 'u9', username: '', name: '', deleted: true } }),
    ]);
    renderList();

    expect(await screen.findByRole('link', { name: 'Daily' })).toHaveAttribute('href', '/_feeds/feed-1');
    expect(list).toHaveBeenCalledWith({ query: { scope: 'all', limit: '50' } });
    expect(screen.queryByText('About the day')).not.toBeInTheDocument();
    expect(row('Daily')).toHaveTextContent(m['feeds.list.created_by_self']());
    expect(row('Old')).toHaveTextContent(m['feeds.list.created_by']({ name: m['users.deleted_user']() }));
    expect(screen.getByText(m['feeds.list.badge_shared'](), { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText(m['feeds.list.badge_private']())).toBeInTheDocument();
    expect(row('Daily')).toHaveAccessibleDescription(expect.stringContaining(m['feeds.list.badge_shared']()));
    expect(row('Old')).toHaveAccessibleDescription(expect.stringContaining(m['feeds.list.badge_private']()));
    expect(screen.queryByText('/projects')).not.toBeInTheDocument();
    expect(screen.queryByText(m['feeds.list.loaded']({ count: 2 }))).not.toBeInTheDocument();
  });

  it('badges each of the three visibilities', async () => {
    const visibilities = ['private', 'restricted', 'workspace'] as const;
    serve(visibilities.map((visibility, i) => makeFeedSummary({ id: `feed-${i}`, name: visibility, visibility })));
    renderList();

    await screen.findByRole('link', { name: 'private' });
    expect(row('private')).toHaveAccessibleDescription(expect.stringContaining(m['feeds.list.badge_private']()));
    expect(row('restricted')).toHaveAccessibleDescription(expect.stringContaining(m['feeds.list.badge_restricted']()));
    expect(row('workspace')).toHaveAccessibleDescription(expect.stringContaining(m['feeds.list.badge_shared']()));
  });

  it("keeps the caller's own workspace feed in the shared scope", async () => {
    serve([makeFeedSummary({ visibility: 'workspace' })]);
    renderList('shared');

    await screen.findByRole('link', { name: 'Daily reports' });
    expect(list).toHaveBeenCalledWith({ query: { scope: 'shared', limit: '50' } });
    expect(row('Daily reports')).toHaveTextContent(m['feeds.list.created_by_self']());
  });

  it('writes the chosen scope to the URL, leaving out the default, and reads an unknown one as all', async () => {
    serve([]);
    searchParamsGet.mockReturnValue('nonsense');
    renderWith(<FeedListPage />);
    await waitFor(() => expect(list).toHaveBeenCalledWith({ query: { scope: 'all', limit: '50' } }));

    fireEvent.mouseDown(screen.getByRole('tab', { name: m['feeds.list.scope.mine']() }), { button: 0 });
    expect(replace).toHaveBeenLastCalledWith('/_feeds?scope=mine');
    expect(screen.getByRole('combobox', { name: m['feeds.list.filter_label']() })).toBeInTheDocument();
  });

  it('leaves `all` out of the URL', () => {
    serve([]);
    searchParamsGet.mockReturnValue('mine');
    renderWith(<FeedListPage />);

    fireEvent.mouseDown(screen.getByRole('tab', { name: m['feeds.list.scope.all']() }), { button: 0 });
    expect(replace).toHaveBeenLastCalledWith('/_feeds');
  });

  it('explains feeds and offers to create one when there are none at all', async () => {
    serve([]);
    renderList();

    expect(await screen.findByText(m['feeds.list.empty_all']())).toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['feeds.list.create_first']() })).toHaveAttribute('href', '/_feeds/new');
  });

  it.each([
    ['mine', () => m['feeds.list.empty_mine']()],
    ['shared', () => m['feeds.list.empty_shared']()],
  ] as const)('shows the short empty state for %s', async (scope, message) => {
    serve([]);
    renderList(scope);

    expect(await screen.findByText(message())).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: m['feeds.list.create_first']() })).not.toBeInTheDocument();
  });

  it('disables creating at the 50 feed limit, counting with one request', async () => {
    serve([makeFeedSummary()], { own: 50 });
    renderList();

    const create = await screen.findByRole('button', { name: m['feeds.list.create']() });
    expect(create).toBeDisabled();
    expect(create).toHaveAccessibleDescription(m['feeds.list.cap']({ max: 50 }));
    expect(list.mock.calls.filter(([args]) => args.query.limit === '100')).toEqual([[{ query: { scope: 'mine', limit: '100' } }]]);
    expect(schema).not.toHaveBeenCalled();
  });

  it('says feeds are unavailable rather than empty when the server has no feed routes', async () => {
    list.mockResolvedValue(makeApiResponse(404, {}));
    renderList();

    expect(await screen.findByText(m['feeds.list.unavailable']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.list.empty_all']())).not.toBeInTheDocument();
  });

  it('offers a retry for other failures', async () => {
    list.mockResolvedValue(makeApiResponse(503, {}));
    renderList();

    expect(await screen.findByText(m['feeds.list.error']())).toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['common.retry']() })).toBeInTheDocument();
  });

  it('offers edit and delete to the owner, and admin delete only to an administrator over others shared feeds', async () => {
    const feeds = [
      makeFeedSummary({ name: 'Mine', visibility: 'workspace' }),
      makeFeedSummary({ id: 'feed-2', name: 'Theirs', visibility: 'workspace', owner: other }),
      makeFeedSummary({ id: 'feed-3', name: 'Private', owner: other }),
    ];
    serve(feeds);
    signIn(true);
    renderList();
    await screen.findByRole('link', { name: 'Mine' });

    openMenu('Private');
    expect(itemNames()).toEqual([m['feeds.notify.title']()]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    openMenu('Theirs');
    expect(itemNames()).toEqual([m['feeds.notify.title'](), m['feeds.list.action_admin_delete']()]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    openMenu('Mine');
    expect(itemNames()).toEqual([m['feeds.notify.title'](), m['feeds.list.action_edit'](), m['feeds.list.action_delete']()]);
  });

  it('gives a non-administrator only the notification settings on others feeds', async () => {
    serve([makeFeedSummary({ name: 'Theirs', visibility: 'workspace', owner: other })]);
    renderList();
    await screen.findByRole('link', { name: 'Theirs' });

    openMenu('Theirs');
    expect(itemNames()).toEqual([m['feeds.notify.title']()]);
    expect(screen.getByRole('menuitem', { name: m['feeds.notify.title']() })).toHaveAttribute('href', '/_feeds/feed-1/notify');
  });

  it('says where each feed is delivered, or that it is not', async () => {
    const slack = { channelName: 'dev', timing: 'on_update', timeOfDay: '09:00' } as const;
    serve([makeFeedSummary({ name: 'On', slack }), makeFeedSummary({ id: 'feed-2', name: 'Off', slack: null })]);
    renderList();
    await screen.findByRole('link', { name: 'On' });

    expect(row('On')).toHaveTextContent(slackSummaryText(slack));
    expect(row('Off')).toHaveTextContent(m['feeds.notify.list_none']());
  });

  it('marks a private destination with a lock, naming it only when the name is given', async () => {
    const slack = { channelName: null, channelPrivate: true, timing: 'on_update', timeOfDay: '09:00' } as const;
    const open = { channelName: 'dev', timing: 'on_update', timeOfDay: '09:00' } as const;
    serve([makeFeedSummary({ name: 'Hidden', slack }), makeFeedSummary({ id: 'feed-2', name: 'Public', slack: open })]);
    renderList();
    await screen.findByRole('link', { name: 'Hidden' });

    expect(row('Hidden')).toHaveTextContent(m['feeds.notify.summary_private_channel']());
    expect(row('Hidden').querySelector('.lucide-lock')).not.toBeNull();
    expect(row('Public')).toHaveTextContent('#dev');
    expect(row('Public').querySelector('.lucide-lock')).toBeNull();
  });

  it('opens the delete dialog from the row menu and reloads after deleting', async () => {
    serve([makeFeedSummary({ name: 'Mine' })]);
    remove.mockResolvedValue(makeApiResponse(200, { ok: true }));
    renderList();
    await screen.findByRole('link', { name: 'Mine' });
    openMenu('Mine');
    fireEvent.click(screen.getByRole('menuitem', { name: m['feeds.list.action_delete']() }));

    serve([]);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: m['feeds.view.delete_confirm']() }));
    expect(await screen.findByText(m['feeds.list.empty_all']())).toBeInTheDocument();
    expect(remove).toHaveBeenCalledWith({ param: { id: 'feed-1' } });
    // The row that opened the dialog is gone, so focus goes to the heading rather than the body.
    await waitFor(() => expect(screen.getByRole('heading', { name: m['feeds.title']() })).toHaveFocus());
  });

  it('animates no row on arrival, and stops the load-more spinner for reduced motion', async () => {
    serve([makeFeedSummary()], { nextCursor: 'c1' });
    renderList();
    await screen.findByRole('link', { name: 'Daily reports' });
    list.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: m['page_list.load_more']() }));

    const loading = await screen.findByRole('button', { name: m['page_list.loading_more']() });
    expect(loading.querySelector('.animate-spin')).toHaveClass('motion-reduce:animate-none');
    expect(document.querySelector('.animate-in')).toBeNull();
  });

  it('pulses the skeleton, and stops it for reduced motion', () => {
    list.mockReturnValue(new Promise(() => {}));
    renderList();

    const pulsing = document.querySelectorAll('.animate-pulse');
    expect(pulsing.length).toBeGreaterThan(0);
    for (const element of pulsing) expect(element).toHaveClass('motion-reduce:animate-none');
  });

  it('shows the unread count of each row, and links a feed with nothing unread to all its pages', async () => {
    const names = ['some', 'bound', 'zero', 'partial', 'left-out'];
    serve(names.map((id) => makeFeedSummary({ id, name: id })));
    serveCounts(
      [
        { feedId: 'some', count: 3 },
        { feedId: 'bound', count: 100, truncated: true },
        { feedId: 'zero', count: 0 },
        { feedId: 'partial', count: 0, truncated: true },
      ],
      true,
    );
    renderList();
    await screen.findByRole('link', { name: 'some' });

    expect(row('some')).toHaveTextContent(`3${m['feeds.unread.label']()}`);
    expect(row('bound')).toHaveTextContent(`99+${m['feeds.unread.label']()}`);
    expect(row('zero')).toHaveTextContent(m['feeds.unread.none']());
    expect(row('partial')).toHaveTextContent(m['feeds.unread.partial']());
    expect(row('left-out')).toHaveTextContent(m['feeds.unread.partial']());
    expect(row('zero')).toHaveAttribute('href', '/_feeds/zero?filter=all');
    for (const id of ['some', 'bound', 'partial', 'left-out']) expect(row(id)).toHaveAttribute('href', `/_feeds/${id}`);
  });

  it('draws the rows without counts or a newest page while they are unknown', async () => {
    serve([makeFeedSummary({ name: 'Daily' })]);
    renderList();

    const link = await screen.findByRole('link', { name: 'Daily' });
    expect(link).toHaveAttribute('href', '/_feeds/feed-1');
    for (const text of [m['feeds.unread.none'](), m['feeds.unread.partial'](), m['feeds.list.latest_none']()]) expect(link).not.toHaveTextContent(text);
  });

  it('shows the newest page of a feed, that there is none, or nothing when it is unknown', async () => {
    const names = ['named', 'nobody', 'empty', 'unknown', 'missing'];
    serve(names.map((id) => makeFeedSummary({ id, name: id })));
    serveCounts([
      { feedId: 'named', count: 1, latest: latestPage('/docs/guide', 'guide') },
      { feedId: 'nobody', count: 1, latest: latestPage('/docs/notes', 'notes', null) },
      { feedId: 'empty', count: 0, latest: null },
      { feedId: 'unknown', count: 0 },
    ]);
    renderList();
    await screen.findByRole('link', { name: 'named' });
    const time = m['notifications.relative_seconds']();

    const named = screen.getByTitle('guide');
    expect(named).toHaveTextContent(m['feeds.list.latest']({ title: 'guide', user: 'Bob', time }));
    expect(named).toHaveClass('truncate');
    expect(row('named')).toContainElement(named);
    expect(screen.getByTitle('notes')).toHaveTextContent(m['feeds.list.latest_no_user']({ title: 'notes', time }));
    expect(row('empty')).toHaveTextContent(m['feeds.list.latest_none']());
    for (const id of ['unknown', 'missing']) {
      expect(row(id)).not.toHaveTextContent(m['feeds.list.latest_none']());
      expect(row(id).querySelector('.truncate')).toBeNull();
    }
  });

  it('follows a newest page titled with numbers only with where it is', async () => {
    serve([makeFeedSummary({ id: 'dated', name: 'dated' }), makeFeedSummary({ id: 'worded', name: 'worded' })]);
    serveCounts([
      { feedId: 'dated', count: 1, latest: latestPage('/user/bob/memo/2026/12/24', '2026/12/24', null) },
      { feedId: 'worded', count: 1, latest: latestPage('/docs/guide', 'guide', null) },
    ]);
    renderList();
    await screen.findByRole('link', { name: 'dated' });
    const time = m['notifications.relative_seconds']();

    expect(row('dated')).toHaveTextContent(m['feeds.list.latest_no_user']({ title: '2026/12/24 /user/bob/memo/', time }));
    expect(row('worded')).not.toHaveTextContent('/docs/');
  });
});
