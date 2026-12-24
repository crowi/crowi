import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { searchGet } = vi.hoisted(() => ({ searchGet: vi.fn() }));
vi.mock('./api-client', () => ({ apiClient: { search: { $get: searchGet } } }));

import { searchKeys, useSearchPages } from './use-search';

const found = (total: number) => ({ ok: true, status: 200, json: async () => ({ meta: { total, results: total }, data: [] }) });
const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const wrapperFor = (client: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return Wrapper;
};

beforeEach(() => {
  searchGet.mockReset();
  searchGet.mockResolvedValue(found(1));
});

/** Open the results of each search in turn, leaving the page in between. Returns the `preview` each request carried. */
const visit = async (searches: Parameters<typeof useSearchPages>[0][], client = makeClient()) => {
  const wrapper = wrapperFor(client);
  for (const params of searches) {
    const view = renderHook(() => useSearchPages(params), { wrapper });
    await waitFor(() => expect(view.result.current.isFetching).toBe(false));
    view.unmount();
  }
  return searchGet.mock.calls.map(([{ query }]) => query.preview);
};

describe('useSearchPages preview', () => {
  it('sends preview and caches it apart, keeping the result fresh', async () => {
    const client = makeClient();
    await visit(Array(2).fill({ q: 'foo', preview: true }), client);
    expect(searchGet).toHaveBeenCalledTimes(1);
    expect(searchGet.mock.calls[0][0].query.preview).toBe('true');
    expect(client.getQueryData(searchKeys.query({ q: 'foo', preview: true }))).toBeDefined();
    expect(client.getQueryData(searchKeys.query({ q: 'foo' }))).toBeUndefined();
  });

  it('asks the server again each time for a committed search', async () => {
    await visit([{ q: 'foo' }, { q: 'foo' }]);
    expect(searchGet).toHaveBeenCalledTimes(2);
    expect(searchGet.mock.calls[0][0].query.preview).toBeUndefined();
  });

  it('does not repeat a committed search when the network reconnects', async () => {
    const client = makeClient();
    const { result } = renderHook(() => useSearchPages({ q: 'foo' }), { wrapper: wrapperFor(client) });
    await waitFor(() => expect(result.current.data).toBeDefined());
    // The client reacts to a reconnect after a microtask, so the act has to be async.
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    expect(searchGet).toHaveBeenCalledTimes(1);
  });

  it('marks a return to the results of the last search, so it is not recorded again', async () => {
    expect(await visit([{ q: 'back' }, { q: 'back' }, { q: 'back', page: 2 }, { q: 'back' }])).toEqual([undefined, 'true', undefined, 'true']);
  });

  it('lets a search be recorded again after another one', async () => {
    expect(await visit([{ q: 'one' }, { q: 'two' }, { q: 'one' }])).toEqual([undefined, undefined, undefined]);
  });

  it('lets a search that found nothing be recorded again, so finding it later is seen', async () => {
    searchGet.mockResolvedValueOnce(found(0));
    expect(await visit([{ q: 'missing' }, { q: 'missing' }, { q: 'missing' }])).toEqual([undefined, undefined, 'true']);
  });

  it('does not count a search the server never records, or one that failed', async () => {
    searchGet.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    expect(await visit([{ q: 'only' }, { q: 'only', type: 'portal' }, { q: 'only' }, { q: 'only' }])).toEqual([undefined, undefined, undefined, 'true']);
  });
});
