export type LikeRow = Readonly<{ userId: string; createdAt: Date | null }>;

/** `rowPresent`: the upsert returned a row at all; `inserted`: this call is the one that added it. They are independent. */
export type LikeAddOutcome = Readonly<{ inserted: boolean; rowPresent: boolean }>;

export type LikeRepository = Readonly<{
  /** Adds the actor's like of the page atomically; a repeat adds nothing. */
  add: (pageId: string, actorId: string) => Promise<LikeAddOutcome>;
  /** Removes the actor's like of the page. */
  remove: (pageId: string, actorId: string) => Promise<Readonly<{ removed: boolean }>>;
  /** Whether the actor's like row exists, read from the primary. */
  existsByPageAndUser: (pageId: string, actorId: string) => Promise<boolean>;
  /** Every like of the page in no defined order; a row without a timestamp has `createdAt: null`. */
  listByPageId: (pageId: string) => Promise<readonly LikeRow[]>;
  /** The number of likes of each page that has any; a page with none has no entry. */
  countByPageIds: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  /** How many likes `userId` has given to a Page that still exists (a like left behind by a deleted Page is not counted). */
  countByUserId: (userId: string) => Promise<number>;
  /** The ids among `pageIds` that `actorId` has liked. */
  findLikedPageIds: (pageIds: readonly string[], actorId: string) => Promise<ReadonlySet<string>>;
}>;
