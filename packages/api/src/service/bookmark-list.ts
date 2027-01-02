import type { BookmarkCandidate, BookmarkListMetadata, BookmarkListRowSource, BookmarkRepository } from 'src/repository/bookmark-repository';
import type { PageListWindow } from 'src/repository/page-repository';
import type { UserRepository } from 'src/repository/user-repository';
import type { PageCandidateReadAuthorizer } from 'src/service/page-candidate-read-authorizer';
import { type EnrichedPageListRow, enrichPageListRows, type PageListRelationDependencies } from 'src/service/page-list-relations';
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { type Pagination, pagerByTotal } from 'src/util/pagination';

export type EnrichedBookmarkRow = BookmarkListMetadata & Readonly<{ page: EnrichedPageListRow }>;
export type MyBookmarksInput = Readonly<{ actorId: string; window: PageListWindow }>;
export type UserBookmarksInput = MyBookmarksInput & Readonly<{ username: string }>;
export type BookmarkListResult = Readonly<{ rows: readonly EnrichedBookmarkRow[]; total: number; pager: Pagination }>;
export type UserBookmarkListResult = { kind: 'user-not-found' } | ({ kind: 'ok' } & BookmarkListResult);
export type ListMyBookmarks = (input: MyBookmarksInput) => Promise<BookmarkListResult>;
export type ListUserBookmarks = (input: UserBookmarksInput) => Promise<UserBookmarkListResult>;
export type BookmarkListServices = Readonly<{ listMyBookmarks: ListMyBookmarks; listUserBookmarks: ListUserBookmarks }>;

export type ReadableBookmarkDependencies = Readonly<{
  bookmarks: Pick<BookmarkRepository, 'locateWindowByUser' | 'completeReadable'>;
  bookmarkAuthorizer: PageCandidateReadAuthorizer<BookmarkCandidate>;
}>;

export type BookmarkListDependencies = PageListRelationDependencies &
  ReadableBookmarkDependencies &
  Readonly<{
    users: Pick<UserRepository, 'findByUsername'>;
    bookmarks: Pick<BookmarkRepository, 'countByUserId' | 'locateWindowByUser' | 'completeReadable'>;
  }>;

/**
 * The newest `window` of `ownerId`'s stored bookmarks whose Page `actorId` may read: locate, then authorize exactly the
 * candidates found, then complete the allowed ones. Nothing is authorized or completed for no candidates or no allowed
 * one, and a bookmark left out makes no room for another.
 */
export const readReadableBookmarks = async (
  deps: ReadableBookmarkDependencies,
  { ownerId, actorId, window }: Readonly<{ ownerId: string; actorId: string; window: PageListWindow }>,
): Promise<readonly BookmarkListRowSource[]> => {
  const candidates = await deps.bookmarks.locateWindowByUser({ ownerId, window });
  if (candidates.length === 0) return [];
  const allowed = await deps.bookmarkAuthorizer.authorizeCandidates(actorId, candidates);
  if (allowed.length === 0) return [];
  return deps.bookmarks.completeReadable(allowed);
};

/** Each bookmark gets its enriched Page by id (the last row wins for an id seen twice), never by position; one without an entry is left out. */
export const matchEnrichedBookmarks = (rows: readonly BookmarkListRowSource[], enriched: readonly EnrichedPageListRow[]): readonly EnrichedBookmarkRow[] => {
  const enrichedById = new Map(enriched.map((row) => [row.id, row]));
  return rows.flatMap(({ page, ...metadata }) => {
    const row = enrichedById.get(page.id);
    return row ? [{ ...metadata, page: row }] : [];
  });
};

export const createBookmarkListServices = (deps: BookmarkListDependencies): BookmarkListServices => {
  const list = async (ownerId: string, actorId: string, window: PageListWindow): Promise<BookmarkListResult> => {
    const [total, rows] = await Promise.all([deps.bookmarks.countByUserId(ownerId), readReadableBookmarks(deps, { ownerId, actorId, window })]);
    const enriched = await enrichPageListRows(
      deps,
      rows.map(({ page }) => page),
      actorId,
    );
    return { rows: matchEnrichedBookmarks(rows, enriched), total, pager: pagerByTotal({ ...window, total }) };
  };

  return {
    listMyBookmarks: ({ actorId, window }) => list(actorId, actorId, window),
    listUserBookmarks: async ({ actorId, username, window }) => {
      const target = await deps.users.findByUsername(username);
      if (!target || !isViewableUserStatus(target.status)) return { kind: 'user-not-found' };
      return { kind: 'ok', ...(await list(target.id, actorId, window)) };
    },
  };
};
