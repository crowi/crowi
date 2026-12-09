import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren } from 'react';

const { readKey, regenerate, readClaims, revoke } = vi.hoisted(() => ({ readKey: vi.fn(), regenerate: vi.fn(), readClaims: vi.fn(), revoke: vi.fn() }));
vi.mock('./api-client', () => ({
  apiClient: {
    pages: {
      ':pageId': {
        access: { 'link-share': { $get: readKey, regenerate: { $post: regenerate }, claims: { $get: readClaims, ':userId': { $delete: revoke } } } },
      },
    },
  },
}));

import { usePageLinkClaimants, usePageLinkShareKey, useRegeneratePageLinkShare, useRevokePageLinkClaim } from './use-page-link-share';

const ok = (body: unknown) => ({ status: 200, json: async () => body });
const claimants = (count: number) => ok({ claimantCount: count, claimants: [], claimantsTruncated: false });

afterEach(() => vi.clearAllMocks());

describe('use-page-link-share', () => {
  it('key and claimant queries invalidate after rotate and revoke', async () => {
    readKey.mockResolvedValueOnce(ok({ accessKey: 'old' })).mockResolvedValue(ok({ accessKey: 'new' }));
    readClaims.mockResolvedValueOnce(claimants(1)).mockResolvedValue(claimants(0));
    regenerate.mockResolvedValue(ok({ accessKey: 'new' }));
    revoke.mockResolvedValue(ok({ revoked: true }));
    const client = new QueryClient();
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(
      () => ({
        key: usePageLinkShareKey('p1'),
        list: usePageLinkClaimants('p1'),
        rotate: useRegeneratePageLinkShare('p1'),
        remove: useRevokePageLinkClaim('p1'),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.key.data).toBe('old'));
    await waitFor(() => expect(result.current.list.data?.claimantCount).toBe(1));

    await act(async () => {
      await result.current.rotate.mutateAsync();
    });
    await waitFor(() => expect(result.current.key.data).toBe('new'));
    expect(readClaims).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.remove.mutateAsync('u1');
    });
    await waitFor(() => expect(result.current.list.data?.claimantCount).toBe(0));
    expect(revoke).toHaveBeenCalledWith({ param: { pageId: 'p1', userId: 'u1' } });
  });
});
