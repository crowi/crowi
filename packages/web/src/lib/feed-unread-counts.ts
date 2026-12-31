import type { FeedItem, FeedUnreadCountsResponse } from '@crowi/api-contract';
import type { FeedCount } from './feed-unread';

/** The total over every feed; a feed left out of the response makes it a lower bound. */
export function sumUnreadCounts(response: FeedUnreadCountsResponse): FeedCount {
  return {
    count: response.counts.reduce((total, entry) => total + entry.count, 0),
    truncated: response.truncated || response.counts.some((entry) => entry.truncated),
  };
}

/** One feed's count: its entry, a lower bound of zero when the response left feeds out, or unknown (`null`). */
export function feedCountOf(response: FeedUnreadCountsResponse | undefined, feedId: string): FeedCount | null {
  if (!response) return null;
  const entry = response.counts.find((candidate) => candidate.feedId === feedId);
  if (entry) return { count: entry.count, truncated: entry.truncated };
  return response.truncated ? { count: 0, truncated: true } : null;
}

/**
 * Following `nextCursor` of the unread listing reaches past the window the count covers, so with an exact count the
 * server's rows stop at that many unread ones.
 */
export function limitUnreadRows<T extends Pick<FeedItem, 'read'>>(rows: T[], count: FeedCount | null, hasNextPage: boolean) {
  if (!count || count.truncated) return { rows, hasNextPage, cutOff: false };
  const unread = rows.filter((row) => row.read?.unread === true);
  const reached = unread.length >= count.count;
  return { rows: unread.slice(0, count.count), hasNextPage: reached ? false : hasNextPage, cutOff: reached && hasNextPage };
}
