'use client';

import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';
import type { PageWithRevision } from '@crowi/api-contract';
import { isLinkOnlyGrant } from './page-grant';
import { pageChildrenKeys } from './page-query-keys';
import { searchKeys } from './use-search';
import type { PageState } from './use-page';

/**
 * feature-restricted-grant-share-banner Phase 1 — grant-on-first-access.
 *
 * `IdRedirector` is the ONLY caller of `POST /pages/link-access`
 * (`claimPageLinkAccessRoute`), and only for a share URL: one that carries the
 * Page's access key. An id URL without a key reads the Page and never comes
 * here. Every share-URL landing must re-attempt the claim on mount so a
 * first visitor is actually added — a normal read-through cache (like `usePage`'s
 * 30s `staleTime`) would let an earlier "not granted" or "already granted"
 * resolution silently reuse the cached result and skip the write on a
 * later visit. The cache is therefore intentionally defeated: `staleTime`
 * / `gcTime` 0 plus `refetchOnMount: 'always'` guarantee a fresh POST on
 * every mount, and `retry` / window-focus / reconnect refetches are all
 * disabled so a rejected claim never silently retries behind the scenes.
 *
 * 429 (rate-limited) is not given a dedicated branch — it surfaces as
 * `isError`, which `IdRedirector`'s existing `ErrorAlert` branch already
 * renders.
 */

class ClaimRequestError extends Error {
  constructor(readonly status: number) {
    super('Failed to claim page link access');
  }
}

export interface ClaimPageLinkAccessState extends PageState {
  /** The server answered the claim with something other than 401, so the key in the URL has served its purpose. */
  answered: boolean;
  /** The Page is known to the caller, but its share URL no longer works (the key is stale, or the Page does not share by link). */
  linkShareUnavailable: boolean;
}

function invalidateAfterClaim(queryClient: QueryClient, page: PageWithRevision): void {
  // Only a GRANT_RESTRICTED resolution can have just added the caller to
  // `grantedUsers` (or be a repeat claim invalidating an earlier stale
  // 403) — public / owner / specified pass-through claims make zero ACL
  // changes, so invalidating here would only cause unrelated cache churn.
  if (!isLinkOnlyGrant(page.grant)) {
    return;
  }

  queryClient.invalidateQueries({ queryKey: ['page', { path: page.path }] });
  queryClient.invalidateQueries({ queryKey: ['pages', 'list'] });
  queryClient.invalidateQueries({ queryKey: searchKeys.all });
  queryClient.invalidateQueries({ queryKey: pageChildrenKeys.all });
}

export function useClaimPageLinkAccess(pageId: string, accessKey: string | null): ClaimPageLinkAccessState {
  const queryClient = useQueryClient();

  const query = useQuery({
    // The key stays out of the query key, where devtools and persisted caches would show it.
    queryKey: ['page-link-access', pageId],
    queryFn: async () => {
      const response = await apiClient.pages['link-access'].$post({
        json: { page_id: pageId, access: accessKey as string },
      });

      if (response.status === 200) {
        const body = await response.json();
        const page = body.page as PageWithRevision;
        invalidateAfterClaim(queryClient, page);
        return {
          page,
          notFound: false,
          notGranted: false,
          linkShareUnavailable: false,
        };
      }

      if (response.status === 404) {
        return {
          page: null,
          notFound: true,
          notGranted: false,
          linkShareUnavailable: false,
        };
      }

      if (response.status === 403) {
        // Only this code tells an unusable share URL from a plain refusal; a body that cannot be read is a plain refusal.
        const code = await response
          .json()
          .then((body) => (body as { error?: { code?: unknown } } | null)?.error?.code)
          .catch(() => undefined);
        const linkShareUnavailable = code === 'PAGE_LINK_SHARE_UNAVAILABLE';
        return {
          page: null,
          notFound: false,
          notGranted: !linkShareUnavailable,
          linkShareUnavailable,
        };
      }

      // 400 (invalid id) / 401 (auth required) / 429 (rate limited) — no
      // dedicated branch, surfaced as a generic error.
      throw new ClaimRequestError(response.status);
    },
    enabled: Boolean(pageId && accessKey),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  return {
    answered: query.data !== undefined || (query.error instanceof ClaimRequestError && query.error.status !== 401),
    page: query.data?.page ?? null,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    notFound: query.data?.notFound ?? false,
    notGranted: query.data?.notGranted ?? false,
    linkShareUnavailable: query.data?.linkShareUnavailable ?? false,
    redirectTo: query.data?.page?.redirectTo ?? null,
    isDeleted: query.data?.page?.status === 'deleted',
  };
}
