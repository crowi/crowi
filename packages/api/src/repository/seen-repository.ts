export type SeenRepository = Readonly<{
  /** Every user who has seen the page (no upper bound), as ids in ascending row order. Inactive or deleted users are still listed. */
  listUserIdsByPageId: (pageId: string) => Promise<readonly string[]>;
  /** The number of users who have seen each page that has any; a page with none has no entry. */
  countByPageIds: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, number>>;
}>;
