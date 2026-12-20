import type { BookmarkListMetadata } from 'src/repository/bookmark-repository';
import type { PageListRowSource, PageListWindow } from 'src/repository/page-repository';

export type LegacyProfileBookmarkRow = BookmarkListMetadata & Readonly<{ page: PageListRowSource }>;

/**
 * A stand-in until the bookmark list has a repository of its own: the newest `window` of `ownerId`'s stored
 * bookmarks, each with the Page `actorId` may read. A bookmark whose Page is missing or unreadable is left out
 * without making room for another.
 */
export type LegacyProfileBookmarkReader = (
  input: Readonly<{ ownerId: string; actorId: string; window: PageListWindow }>,
) => Promise<readonly LegacyProfileBookmarkRow[]>;
