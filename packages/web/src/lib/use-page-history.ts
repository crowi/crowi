'use client';

import type { PageHistoryEntry, PageHistoryPrincipalNames, PageHistoryTracking } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { apiClient } from './api-client';
import { pageHistoryKeys } from './page-query-keys';

/**
 * RFC-0021 Phase 3 — a page's content revisions and metadata events as one
 * timeline.
 *
 * Flattening lives here rather than at the call sites: the pagination is an
 * implementation detail of this hook, and a component that reaches into
 * `data.pages` ends up re-deriving the order the server already decided.
 */
export interface UsePageHistoryResult {
  entries: PageHistoryEntry[];
  tracking: PageHistoryTracking | null;
  /** Names for the principals the loaded policy changes bind, merged across every loaded page. */
  principalNames: PageHistoryPrincipalNames;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  refetch: () => void;
}

const NO_NAMES: PageHistoryPrincipalNames = { everyoneRoleId: null, roleNames: {}, userNames: {} };

function mergePrincipalNames(all: readonly (PageHistoryPrincipalNames | null)[]): PageHistoryPrincipalNames {
  return all.reduce<PageHistoryPrincipalNames>(
    (merged, names) =>
      names
        ? {
            everyoneRoleId: merged.everyoneRoleId ?? names.everyoneRoleId,
            roleNames: { ...merged.roleNames, ...names.roleNames },
            userNames: { ...merged.userNames, ...names.userNames },
          }
        : merged,
    NO_NAMES,
  );
}

export function usePageHistory(pageId: string | null | undefined): UsePageHistoryResult {
  const query = useInfiniteQuery({
    queryKey: pageHistoryKeys.timeline(pageId ?? ''),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (!pageId)
        return {
          entries: [] as PageHistoryEntry[],
          nextCursor: null,
          tracking: null as PageHistoryTracking | null,
          principalNames: null as PageHistoryPrincipalNames | null,
        };
      const response = await apiClient.pages[':pageId'].history.$get({
        param: { pageId },
        query: pageParam == null ? {} : { cursor: pageParam },
      });
      if (!response.ok) throw new Error(m['page_history.history_fetch_failed']());
      const body = await response.json();
      return {
        entries: body.entries as PageHistoryEntry[],
        nextCursor: body.nextCursor,
        tracking: body.tracking as PageHistoryTracking,
        principalNames: (body.principalNames ?? null) as PageHistoryPrincipalNames | null,
      };
    },
    getNextPageParam: (last) => last.nextCursor,
    enabled: Boolean(pageId),
  });

  const pages = query.data?.pages;
  const principalNames = useMemo(() => mergePrincipalNames(pages?.map((page) => page.principalNames) ?? []), [pages]);

  return {
    entries: pages?.flatMap((page) => page.entries) ?? [],
    tracking: pages?.[0]?.tracking ?? null,
    principalNames,
    isLoading: query.isLoading,
    isError: query.isError,
    error: (query.error as Error) ?? null,
    hasNextPage: query.hasNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () => void query.fetchNextPage(),
    refetch: () => void query.refetch(),
  };
}
