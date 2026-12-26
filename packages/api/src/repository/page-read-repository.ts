/** A reader's stored state of one Page. `lastReadRevisionId` and `readAt` are both null on a row marked unread. */
export type PageReadRow = Readonly<{ pageId: string; lastReadRevisionId: string | null; readAt: Date | null }>;

export type PageReadStateInput = Readonly<{ userId: string; pageId: string; lastReadRevisionId: string | null; readAt: Date | null }>;

/** Read state only: it reads no Page, and authorization is the caller's job. */
export type PageReadRepository = Readonly<{
  /** The rows the user has for these Pages, keyed by Page id; a Page without a row has no entry. */
  findByUserAndPageIds: (userId: string, pageIds: readonly string[]) => Promise<ReadonlyMap<string, PageReadRow>>;
  /** Writes the state and returns the row as it was before the write, or null when there was none. */
  setReadState: (input: PageReadStateInput) => Promise<PageReadRow | null>;
  /** Writes many states of one user. */
  setReadStates: (input: Readonly<{ userId: string; rows: readonly Omit<PageReadStateInput, 'userId'>[] }>) => Promise<void>;
  /** The user's baseline, written as `baselineAt` when there is none yet. Concurrent first calls get one value. */
  findOrCreateBaseline: (input: Readonly<{ userId: string; baselineAt: Date }>) => Promise<Date>;
  /** Removes every user's row of the Page. */
  removeByPageId: (pageId: string) => Promise<void>;
}>;
