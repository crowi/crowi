import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren, StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ counts: vi.fn(), read: vi.fn(), unread: vi.fn() }));
const auth = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null }));
vi.mock('./use-auth', () => ({ useAuth: () => auth }));
vi.mock('./api-client', () => ({
  apiClient: { feeds: { 'unread-counts': { $get: api.counts } }, pages: { read: { $post: api.read }, unread: { $post: api.unread } } },
}));

import { markLinkShareLanding } from './link-share-landing';
import { pageKeys } from './page-query-keys';
import { makeFeedPage } from './test-utils/feed-factories';
import { makeApiResponse } from './test-utils/mocks';
import { canMarkPageRead, feedReadKeys, useFeedUnreadCounts, useMarkPageReadOnView } from './use-feed-read';
import { FEED_READ_ALL_MAX_CALLS, runFeedReadAll, useMarkPageUnread } from './use-feed-read-actions';
import { feedKeys } from './use-feeds';

const answer = (marked: boolean, revisionId = 'r2') =>
  makeApiResponse(200, { pageId: 'page-1', marked, revisionId, previousRevisionId: 'r1', readAt: marked ? '2026-05-02T00:00:00.000Z' : null });

function setup<P, T>(hook: (props: P) => T, initialProps?: P) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(StrictMode, null, createElement(QueryClientProvider, { client }, children));
  return { client, ...renderHook(hook, { wrapper, initialProps: initialProps as P }) };
}

type ViewProps = { pageId: string; revisionId: string; enabled: boolean };
const view = (props: Partial<ViewProps> = {}): ViewProps => ({ pageId: 'page-1', revisionId: 'r2', enabled: true, ...props });
const onView =
  (spies: { onMarked?: () => void; onNotMarked?: () => void } = {}) =>
  (props: ViewProps) =>
    useMarkPageReadOnView({ ...props, ...spies });

const item = { ...makeFeedPage(1).items[0], read: { unread: true, lastReadRevisionId: null, readAt: null } };
const seedItems = (client: QueryClient) => {
  const keys = [feedKeys.items('feed-1', 't', 'u1', false), feedKeys.items('feed-2', 't', 'u1', true)];
  const other = feedKeys.items('feed-1', 't', 'u2', false);
  for (const key of [...keys, other]) client.setQueryData(key, { pages: [{ items: [item] }], pageParams: [undefined] });
  return { keys, other };
};
const readState = (client: QueryClient, key: readonly unknown[]) => client.getQueryData<{ pages: { items: (typeof item)[] }[] }>(key)?.pages[0].items[0].read;

beforeEach(() => {
  api.counts.mockReset();
  api.read.mockReset().mockResolvedValue(answer(true));
  api.unread.mockReset();
  auth.user = { id: 'u1' };
});

describe('useMarkPageReadOnView', () => {
  it('sends once for a page and revision, and again for a new revision', async () => {
    const { rerender } = setup(onView(), view());
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(1));
    rerender(view());
    rerender(view({ enabled: false }));
    rerender(view());
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledWith({ json: { page_id: 'page-1', revision_id: 'r2' } });

    rerender(view({ revisionId: 'r3' }));
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
  });

  it('marks the item in every feed of the reader and invalidates them and the counts', async () => {
    const spies = { onMarked: vi.fn(), onNotMarked: vi.fn() };
    const { client, rerender } = setup(onView(spies), view({ enabled: false }));
    const { keys, other } = seedItems(client);
    client.setQueryData(feedReadKeys.unreadCounts('u1'), { counts: [], truncated: false });

    rerender(view());
    await waitFor(() => expect(spies.onMarked).toHaveBeenCalled());
    for (const key of keys) {
      expect(readState(client, key)).toEqual({ unread: false, lastReadRevisionId: 'r2', readAt: '2026-05-02T00:00:00.000Z' });
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(client.getQueryState(feedReadKeys.unreadCounts('u1'))?.isInvalidated).toBe(true);
    expect(readState(client, other)?.unread).toBe(true);
    expect(spies.onNotMarked).not.toHaveBeenCalled();
  });

  it('leaves the items as they are and re-reads them and the page when the revision moved on', async () => {
    api.read.mockResolvedValue(answer(false, 'r9'));
    const spies = { onMarked: vi.fn(), onNotMarked: vi.fn() };
    const { client, rerender } = setup(onView(spies), view({ enabled: false }));
    const { keys } = seedItems(client);
    const detail = pageKeys.detail({ page_id: 'page-1' });
    client.setQueryData(detail, { page: { _id: 'page-1' } });

    rerender(view());
    await waitFor(() => expect(spies.onNotMarked).toHaveBeenCalled());
    expect(readState(client, keys[0])?.unread).toBe(true);
    expect(client.getQueryState(keys[0])?.isInvalidated).toBe(true);
    expect(client.getQueryState(detail)?.isInvalidated).toBe(true);
    expect(spies.onMarked).not.toHaveBeenCalled();
  });

  it('is silent about a failure and changes nothing', async () => {
    api.read.mockResolvedValue(makeApiResponse(500, {}));
    const spies = { onNotMarked: vi.fn() };
    const { client, rerender } = setup(onView(spies), view({ enabled: false }));
    const { keys } = seedItems(client);

    rerender(view());
    await waitFor(() => expect(spies.onNotMarked).toHaveBeenCalledWith(null));
    expect(readState(client, keys[0])?.unread).toBe(true);
    expect(client.getQueryState(keys[0])?.isInvalidated).toBe(false);
  });

  it('sends nothing for a view that arrived through a share link, and records a later one', async () => {
    markLinkShareLanding('page-1');
    const landing = setup(onView(), view());
    await act(async () => {});
    expect(api.read).not.toHaveBeenCalled();
    landing.unmount();

    setup(onView(), view());
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(1));
  });

  it('takes the mark even when the landing never becomes readable', async () => {
    markLinkShareLanding('page-1');
    const landing = setup(onView(), view({ enabled: false }));
    landing.unmount();

    setup(onView(), view());
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(1));
  });
});

describe('canMarkPageRead', () => {
  it('accepts a live published page', () => {
    expect(canMarkPageRead({ status: 'published', redirectTo: null })).toBe(true);
  });

  it.each(['deleted', 'draft', 'wip', 'deprecated'] as const)('refuses a %s page', (status) => {
    expect(canMarkPageRead({ status, redirectTo: null })).toBe(false);
  });

  it('refuses a redirect stub, a past revision and a stale snapshot', () => {
    expect(canMarkPageRead({ status: 'published', redirectTo: '/elsewhere' })).toBe(false);
    expect(canMarkPageRead({ status: 'published' }, { isViewingPastRevision: true })).toBe(false);
    expect(canMarkPageRead({ status: 'published' }, { isDisplayingOld: true })).toBe(false);
  });
});

describe('useFeedUnreadCounts', () => {
  const response = { counts: [], truncated: false };

  it('waits for the reader, then reads without a global error or polling', async () => {
    auth.user = null;
    api.counts.mockResolvedValue(makeApiResponse(200, response));
    const { result, rerender, client } = setup(() => useFeedUnreadCounts());
    expect(api.counts).not.toHaveBeenCalled();

    auth.user = { id: 'u1' };
    rerender();
    await waitFor(() => expect(result.current.data).toEqual(response));
    const options = client.getQueryCache().find({ queryKey: feedReadKeys.unreadCounts('u1') })?.observers[0].options;
    expect(options).toMatchObject({ staleTime: 60_000, refetchOnMount: true, refetchOnWindowFocus: true, refetchOnReconnect: true });
    expect(options?.refetchInterval).toBeUndefined();
    expect((options?.meta as { handlesInline: () => boolean }).handlesInline()).toBe(true);
  });

  it('reads again on every mount, focus and reconnect when live', async () => {
    api.counts.mockResolvedValue(makeApiResponse(200, response));
    const { client } = setup(() => useFeedUnreadCounts({ live: true }));
    await waitFor(() => expect(api.counts).toHaveBeenCalled());

    const options = client.getQueryCache().find({ queryKey: feedReadKeys.unreadCounts('u1') })?.observers[0].options;
    expect(options).toMatchObject({ refetchOnMount: 'always', refetchOnWindowFocus: 'always', refetchOnReconnect: 'always' });
  });

  it('is invalidated by marking unread, together with every feed', async () => {
    api.unread.mockResolvedValue(makeApiResponse(200, { pageId: 'page-1', previousRevisionId: 'r1' }));
    const { result, client } = setup(() => useMarkPageUnread());
    const { keys } = seedItems(client);
    client.setQueryData(feedReadKeys.unreadCounts('u1'), response);

    await act(() => result.current.mutateAsync('page-1'));
    expect(client.getQueryState(feedReadKeys.unreadCounts('u1'))?.isInvalidated).toBe(true);
    for (const key of keys) {
      expect(readState(client, key)).toEqual({ unread: true, lastReadRevisionId: null, readAt: null });
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
  });
});

describe('runFeedReadAll', () => {
  const change = (pageId: string) => ({ pageId, previousRevisionId: null, previousReadAt: null });
  const part = (nextCursor?: string, truncated = false) => ({ changes: [change(nextCursor ?? 'end')], count: 1, truncated, nextCursor });
  const run = (post: (cursor: string | undefined) => Promise<unknown>, shouldContinue = () => true) => runFeedReadAll({ post: post as never, shouldContinue });

  it('starts without a cursor and follows nextCursor to the end', async () => {
    const post = vi.fn().mockResolvedValueOnce(part('c1')).mockResolvedValueOnce(part());

    await expect(run(post)).resolves.toEqual({ changes: [change('c1'), change('end')], remaining: false, resumeCursor: undefined, failed: false });
    expect(post.mock.calls).toEqual([[undefined], ['c1']]);
  });

  it(`stops after ${FEED_READ_ALL_MAX_CALLS} calls and says where to carry on`, async () => {
    let call = 0;
    const post = vi.fn(async () => part(`c${++call}`));

    await expect(run(post)).resolves.toMatchObject({ remaining: true, resumeCursor: 'c10', failed: false });
    expect(post).toHaveBeenCalledTimes(FEED_READ_ALL_MAX_CALLS);
  });

  it('stops when the cursor does not move', async () => {
    const post = vi.fn(async () => part('same'));

    await expect(run(post)).resolves.toMatchObject({ remaining: true, resumeCursor: 'same' });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('stops at a truncated answer without a cursor', async () => {
    const post = vi.fn().mockResolvedValue(part(undefined, true));

    await expect(run(post)).resolves.toMatchObject({ remaining: true, resumeCursor: undefined, failed: false });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('asks no further once told to stop', async () => {
    const post = vi.fn(async () => part('c1'));

    await expect(run(post, () => false)).resolves.toMatchObject({ remaining: true });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('returns what was changed before a failure', async () => {
    const post = vi.fn().mockResolvedValueOnce(part('c1')).mockRejectedValueOnce(new Error('boom'));

    await expect(run(post)).resolves.toEqual({ changes: [change('c1')], remaining: true, failed: true });
  });
});
