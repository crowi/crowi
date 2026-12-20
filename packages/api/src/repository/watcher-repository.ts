export type WatcherRepository = Readonly<{
  /** True only when the user's own row for that page has status WATCH. */
  isWatching: (input: Readonly<{ pageId: string; userId: string }>) => Promise<boolean>;
}>;
