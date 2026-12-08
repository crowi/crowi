'use client';

import type { PageLinkClaimants, PageLinkClaimRevocation, PageLinkShareKey } from '@crowi/api-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';

/**
 * A Page's link share as its manager sees it: the access key of the share URL and the people who joined through it.
 * The two are read apart because the Page's banner needs only the key.
 */
export const pageLinkShareKeys = {
  all: ['page-link-share'] as const,
  key: (pageId: string) => ['page-link-share', 'key', pageId] as const,
  claimants: (pageId: string) => ['page-link-share', 'claimants', pageId] as const,
};

type WireResponse = { status: number; json: () => Promise<unknown> };

async function readOrThrow<T>(response: WireResponse): Promise<T> {
  if (response.status !== 200) throw new Error(`Link share request failed (${response.status})`);
  return (await response.json()) as T;
}

export function usePageLinkShareKey(pageId: string) {
  return useQuery({
    queryKey: pageLinkShareKeys.key(pageId),
    queryFn: async () => (await readOrThrow<PageLinkShareKey>(await apiClient.pages[':pageId'].access['link-share'].$get({ param: { pageId } }))).accessKey,
    retry: false,
    // A key replaced elsewhere must never be offered for copying from an earlier read.
    gcTime: 0,
  });
}

export function usePageLinkClaimants(pageId: string) {
  return useQuery({
    queryKey: pageLinkShareKeys.claimants(pageId),
    queryFn: async () => readOrThrow<PageLinkClaimants>(await apiClient.pages[':pageId'].access['link-share'].claims.$get({ param: { pageId } })),
    retry: false,
    gcTime: 0,
  });
}

export function useRegeneratePageLinkShare(pageId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => readOrThrow<PageLinkShareKey>(await apiClient.pages[':pageId'].access['link-share'].regenerate.$post({ param: { pageId } })),
    // Invalidated on failure too: an unanswered request may still have replaced the key.
    onSettled: () => queryClient.invalidateQueries({ queryKey: pageLinkShareKeys.key(pageId) }),
  });
}

export function useRevokePageLinkClaim(pageId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) =>
      readOrThrow<PageLinkClaimRevocation>(await apiClient.pages[':pageId'].access['link-share'].claims[':userId'].$delete({ param: { pageId, userId } })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: pageLinkShareKeys.claimants(pageId) }),
  });
}
