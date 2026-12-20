export type PageLikeActivityRow = Readonly<{ userId: string; createdAt: Date | null }>;

export type ActivityRepository = Readonly<{
  /** The page's like activities of the given users in no defined order; a missing or falsy `createdAt` is `null`. */
  listPageLikeTimestamps: (pageId: string, userIds: readonly string[]) => Promise<readonly PageLikeActivityRow[]>;
}>;
