'use client';

import { useQuery, type PlaceholderDataFunction } from '@tanstack/react-query';
import { apiClient } from './api-client';
import type { GetBacklinksResponse } from '@crowi/api-contract';

/**
 * RFC-0006 Phase 4 Batch 3 — switched from `apiClient.backlink.*`
 * (ts-rest) to `apiClient.backlinks.$get` (`createClient`). Wire payload
 * is unchanged.
 */
export const backlinksKeys = {
  all: ['backlinks'] as const,
  // `limit` and `offset` are part of the cache key so widening the limit
  // (e.g. clicking "Read More") doesn't collide with the smaller-limit cache.
  detail: (pageId: string, limit: number, offset: number) => ['backlinks', pageId, { limit, offset }] as const,
  pagePrefix: (pageId: string) => ['backlinks', pageId] as const,
};

const EMPTY_RESULT: GetBacklinksResponse = { backlinks: [], hasNext: false };

/**
 * The one limit the page view fetches backlinks at. The header count and the
 * footer list (and a portal's meta chip) read this same cache entry, so a page
 * view costs a single `/api/backlinks` request; the list trims what it shows.
 */
export const BACKLINKS_FETCH_LIMIT = 50;

// Backlinks change only when other pages link to/unlink from this page (i.e. on
// page save). Hold the result long enough to survive page-view rerenders /
// window focus without re-hitting the API.
const BACKLINKS_STALE_TIME = 30 * 1000;

interface UseBacklinksOptions {
  limit?: number;
  offset?: number;
  enabled?: boolean;
  placeholderData?: PlaceholderDataFunction<GetBacklinksResponse>;
}

/**
 * Fetch the list of backlinks targeting a page. Errors fall back to empty —
 * this is auxiliary UI and shouldn't break the page view.
 *
 * `limit` defaults to 5 (matches the legacy React UI's first page); `offset`
 * defaults to 0. The hook returns `hasNext` so callers can render a
 * "Read More" affordance without an over-fetch trick.
 */
export function useBacklinks(pageId: string | undefined, options: UseBacklinksOptions = {}) {
  const limit = options.limit ?? 5;
  const offset = options.offset ?? 0;
  return useQuery({
    queryKey: pageId ? backlinksKeys.detail(pageId, limit, offset) : backlinksKeys.all,
    queryFn: async (): Promise<GetBacklinksResponse> => {
      if (!pageId) return EMPTY_RESULT;
      const response = await apiClient.backlinks.$get({
        query: { page_id: pageId, limit: String(limit), offset: String(offset) },
      });
      if (!response.ok) return EMPTY_RESULT;
      return response.json();
    },
    enabled: !!pageId && options.enabled !== false,
    staleTime: BACKLINKS_STALE_TIME,
    refetchOnWindowFocus: false,
    placeholderData: options.placeholderData,
  });
}
