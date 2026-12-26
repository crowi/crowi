import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./use-auth', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('./api-client', () => ({ apiClient: { feeds: { ':id': { $get: api.get } } } }));

import { setConnectionErrorHandlers } from './connection-error-ref';
import { createQueryClient } from './providers';
import { makeApiResponse } from './test-utils/mocks';
import { useFeed } from './use-feeds';

const handlers = { setNetworkError: vi.fn(), setServerError: vi.fn(), setConnected: vi.fn(), registerRetryCallback: vi.fn() };

/** Runs the detail query through the app's own QueryClient, without the retry delays. */
async function failFeedQuery(status: number, code?: string) {
  api.get.mockResolvedValue(makeApiResponse(status, code ? { error: { code } } : {}));
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const { result } = renderHook(() => useFeed('feed-1'), {
    wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
  });
  await waitFor(() => expect(result.current.isError).toBe(true));
}

beforeEach(() => {
  api.get.mockReset();
  handlers.setServerError.mockReset();
  setConnectionErrorHandlers(handlers);
});
afterEach(() => setConnectionErrorHandlers(null));

describe('retrying a failed feed query', () => {
  const load = () => {
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
    return renderHook(() => useFeed('feed-1'), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
  };

  it('sends a query that timed out once, and again only when asked', async () => {
    api.get.mockResolvedValue(makeApiResponse(503, { error: { code: 'SERVICE_UNAVAILABLE' } }));
    const { result } = load();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(1);

    await act(() => result.current.refetch());
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it.each([500, 503])('still retries a %i that is not the feed timeout', async (status) => {
    api.get.mockResolvedValue(makeApiResponse(status, {}));
    const { result } = load();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(3);
  });
});

describe('feed query errors and the app-wide server error modal', () => {
  it('leaves a feed query timeout to the screen', async () => {
    await failFeedQuery(503, 'SERVICE_UNAVAILABLE');
    expect(handlers.setServerError).not.toHaveBeenCalled();
  });

  it.each([500, 503])('still reports a %i that is not the feed timeout', async (status) => {
    await failFeedQuery(status);
    expect(handlers.setServerError).toHaveBeenCalled();
  });
});
