export type WatcherRepository = Readonly<{
  /** True only when the user's own row for that page has status WATCH. */
  isWatching: (input: Readonly<{ pageId: string; userId: string }>) => Promise<boolean>;
  /** Stores the user's own choice for the page: WATCH when `watching`, otherwise IGNORE. */
  setWatching: (input: Readonly<{ pageId: string; userId: string; watching: boolean }>) => Promise<void>;
}>;
