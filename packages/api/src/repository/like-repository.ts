export type LikeRow = Readonly<{ userId: string; createdAt: Date | null }>;

export type LikeRepository = Readonly<{
  /** Every like of the page in no defined order; a row without a timestamp has `createdAt: null`. */
  listByPageId: (pageId: string) => Promise<readonly LikeRow[]>;
  /** The number of likes of each page that has any; a page with none has no entry. */
  countByPageIds: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  /** How many likes `userId` has given to a Page that still exists (a like left behind by a deleted Page is not counted). */
  countByUserId: (userId: string) => Promise<number>;
  /** The ids among `pageIds` that `actorId` has liked. */
  findLikedPageIds: (pageIds: readonly string[], actorId: string) => Promise<ReadonlySet<string>>;
}>;
