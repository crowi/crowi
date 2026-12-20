export type SeenRepository = Readonly<{
  /** Every user who has seen the page (no upper bound), as ids in ascending row order. Inactive or deleted users are still listed. */
  listUserIdsByPageId: (pageId: string) => Promise<readonly string[]>;
}>;
