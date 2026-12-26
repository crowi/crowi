/** `rowPresent`: the upsert returned a row at all; `inserted`: this call is the one that added it. They are independent. */
export type SeenAddOutcome = Readonly<{ inserted: boolean; rowPresent: boolean }>;

export type SeenRepository = Readonly<{
  /** Every user who has seen the page (no upper bound), as ids in ascending row order. Inactive or deleted users are still listed. */
  listUserIdsByPageId: (pageId: string) => Promise<readonly string[]>;
  /** The number of users who have seen each page that has any; a page with none has no entry. */
  countByPageIds: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  /** Records the actor's view of the page atomically; a repeat adds nothing and keeps the first time. */
  add: (pageId: string, actorId: string) => Promise<SeenAddOutcome>;
  /** Removes every view row of the page. */
  removeByPageId: (pageId: string) => Promise<void>;
  /** The same list as `listUserIdsByPageId`, read from the primary so a view this request just recorded is included. */
  listUserIdsAfterWrite: (pageId: string) => Promise<readonly string[]>;
}>;
