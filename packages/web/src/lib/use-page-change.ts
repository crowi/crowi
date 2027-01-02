'use client';

import type { PageChangeViewResponse } from '@crowi/api-contract';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { toFeedApiError } from './feed-api';
import { isObjectId } from './object-id';

export const pageChangeKeys = {
  all: ['page-changes'] as const,
  /** The displayed revision is part of the key: a newer one asks again although the answer never goes stale. */
  detail: (pageId: string, baseRevisionId: string, displayedRevisionId: string) => ['page-changes', pageId, baseRevisionId, displayedRevisionId] as const,
};

export function usePageChanges({
  pageId,
  baseRevisionId,
  displayedRevisionId,
  enabled = true,
}: {
  pageId: string | undefined;
  baseRevisionId: string | null | undefined;
  displayedRevisionId: string | undefined;
  enabled?: boolean;
}) {
  const base = baseRevisionId && isObjectId(baseRevisionId) ? baseRevisionId : '';
  return useQuery({
    queryKey: pageChangeKeys.detail(pageId ?? '', base, displayedRevisionId ?? ''),
    queryFn: async (): Promise<PageChangeViewResponse> => {
      const response = await apiClient.pages[':page_id'].changes.$get({ param: { page_id: pageId ?? '' }, query: { base_revision_id: base } });
      if (response.status !== 200) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: enabled && !!pageId && !!base && !!displayedRevisionId,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    retry: false,
    // The body stays readable without the change view, so a failure is only a line above it.
    meta: { handlesInline: () => true },
  });
}
