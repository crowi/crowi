import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { searchGet } = vi.hoisted(() => ({ searchGet: vi.fn() }));
vi.mock('./api-client', () => ({ apiClient: { search: { $get: searchGet } } }));

import { searchKeys, useSearchPages } from './use-search';

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const wrapperFor = (client: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return Wrapper;
};

beforeEach(() => {
  searchGet.mockReset();
  searchGet.mockResolvedValue({ ok: true, status: 200, json: async () => ({ meta: { total: 0, results: 0 }, data: [] }) });
});

const runTwice = async (preview: boolean) => {
  const client = makeClient();
  const wrapper = wrapperFor(client);
  const first = renderHook(() => useSearchPages({ q: 'foo', preview }), { wrapper });
  await waitFor(() => expect(first.result.current.data).toBeDefined());
  first.unmount();
  const second = renderHook(() => useSearchPages({ q: 'foo', preview }), { wrapper });
  await waitFor(() => expect(second.result.current.isFetching).toBe(false));
  return client;
};

describe('useSearchPages preview', () => {
  it('sends preview and caches it apart, keeping the result fresh', async () => {
    const client = await runTwice(true);
    expect(searchGet).toHaveBeenCalledTimes(1);
    expect(searchGet.mock.calls[0][0].query.preview).toBe('true');
    expect(client.getQueryData(searchKeys.query({ q: 'foo', preview: true }))).toBeDefined();
    expect(client.getQueryData(searchKeys.query({ q: 'foo' }))).toBeUndefined();
  });

  it('asks the server again each time for a committed search', async () => {
    await runTwice(false);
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
});
