export type LikeRow = Readonly<{ userId: string; createdAt: Date | null }>;

export type LikeRepository = Readonly<{
  /** Every like of the page in no defined order; a row without a timestamp has `createdAt: null`. */
  listByPageId: (pageId: string) => Promise<readonly LikeRow[]>;
}>;
