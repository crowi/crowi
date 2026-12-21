export type PageLikeActivityRow = Readonly<{ userId: string; createdAt: Date | null }>;

/**
 * A saved or found Activity. Only the repository that returned one can read it again; a value built by hand carries no
 * Activity and is refused at run time.
 */
export type ActivityReference = Readonly<{ id: string }>;

export type ActivityRepository = Readonly<{
  /** The page's like activities of the given users in no defined order; a missing or falsy `createdAt` is `null`. */
  listPageLikeTimestamps: (pageId: string, userIds: readonly string[]) => Promise<readonly PageLikeActivityRow[]>;
  /** Saves the actor's LIKE of the page. Starting its notifications is left to the caller. */
  savePageLike: (pageId: string, actorId: string) => Promise<ActivityReference>;
  /** Saves the actor's COMMENT activity for the comment on the page. Starting its notifications is left to the caller. */
  savePageComment: (pageId: string, actorId: string, commentId: string) => Promise<ActivityReference>;
  /** Every LIKE of the page by the actor whose target is the page's id, on the connection's default read preference. */
  findPageLikes: (pageId: string, actorId: string) => Promise<readonly ActivityReference[]>;
  /** Deletes exactly `activities`, which `findPageLikes` returned for this page and actor. */
  deletePageLikes: (pageId: string, actorId: string, activities: readonly ActivityReference[]) => Promise<void>;
}>;
