import type { GetPageRequest, PaginationRequest } from '@crowi/api-contract';
import type { QueryClient } from '@tanstack/react-query';
import type { UsePageListParams } from './use-page-list';

/**
 * Single registry for every react-query key that touches page content
 * (single page / list / children / merged history) and user-page pagination.
 *
 * Follows the `{ all, detail(...) }` shape already used by `bookmarkKeys`
 * (`use-bookmark.ts`), `seenKeys` (`use-seen.ts`), `watchKeys`
 * (`use-watch.ts`) and `draftsKeys` (`use-drafts.ts`) — this file brings the
 * page/list/children/history/user-page families up to the same standard
 * so their root strings and shapes have exactly one owner each.
 *
 * `pageListKeys` and `pageChildrenKeys` intentionally share
 * `PAGE_LIST_FAMILY_ROOT`: a page's parent portal listing (`usePageList`)
 * and the sidebar tree (`usePageChildrenLevels`/`usePageChildren`) must be
 * invalidated together whenever a page's content changes (see
 * `use-page-mutations.ts`'s `invalidatePageContentQueries` and
 * `use-drafts.ts`'s `useCreateDraft`), so callers that want "the whole
 * `pages` family" invalidate `PAGE_LIST_FAMILY_ROOT` directly rather than
 * picking one of the two sub-families by hand.
 */
export const PAGE_LIST_FAMILY_ROOT = ['pages'] as const;

export const pageKeys = {
  all: ['page'] as const,
  detail: (params: GetPageRequest) => ['page', params] as const,
};

export const pageListKeys = {
  all: [...PAGE_LIST_FAMILY_ROOT, 'list'] as const,
  detail: (params: UsePageListParams) => [...PAGE_LIST_FAMILY_ROOT, 'list', params] as const,
};

/**
 * Moved from `use-page-children.ts` (its only prior import source — the
 * sidebar tree hooks in that same file). Not re-exported there.
 */
export const pageChildrenKeys = {
  all: [...PAGE_LIST_FAMILY_ROOT, 'children'] as const,
  // `depth` is part of the key: a depth-2 fetch of a path returns a superset
  // of the depth-1 one, so sharing a key would let the sidebar's month
  // expansion serve its extra rows to callers that asked for children only.
  detail: (path: string, depth = 1) => [...PAGE_LIST_FAMILY_ROOT, 'children', path, depth] as const,
};

/**
 * RFC-0021 Phase 3 — the merged timeline (revisions AND metadata events).
 */
export const pageHistoryKeys = {
  all: ['page-history'] as const,
  timeline: (pageId: string) => ['page-history', pageId] as const,
};

/**
 * A Page's access summary and policy (`use-page-access.ts`). `all` is part of
 * `invalidatePageContentQueries`: an access change re-points descendants too,
 * so no narrower family is invalidated on its own.
 */
export const pageAccessKeys = {
  all: ['page-access'] as const,
  summary: (pageId: string) => ['page-access', 'summary', pageId] as const,
  policy: (pageId: string) => ['page-access', 'policy', pageId] as const,
  affected: (pageId: string) => ['page-access', 'affected', pageId] as const,
  operation: (operationId: string) => ['page-access', 'operation', operationId] as const,
};

/**
 * `use-user-page.ts`'s query families (profile / bookmarks / pages, each
 * with a shared `*All` root plus `*Detail`/`*Infinite` leaves).
 * `isBookmarksQuery`/`isPagesQuery` centralize the positional predicate used by
 * `invalidateQueries({ predicate })` call sites that must refresh every
 * user's bookmark/page list regardless of username (an exact-key
 * `invalidateQueries({ queryKey })` can't express "any username" because
 * react-query only matches a prefix, not a wildcard in the middle of the
 * array) — see `use-page-mutations.ts` (`useDeletePage`/
 * `useRevertDeletedPage`) and `use-bookmark.ts` (`useToggleBookmark`).
 */
export const userPageKeys = {
  profile: (username: string) => ['user', username] as const,
  bookmarksAll: (username: string) => ['user', username, 'bookmarks'] as const,
  bookmarksDetail: (username: string, params: PaginationRequest) => ['user', username, 'bookmarks', params] as const,
  bookmarksInfinite: (username: string, limit: number) => ['user', username, 'bookmarks', 'infinite', limit] as const,
  pagesAll: (username: string) => ['user', username, 'pages'] as const,
  pagesDetail: (username: string, params: PaginationRequest) => ['user', username, 'pages', params] as const,
  pagesInfinite: (username: string, limit: number) => ['user', username, 'pages', 'infinite', limit] as const,
  // `subpages` — the path-rooted `/user/<username>/*` listing (`GET
  // /user/{username}/subpages`), distinct from the creator-rooted `pages`
  // family above. Same `{ all, detail, infinite, isXQuery }` shape.
  subpagesAll: (username: string) => ['user', username, 'subpages'] as const,
  subpagesDetail: (username: string, params: PaginationRequest) => ['user', username, 'subpages', params] as const,
  subpagesInfinite: (username: string, limit: number) => ['user', username, 'subpages', 'infinite', limit] as const,
  isBookmarksQuery: (queryKey: readonly unknown[]): boolean => queryKey[0] === 'user' && queryKey[2] === 'bookmarks',
  isPagesQuery: (queryKey: readonly unknown[]): boolean => queryKey[0] === 'user' && queryKey[2] === 'pages',
  isSubpagesQuery: (queryKey: readonly unknown[]): boolean => queryKey[0] === 'user' && queryKey[2] === 'subpages',
};

/**
 * Invalidate every mounted Subpages tab (`/user/<username>/subpages`) query
 * regardless of username. Shared by every mutation that can change a page's
 * `/user/<username>/` namespace membership or visibility — draft
 * create/cancel, grant change, delete, restore, rename / rename-subtree —
 * see `use-page-mutations.ts` and `use-drafts.ts`.
 */
export function invalidateUserSubpagesQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ predicate: (query) => userPageKeys.isSubpagesQuery(query.queryKey) });
}
