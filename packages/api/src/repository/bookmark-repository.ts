import type { PageListRowSource, PageListWindow } from 'src/repository/page-repository';
import type { NormalizedPageUserSource } from 'src/util/response-fields';

/** The user a stored bookmark names: a populated user as plain values, or the stored reference as a string. */
export type BookmarkUserReference = Readonly<{ kind: 'reference'; value: string }> | Readonly<{ kind: 'user'; user: NormalizedPageUserSource }>;

/** A stored bookmark without its Page, as plain values. */
export type BookmarkListMetadata = Readonly<{ id: string; user: BookmarkUserReference; createdAt: Date | null }>;

/** A stored bookmark whose Page exists, before any authorization: only what authorization needs. Identity matters: complete finds its record by this very object. */
export type BookmarkCandidate = Readonly<{ pageId: string }>;
export type BookmarkListRowSource = BookmarkListMetadata & Readonly<{ page: PageListRowSource }>;
export type BookmarkWindowInput = Readonly<{ ownerId: string; window: PageListWindow }>;

export type BookmarkRepository = Readonly<{
  /** How many bookmark rows `userId` saved, whether or not their Pages are still readable or present. */
  countByUserId: (userId: string) => Promise<number>;
  /**
   * The newest `window` of `ownerId`'s stored bookmarks whose Page exists, in stored order, as candidates to authorize.
   * A bookmark whose Page is missing is left out without making room for another.
   */
  locateWindowByUser: (input: BookmarkWindowInput) => Promise<readonly BookmarkCandidate[]>;
  /**
   * The rows of the candidates that were authorized and whose Page is public, in the order given. A candidate that was
   * not authorized is dropped; one this repository did not return throws.
   */
  completeReadable: (authorized: readonly BookmarkCandidate[]) => Promise<readonly BookmarkListRowSource[]>;
}>;
