import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeApiResponse } from './test-utils/mocks';
import { pageChangeKeys, usePageChanges } from './use-page-change';

const get = vi.hoisted(() => vi.fn());
vi.mock('./api-client', () => ({ apiClient: { pages: { ':page_id': { changes: { $get: get } } } }, apiOrigin: () => '' }));

const BASE = 'a'.repeat(24);
const PAGE = 'b'.repeat(24);

let client: QueryClient;
const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
const render = (props: { baseRevisionId: string | null | undefined; displayedRevisionId: string; enabled?: boolean }) =>
  renderHook((next: typeof props) => usePageChanges({ pageId: PAGE, ...next }), { wrapper, initialProps: props });

beforeEach(() => {
  client = new QueryClient();
  get.mockReset().mockResolvedValue(makeApiResponse(200, { mode: 'changes' }));
});

describe('usePageChanges', () => {
  it.each([null, undefined, '', 'r-old'])('asks for nothing with the base %o', (baseRevisionId) => {
    const { result } = render({ baseRevisionId, displayedRevisionId: 'r2' });
    expect(result.current.fetchStatus).toBe('idle');
    expect(get).not.toHaveBeenCalled();
  });

  it('asks for nothing when disabled', () => {
    render({ baseRevisionId: BASE, displayedRevisionId: 'r2', enabled: false });
    expect(get).not.toHaveBeenCalled();
  });

  it('asks once per page, base and displayed revision, and again when the revision moves on', async () => {
    const { result, rerender } = render({ baseRevisionId: BASE, displayedRevisionId: 'r2' });
    await waitFor(() => expect(result.current.data).toEqual({ mode: 'changes' }));
    expect(get).toHaveBeenCalledWith({ param: { page_id: PAGE }, query: { base_revision_id: BASE } });
    rerender({ baseRevisionId: BASE, displayedRevisionId: 'r2' });
    expect(get).toHaveBeenCalledTimes(1);
    rerender({ baseRevisionId: BASE, displayedRevisionId: 'r3' });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const query = client.getQueryCache().find({ queryKey: pageChangeKeys.detail(PAGE, BASE, 'r2') });
    expect(query?.observers).toHaveLength(0);
    expect(query?.options).toMatchObject({ retry: false, staleTime: Number.POSITIVE_INFINITY, refetchOnWindowFocus: false });
    expect(query?.options.meta?.handlesInline).toEqual(expect.any(Function));
  });

  it('reports a failed answer as an error and does not retry it', async () => {
    get.mockResolvedValue(makeApiResponse(500, {}));
    const { result } = render({ baseRevisionId: BASE, displayedRevisionId: 'r2' });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);
  });
});
