// Apart from the feed schemas so that a screen can take the caps without loading them.

/** Caps of the read-state routes: how many unread pages a count or "mark all read" handles, and how far it looks. */
export const FEED_READ_LIMITS = {
  maxCount: 100,
  scanLimit: 500,
  maxPageIdsPerRequest: 100,
  maxCountsFeeds: 100,
} as const;
