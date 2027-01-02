import type { FeedDefinition } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  schema: vi.fn(),
  preview: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  items: vi.fn(),
  adminRemove: vi.fn(),
}));
const auth = vi.hoisted(() => ({ user: { id: 'u1', admin: false } }));
vi.mock('./use-auth', () => ({ useAuth: () => auth }));
vi.mock('./api-client', () => ({
  apiClient: {
    feeds: {
      $get: api.list,
      $post: api.create,
      schema: { $get: api.schema },
      preview: { $post: api.preview },
      ':id': { $get: api.get, $patch: api.update, $delete: api.remove, items: { $get: api.items } },
    },
    admin: { feeds: { ':id': { $delete: api.adminRemove } } },
  },
}));

import { makeFeed, makeFeedPage, makeFeedSchemaResponse, makeFeedSummary } from './test-utils/feed-factories';
import { makeApiResponse } from './test-utils/mocks';
import {
  FeedNotFoundError,
  FeedRateLimitError,
  FeedUnavailableError,
  FeedVersionConflictError,
  feedKeys,
  toFeedApiError,
  useAdminDeleteFeed,
  useCreateFeed,
  useDeleteFeed,
  useFeed,
  useFeedItems,
  useFeedPreview,
  useFeedSchema,
  useFeedsInfinite,
  useOwnFeedCount,
  useSidebarFeeds,
  useUpdateFeed,
} from './use-feeds';

const definition = (path: string): FeedDefinition => ({
  schemaVersion: 1,
  match: [{ field: 'path', op: 'prefix', values: [path] }],
  sort: { by: 'updatedAt', dir: 'desc' },
});
const A = definition('/a');
const B = definition('/b');

const errorResponse = (status: number, details?: unknown) => makeApiResponse(status, { error: { code: 'X', message: 'server says', details } });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup<T>(hook: () => T) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return { client, ...renderHook(hook, { wrapper }) };
}

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('feed queries', () => {
  it('asks for 50 per list page and 100 of the own feeds', async () => {
    api.list.mockResolvedValue(makeApiResponse(200, { feeds: [makeFeedSummary()], nextCursor: 'c1' }));
    const { result } = setup(() => ({ list: useFeedsInfinite('all'), own: useOwnFeedCount() }));
    await waitFor(() => expect(result.current.own.data).toEqual({ count: 1, hasMore: true }));
    await waitFor(() => expect(result.current.list.hasNextPage).toBe(true));

    expect(api.list).toHaveBeenCalledWith({ query: { scope: 'all', limit: '50' } });
    expect(api.list).toHaveBeenCalledWith({ query: { scope: 'mine', limit: '100' } });
    await act(() => result.current.list.fetchNextPage());
    expect(api.list).toHaveBeenLastCalledWith({ query: { scope: 'all', limit: '50', cursor: 'c1' } });
  });

  it('refetches the list, detail and items when the screen is shown again or reconnects', async () => {
    api.list.mockResolvedValue(makeApiResponse(200, { feeds: [makeFeedSummary()] }));
    api.get.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
    api.items.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const { result, client } = setup(() => {
      const feed = useFeed('feed-1');
      return { list: useFeedsInfinite('all'), feed, items: useFeedItems('feed-1', feed.data?.updatedAt ?? null) };
    });
    await waitFor(() => expect(result.current.list.isSuccess && result.current.items.isSuccess).toBe(true));

    for (const queryKey of [feedKeys.list('all'), feedKeys.detail('feed-1', 'u1'), feedKeys.items('feed-1', makeFeed().updatedAt, 'u1', false)]) {
      const query = client.getQueryCache().find({ queryKey });
      expect(query?.observers[0].options).toMatchObject({ staleTime: 30_000, refetchOnWindowFocus: true, refetchOnReconnect: true });
    }
  });

  it('reads the schema again on mount, focus and reconnect, and separately for each account', async () => {
    api.schema.mockResolvedValue(makeApiResponse(200, makeFeedSchemaResponse()));
    const { result, client, rerender } = setup(() => useFeedSchema());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [query] = client.getQueryCache().findAll({ queryKey: feedKeys.schema('u1', false) });
    expect(query.observers[0].options).toMatchObject({ staleTime: 0, refetchOnWindowFocus: true, refetchOnReconnect: true });

    api.schema.mockReturnValue(new Promise(() => {}));
    auth.user = { id: 'u1', admin: true };
    rerender();
    // Another identity never sees the list read for the previous one.
    expect(result.current.data).toBeUndefined();
    auth.user = { id: 'u1', admin: false };
  });

  it('reads items 20 at a time, keyed by the feed update time', async () => {
    api.get.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
    api.items.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const { result, client } = setup(() => {
      const feed = useFeed('feed-1');
      return { feed, items: useFeedItems('feed-1', feed.data?.updatedAt ?? null) };
    });
    await waitFor(() => expect(result.current.items.isSuccess).toBe(true));

    expect(api.items).toHaveBeenCalledWith({ param: { id: 'feed-1' }, query: { limit: '20' } });
    expect(client.getQueryCache().find({ queryKey: feedKeys.items('feed-1', '2026-05-01T00:00:00.000Z', 'u1', false) })).toBeDefined();
  });

  it.each([
    [404, FeedNotFoundError],
    [503, FeedUnavailableError],
    [429, FeedRateLimitError],
  ])('turns a %i into its error class without using the server message', async (status, ErrorClass) => {
    api.get.mockResolvedValue(errorResponse(status, { retryAfterSeconds: 7 }));
    const { result } = setup(() => useFeed('feed-1'));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ErrorClass);
    expect(result.current.error).toMatchObject({ status, retryAfterSeconds: 7 });
    expect(result.current.error?.message).not.toContain('server says');
  });

  it('sends a new feed and an update as given, then refreshes the feed queries', async () => {
    api.create.mockResolvedValue(makeApiResponse(201, { feed: makeFeed({ id: 'feed-new' }) }));
    api.update.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
    const { result, client } = setup(() => ({ create: useCreateFeed(), update: useUpdateFeed('feed-1') }));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const created = { name: 'Daily', visibility: 'private' as const, definition: A };
    const changes = { name: 'Weekly', description: null, version: 0 };

    await act(() => result.current.create.mutateAsync(created));
    expect(api.create).toHaveBeenCalledWith({ json: created });
    expect(invalidate.mock.calls).toEqual([[{ queryKey: feedKeys.all }]]);

    invalidate.mockClear();
    await act(() => result.current.update.mutateAsync(changes));
    expect(api.update).toHaveBeenCalledWith({ param: { id: 'feed-1' }, json: changes });
    expect(invalidate.mock.calls).toEqual([[{ queryKey: feedKeys.all }]]);
  });

  it('reads an open feed once more after it is saved', async () => {
    api.get.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
    api.update.mockResolvedValue(makeApiResponse(200, { feed: makeFeed() }));
    const { result } = setup(() => ({ feed: useFeed('feed-1'), update: useUpdateFeed('feed-1') }));
    await waitFor(() => expect(result.current.feed.isSuccess).toBe(true));

    await act(() => result.current.update.mutateAsync({ name: 'Weekly', version: 0 }));
    await waitFor(() => expect(result.current.feed.isFetching).toBe(false));
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['owner', () => useDeleteFeed()],
    ['admin', () => useAdminDeleteFeed()],
  ] as const)('refreshes the lists after a delete by the %s without reading the deleted feed, which is read again when next opened', async (_mode, useRemove) => {
    // A 404 is a feed somebody else already deleted, which counts as done.
    api.remove.mockResolvedValue(errorResponse(404));
    api.adminRemove.mockResolvedValue(makeApiResponse(200, { ok: true }));
    api.list.mockResolvedValue(makeApiResponse(200, { feeds: [] }));
    api.get.mockImplementation(async ({ param }) => makeApiResponse(200, { feed: makeFeed({ id: param.id }) }));
    api.items.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const { result, client } = setup(() => ({
      list: useFeedsInfinite('all'),
      feed: useFeed('feed-1'),
      items: useFeedItems('feed-1', '2026-05-01T00:00:00.000Z'),
      other: useFeed('feed-2'),
      remove: useRemove(),
    }));
    await waitFor(() => expect([result.current.list, result.current.feed, result.current.items, result.current.other].every((q) => q.isSuccess)).toBe(true));

    await act(() => result.current.remove.mutateAsync('feed-1'));
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.get.mock.calls.map(([{ param }]) => param.id).sort()).toEqual(['feed-1', 'feed-2', 'feed-2']);
    expect(api.items).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(feedKeys.detail('feed-1', 'u1'))?.isInvalidated).toBe(true);
    expect(client.getQueryState(feedKeys.items('feed-1', '2026-05-01T00:00:00.000Z', 'u1', false))?.isInvalidated).toBe(true);
  });
});

describe('useFeedPreview', () => {
  beforeEach(() => vi.useFakeTimers());

  const signalOf = (call: number): AbortSignal => api.preview.mock.calls[call][1].init.signal;

  it('asks for 10 items and keeps one request in flight, dropping the older answer', async () => {
    const first = deferred();
    api.preview.mockReturnValueOnce(first.promise).mockResolvedValueOnce(errorResponse(503));
    const { result } = setup(() => useFeedPreview());

    await act(async () => {
      void result.current.request(A);
    });
    await act(async () => {
      await result.current.request(B);
    });
    expect(api.preview.mock.calls[0][0]).toEqual({ json: { definition: A, limit: 4 } });
    expect(signalOf(0).aborted).toBe(true);

    await act(async () => {
      first.resolve(makeApiResponse(200, makeFeedPage(3)));
    });
    // The newer request failed; the older answer still must not appear.
    expect(result.current.state).toMatchObject({ status: 'error', items: [] });
    expect(result.current.state.error).toBeInstanceOf(FeedUnavailableError);
  });

  it('spaces automatic requests by 2 seconds, sending only the latest', async () => {
    api.preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const { result } = setup(() => useFeedPreview());

    await act(async () => {
      await result.current.request(A, undefined, { auto: true });
      await result.current.request(A, undefined, { auto: true });
      await result.current.request(B, undefined, { auto: true });
    });
    expect(api.preview).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1999));
    expect(api.preview).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(api.preview).toHaveBeenCalledTimes(2);
    expect(api.preview.mock.calls[1][0].json.definition).toEqual(B);

    // An explicit request does not wait.
    await act(async () => {
      await result.current.request(A);
    });
    expect(api.preview).toHaveBeenCalledTimes(3);
  });

  it('stays under the 60 per minute budget on its own', async () => {
    api.preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const { result } = setup(() => useFeedPreview());
    for (let second = 0; second < 60; second += 1) {
      await act(async () => {
        await result.current.request(definition(`/${second}`), undefined, { auto: true });
        await vi.advanceTimersByTimeAsync(1000);
      });
    }
    expect(api.preview.mock.calls.length).toBeLessThanOrEqual(31);
  });

  it('pauses automatic requests after a 429 until the retry time, but lets an explicit one through', async () => {
    api.preview.mockResolvedValueOnce(errorResponse(429, { retryAfterSeconds: 30 })).mockResolvedValue(errorResponse(429, { retryAfterSeconds: 30 }));
    const { result } = setup(() => useFeedPreview());

    await act(async () => {
      await result.current.request(A, undefined, { auto: true });
    });
    expect(result.current.state.error).toBeInstanceOf(FeedRateLimitError);
    expect(result.current.state.rateLimitedUntil).toBe(Date.now() + 30_000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await result.current.request(B, undefined, { auto: true });
    });
    expect(api.preview).toHaveBeenCalledTimes(1);
    await act(async () => {
      await result.current.request(B);
    });
    expect(api.preview).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await result.current.request(A, undefined, { auto: true });
    });
    expect(api.preview).toHaveBeenCalledTimes(3);
  });

  it('appends with a cursor only for the definition that produced it', async () => {
    api.preview.mockResolvedValue(makeApiResponse(200, makeFeedPage(2, { nextCursor: 'n1' })));
    const { result } = setup(() => useFeedPreview());
    await act(async () => {
      await result.current.request(A);
    });

    await act(async () => {
      await result.current.request(B, 'n1');
    });
    expect(api.preview).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.request(A, 'n1');
    });
    expect(api.preview.mock.calls[1][0]).toEqual({ json: { definition: A, limit: 4, cursor: 'n1' } });
    expect(result.current.state.items).toHaveLength(4);
  });

  it('clears everything on reset and aborts what is in flight', async () => {
    api.preview.mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(2, { nextCursor: 'n1' })));
    api.preview.mockReturnValueOnce(deferred().promise);
    const { result } = setup(() => useFeedPreview());
    await act(async () => {
      await result.current.request(A);
    });
    await act(async () => {
      void result.current.request(A, 'n1');
    });

    act(() => result.current.reset());

    expect(signalOf(1).aborted).toBe(true);
    expect(result.current.state).toEqual({ items: [], status: 'idle' });
  });

  it('hands the issues of a 400 to the caller', async () => {
    api.preview.mockResolvedValue(errorResponse(400, { fieldErrors: { definition: ['definition.match.0.values: bad'] }, formErrors: [] }));
    const { result } = setup(() => useFeedPreview());
    await act(async () => {
      await result.current.request(A);
    });
    expect(result.current.state.validation).toEqual([{ topKey: 'definition', path: ['definition', 'match', '0', 'values'], message: 'bad' }]);
  });
});

describe('preview warnings across pages', () => {
  const page = (clauses: string[] | undefined, nextCursor?: string) =>
    makeApiResponse(200, makeFeedPage(1, { ...(clauses ? { degraded: { clauses } } : {}), ...(nextCursor ? { nextCursor } : {}) }));

  it('keeps the warnings of earlier pages until the first page is read again', async () => {
    api.preview
      .mockResolvedValueOnce(page(['match.0.roles'], 'c1'))
      .mockResolvedValueOnce(page(undefined, 'c2'))
      .mockResolvedValueOnce(page(['exclude.0.roles', 'match.0.roles'], 'c3'))
      .mockResolvedValueOnce(errorResponse(500))
      .mockResolvedValueOnce(page(undefined));
    const { result } = setup(() => useFeedPreview());
    const read = (cursor?: string) => act(() => result.current.request(A, cursor));

    await read();
    await read('c1');
    expect(result.current.state.degraded?.clauses).toEqual(['match.0.roles']);
    await read('c2');
    expect(result.current.state.degraded?.clauses).toEqual(['match.0.roles', 'exclude.0.roles']);
    await read('c3');
    expect(result.current.state.degraded?.clauses).toEqual(['match.0.roles', 'exclude.0.roles']);

    await read();
    expect(result.current.state.degraded).toBeUndefined();
  });
});

describe('keyword failure codes', () => {
  const failure = (status: number) => makeApiResponse(status, { error: { code: 'X', keywordUnavailableCode: 'unreachable' } });

  it('keeps the code on the errors of a save, a preview and a read', async () => {
    api.create.mockResolvedValue(failure(400));
    api.preview.mockResolvedValue(failure(503));
    api.items.mockResolvedValue(failure(503));
    const { result } = setup(() => ({ create: useCreateFeed(), preview: useFeedPreview(), items: useFeedItems('feed-1', '2026-05-01T00:00:00.000Z') }));

    await act(async () => {
      await expect(result.current.create.mutateAsync({ name: 'n', visibility: 'private', definition: A })).rejects.toMatchObject({
        keywordUnavailableCode: 'unreachable',
      });
      await result.current.preview.request(A);
    });

    expect(result.current.preview.state.error?.keywordUnavailableCode).toBe('unreachable');
    await waitFor(() => expect(result.current.items.error).toMatchObject({ keywordUnavailableCode: 'unreachable' }));
  });
});

describe('the unread listing', () => {
  it('sends unread to the query, caches it apart, and reads again on every mount when asked to', async () => {
    api.items.mockResolvedValue(makeApiResponse(200, makeFeedPage(1)));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    const read = (unread: boolean) => renderHook(() => useFeedItems('feed-1', '2026-05-01T00:00:00.000Z', { unread, refetchOnMount: 'always' }), { wrapper });

    const first = read(true);
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(api.items).toHaveBeenLastCalledWith({ param: { id: 'feed-1' }, query: { limit: '20', unread: 'true' } });
    first.unmount();

    const second = read(true);
    await waitFor(() => expect(api.items).toHaveBeenCalledTimes(2));
    second.unmount();

    const all = read(false);
    await waitFor(() => expect(all.result.current.isSuccess).toBe(true));
    expect(api.items).toHaveBeenLastCalledWith({ param: { id: 'feed-1' }, query: { limit: '20' } });
    expect(client.getQueryCache().findAll({ queryKey: feedKeys.itemsOf('feed-1') })).toHaveLength(2);
  });
});

describe('useSidebarFeeds', () => {
  it('reads the first 8 feeds once the user is known, and keeps a failure off the global screens', async () => {
    api.list.mockReset().mockResolvedValue(makeApiResponse(500, {}));
    auth.user = undefined as unknown as typeof auth.user;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook(() => useSidebarFeeds(), { wrapper });
    expect(api.list).not.toHaveBeenCalled();

    auth.user = { id: 'u1', admin: false };
    rerender();
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(api.list).toHaveBeenCalledWith({ query: { scope: 'all', limit: '8' } });
    const query = client.getQueryCache().find({ queryKey: feedKeys.sidebar('u1') });
    expect((query?.meta?.handlesInline as (error: unknown) => boolean)(result.current.error)).toBe(true);
  });
});

describe('saving over a newer copy', () => {
  it('sends the version and hands the current feed to the caller', async () => {
    const current = makeFeed({ version: 4 });
    api.update.mockResolvedValue(makeApiResponse(409, { error: { code: 'FEED_VERSION_CONFLICT', message: 'x', details: { feed: current } } }));
    const { result } = setup(() => useUpdateFeed('feed-1'));

    const error = await act(() => result.current.mutateAsync({ name: 'Mine', version: 3 }).catch((thrown: unknown) => thrown));

    expect(api.update.mock.lastCall?.[0]).toEqual({ param: { id: 'feed-1' }, json: { name: 'Mine', version: 3 } });
    expect(error).toBeInstanceOf(FeedVersionConflictError);
    expect((error as FeedVersionConflictError).currentFeed).toEqual(current);
  });
});

describe('the preview count', () => {
  it('comes with the first page of four and is kept while further pages are added', async () => {
    const count = { value: 7, capped: false };
    api.preview
      .mockResolvedValueOnce(makeApiResponse(200, { ...makeFeedPage(1, { nextCursor: 'next' }), count }))
      .mockResolvedValueOnce(makeApiResponse(200, makeFeedPage(1)));
    const { result } = setup(() => useFeedPreview());

    await act(() => result.current.request(A));
    expect(api.preview.mock.lastCall?.[0].json).toEqual({ definition: A, limit: 4 });
    expect(result.current.state.count).toEqual(count);
    await act(() => result.current.request(A, 'next'));

    expect(result.current.state.items).toHaveLength(2);
    expect(result.current.state.count).toEqual(count);
  });
});

describe('toFeedApiError', () => {
  it('keeps why a digest could not be sent', async () => {
    const error = await toFeedApiError(errorResponse(502, { reason: 'channel-unavailable', retryable: false }));

    expect(error).toMatchObject({ status: 502, reason: 'channel-unavailable' });
  });
});
