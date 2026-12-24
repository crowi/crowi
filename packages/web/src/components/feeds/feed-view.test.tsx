import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FEED_ROLES, makeFeed, makeFeedPage, makeFeedResponseDefinition, makeFeedSchemaResponse } from '@/lib/test-utils/feed-factories';
import { makeApiResponse, nextLinkMockModule } from '@/lib/test-utils/mocks';

const { get, schema, items, remove, adminRemove, useAuth, push } = vi.hoisted(() => ({
  get: vi.fn(),
  schema: vi.fn(),
  items: vi.fn(),
  remove: vi.fn(),
  adminRemove: vi.fn(),
  useAuth: vi.fn(),
  push: vi.fn(),
}));
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    feeds: { schema: { $get: schema }, ':id': { $get: get, $delete: remove, items: { $get: items } } },
    admin: { feeds: { ':id': { $delete: adminRemove } } },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => ({ data: undefined }) }));
vi.mock('next/link', () => nextLinkMockModule());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

import { m } from '@paraglide/messages.js';
import { feedKeys } from '@/lib/use-feeds';
import { FeedView } from './feed-view';

type Feed = ReturnType<typeof makeFeed>;
const other = { id: 'u2', username: 'bob', name: 'Bob' };

const serveFeed = (feed: Feed = makeFeed()) => get.mockResolvedValue(makeApiResponse(200, { feed }));
const servePage = (page = makeFeedPage(1)) => items.mockResolvedValue(makeApiResponse(200, page));
const signIn = (id = 'u1', admin = false) => useAuth.mockReturnValue({ user: { id, admin } });

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <FeedView id="feed-1" />
    </QueryClientProvider>,
  );
  return client;
}

const ready = () => screen.findByRole('heading', { level: 1 });
const editLink = () => screen.queryByRole('link', { name: m['feeds.view.edit']() });
const button = (name: string) => screen.queryByRole('button', { name });
const toggle = () => screen.getByRole('button', { name: m['feeds.view.conditions_toggle']() });
const notFound = () => screen.findByText(m['feeds.view.not_found_body']());

beforeEach(() => {
  signIn();
  get.mockReset();
  schema.mockReset().mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
  items.mockReset();
  remove.mockReset();
  adminRemove.mockReset();
  push.mockReset();
  serveFeed();
  servePage();
});

describe('FeedView', () => {
  it('shows the header with a way back', async () => {
    serveFeed(makeFeed({ visibility: 'workspace' }));
    renderView();

    expect(await ready()).toHaveTextContent('Daily reports');
    expect(screen.getByRole('link', { name: m['feeds.view.back']() })).toHaveAttribute('href', '/_feeds');
    expect(screen.getByText('Reports of the team')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText(m['feeds.list.badge_shared']())).toBeInTheDocument();
    expect(document.querySelector('time[dateTime="2026-05-01T00:00:00.000Z"]')).not.toBeNull();
  });

  it('offers the owner edit and delete, not admin delete', async () => {
    signIn('u1', true);
    serveFeed(makeFeed({ visibility: 'workspace' }));
    renderView();
    await ready();

    expect(editLink()).toHaveAttribute('href', '/_feeds/feed-1/edit');
    expect(button(m['feeds.view.delete']())).toBeInTheDocument();
    expect(button(m['feeds.view.admin_delete']())).not.toBeInTheDocument();
  });

  it.each([
    ['an administrator', true, true],
    ['another member', false, false],
  ])('offers %s no editing, and admin delete only to an administrator', async (_label, admin, offered) => {
    signIn('u3', admin);
    serveFeed(makeFeed({ visibility: 'workspace', owner: other }));
    renderView();
    await ready();

    expect(editLink()).not.toBeInTheDocument();
    expect(button(m['feeds.view.delete']())).not.toBeInTheDocument();
    expect(button(m['feeds.view.admin_delete']()) !== null).toBe(offered);
  });

  it('shows a deleted owner as deleted, with no edit button', async () => {
    serveFeed(makeFeed({ owner: { id: 'u1', username: '', name: '', deleted: true } }));
    renderView();
    await ready();

    expect(screen.getByText(m['users.deleted_user']())).toBeInTheDocument();
    expect(editLink()).not.toBeInTheDocument();
  });

  it('reads 20 items at a time and follows the cursor, keeping the button after a short page', async () => {
    items
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'c1' })))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'c2' })));
    renderView();

    fireEvent.click(await screen.findByRole('button', { name: m['page_list.load_more']() }));
    await waitFor(() => expect(items).toHaveBeenCalledTimes(2));
    expect(items.mock.calls.map(([args]) => args.query)).toEqual([{ limit: '20' }, { limit: '20', cursor: 'c1' }]);
    await waitFor(() => expect(screen.getByRole('button', { name: m['page_list.load_more']() })).toBeEnabled());
  });

  it('reads from the first page again after the definition changes', async () => {
    servePage(makeFeedPage(1, { nextCursor: 'c1' }));
    const client = renderView();
    await screen.findByRole('button', { name: m['page_list.load_more']() });

    serveFeed(makeFeed({ updatedAt: '2026-06-01T00:00:00.000Z' }));
    await act(() => client.refetchQueries({ queryKey: feedKeys.detail('feed-1', 'u1') }));
    await waitFor(() => expect(items).toHaveBeenCalledTimes(2));
    expect(items.mock.calls[1][0].query).toEqual({ limit: '20' });
  });

  it('starts over instead of appending a page read after the conditions changed', async () => {
    items
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'c1' })))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(2)))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(0)));
    renderView();
    const more = await screen.findByRole('button', { name: m['page_list.load_more']() });

    serveFeed(makeFeed({ updatedAt: '2026-06-01T00:00:00.000Z' }));
    fireEvent.click(more);

    expect(await screen.findByText(m['feeds.view.empty']())).toBeInTheDocument();
    expect(screen.queryByTitle('/docs/2')).not.toBeInTheDocument();
    expect(items.mock.calls[2][0].query).toEqual({ limit: '20' });
  });

  it('says nothing about why the list is empty', async () => {
    servePage(makeFeedPage(0));
    renderView();

    expect(await screen.findByText(m['feeds.view.empty']())).toBeInTheDocument();
    expect(button(m['page_list.load_more']())).not.toBeInTheDocument();
  });

  it('keeps loading available after an empty page with a cursor', async () => {
    servePage(makeFeedPage(0, { nextCursor: 'c1' }));
    renderView();

    expect(await screen.findByText(m['feeds.view.empty_page_more']())).toBeInTheDocument();
    expect(button(m['page_list.load_more']())).toBeInTheDocument();
  });

  it('offers a retry when listing times out', async () => {
    items.mockResolvedValue(makeApiResponse(503, {}));
    renderView();

    expect(await screen.findByText(m['feeds.view.timeout']())).toBeInTheDocument();
    servePage();
    fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
    expect(await screen.findByTitle('/docs/1')).toBeInTheDocument();
  });

  it.each([
    ['the feed', () => get],
    ['its items', () => items],
  ])('shows one not-found message when %s answers 404', async (_label, route) => {
    route().mockResolvedValue(makeApiResponse(404, {}));
    renderView();

    expect(await notFound()).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.not_found_title']())).toBeInTheDocument();
  });

  it.each([
    ['the feed', () => get, feedKeys.detail('feed-1', 'u1')],
    ['its items', () => items, ['feeds', 'items']],
  ])('drops what is on screen when %s turns 404 while open', async (_label, route, queryKey) => {
    const client = renderView();
    await screen.findByTitle('/docs/1');
    expect(document.title).toContain('Daily reports');

    route().mockResolvedValue(makeApiResponse(404, {}));
    await act(() => client.refetchQueries({ queryKey }));
    expect(await notFound()).toBeInTheDocument();
    expect(screen.queryByTitle('/docs/1')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(document.title).not.toContain('Daily reports');
  });

  it('words degraded clauses itself', async () => {
    serveFeed(
      makeFeed({
        definition: makeFeedResponseDefinition({ match: [{ field: 'text', query: 'x' } as never] }),
        degraded: { clauses: ['match.0'] },
      }),
    );
    servePage(makeFeedPage(1, { degraded: { clauses: ['match.1.roles'] } }));
    renderView();

    expect(await screen.findByText(m['feeds.view.degraded_role']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.degraded']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.degraded_keyword']())).toBeInTheDocument();
  });

  it('keeps the conditions closed until asked, then lists them as labels and values', async () => {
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
    renderView();
    await ready();

    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    const panel = document.getElementById(toggle().getAttribute('aria-controls') as string) as HTMLElement;
    expect(panel).not.toBeVisible();

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toBeVisible();
    expect(within(panel).getByRole('note')).toHaveTextContent(m['feeds.view.conditions_visible']());
    expect(panel.querySelectorAll('dl')).toHaveLength(2);
    expect(within(panel).getByText('/projects')).toBeInTheDocument();
    expect(within(panel).getByText(`7 ${m['feeds.builder.time_unit_d']()}`)).toBeInTheDocument();
    expect(within(panel).getByText(m['users.deleted_user']())).toBeInTheDocument();
    expect(within(panel).getByText(m['feeds.builder.viewer']())).toBeInTheDocument();
    expect(within(panel).getByText(m['feeds.view.locked_condition']())).toBeInTheDocument();
    expect(panel).not.toHaveTextContent('secret');
  });

  it('shows no visibility note on a private feed', async () => {
    renderView();
    await ready();
    fireEvent.click(toggle());

    expect(screen.queryByText(m['feeds.view.conditions_visible']())).not.toBeInTheDocument();
  });

  it.each([
    [200, 'deleted'],
    [404, 'already gone'],
  ])('returns to the list once the feed is deleted (%s, %s)', async (status) => {
    remove.mockResolvedValue(makeApiResponse(status, { ok: true }));
    renderView();
    await ready();

    fireEvent.click(screen.getByRole('button', { name: m['feeds.view.delete']() }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: m['feeds.view.delete_confirm']() }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/_feeds'));
  });
});

describe('FeedView role conditions', () => {
  const roleFeed = (degraded?: { clauses: string[]; roleConditionsUnavailable?: true }) =>
    makeFeed({
      definition: makeFeedResponseDefinition({ match: [{ field: 'author', roles: [FEED_ROLES[0], { hidden: true }] }] }),
      ...(degraded ? { degraded } : {}),
    });

  it('shows the readable names and a label for the others, even with no pages', async () => {
    serveFeed(roleFeed({ clauses: ['match.0.roles'] }));
    servePage(makeFeedPage(0, { degraded: { clauses: ['match.0.roles'] } }));
    renderView();
    await ready();

    expect(await screen.findByText(m['feeds.view.degraded_role']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.degraded']())).toBeInTheDocument();
    expect(screen.getByText(m['feeds.view.role_refresh']())).toBeInTheDocument();
    fireEvent.click(toggle());
    expect(screen.getByText(FEED_ROLES[0].name)).toBeInTheDocument();
    expect(screen.getByText(m['feeds.roles.hidden']())).toBeInTheDocument();
  });

  it.each([
    ['only the first page', [['match.0.roles'], undefined]],
    ['only a later page', [undefined, ['match.0.roles']]],
  ])('keeps the warning when %s has one, and drops it once read again', async (_label, [first, second]) => {
    const degradedOf = (clauses: string[] | undefined) => (clauses ? { degraded: { clauses } } : {});
    serveFeed(roleFeed());
    items
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, { nextCursor: 'c1', ...degradedOf(first) })))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1, degradedOf(second))));
    const client = renderView();
    await screen.findByTitle('/docs/1');

    await act(async () => fireEvent.click(screen.getByRole('button', { name: m['page_list.load_more']() })));
    expect(await screen.findByText(m['feeds.view.degraded_role']())).toBeInTheDocument();

    servePage(makeFeedPage(1));
    await act(() => client.refetchQueries({ queryKey: ['feeds', 'items'] }));
    await waitFor(() => expect(screen.queryByText(m['feeds.view.degraded_role']())).not.toBeInTheDocument());
  });

  it('says role conditions are unsupported for the flag on the feed and for the refused items', async () => {
    serveFeed(roleFeed({ clauses: ['match.0.roles'], roleConditionsUnavailable: true }));
    items.mockResolvedValue(
      makeApiResponse(400, {
        error: {
          code: 'VALIDATION_ERROR',
          details: { fieldErrors: { definition: ['definition.match.0.roles: Role conditions require page access policies.'] }, formErrors: [] },
        },
      }),
    );
    renderView();
    await ready();

    await waitFor(() => expect(screen.getAllByText(m['feeds.view.degraded_role_legacy']())).toHaveLength(2));
    expect(screen.queryByText(m['feeds.list.error']())).not.toBeInTheDocument();
  });
});

describe('FeedView keyword feeds', () => {
  const keywordFeed = () => makeFeed({ definition: makeFeedResponseDefinition({ match: [{ field: 'text', query: 'release' }] }) });
  const lagging = () =>
    makeApiResponse(200, {
      ...makeFeedSchemaResponse(),
      conditions: makeFeedSchemaResponse().conditions.map((c) => (c.field === 'text' ? { field: 'text', available: true, indexLagMs: 10_000 } : c)),
    });

  it('shows the keyword, says search may trail, and reads again on request', async () => {
    serveFeed(keywordFeed());
    schema.mockResolvedValue(lagging());
    renderView();

    expect(await screen.findByText(m['feeds.view.keyword_lag']({ seconds: 10 }))).toBeInTheDocument();
    fireEvent.click(toggle());
    expect(screen.getByText('release')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: m['feeds.view.keyword_refresh']() })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: m['feeds.view.keyword_refresh']() }));
    await waitFor(() => expect(items).toHaveBeenCalledTimes(2));
  });

  it('reads no schema for a feed without a keyword', async () => {
    renderView();
    await ready();

    expect(schema).not.toHaveBeenCalled();
  });

  it('shows a search failure with a retry, apart from an empty result', async () => {
    serveFeed(keywordFeed());
    items
      .mockResolvedValueOnce(makeApiResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', keywordUnavailableCode: 'unreachable' } }))
      .mockResolvedValue(makeApiResponse(200, makeFeedPage(0, { nextCursor: 'c1' })));
    renderView();

    expect(await screen.findByText(m['feeds.view.keyword_error']())).toBeInTheDocument();
    expect(screen.queryByText(m['feeds.view.empty']())).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: m['common.retry']() }));
    expect(await screen.findByText(m['feeds.view.empty_page_more']())).toBeInTheDocument();
  });
});
