import type { FeedItem, FeedUnreadCount, FeedUnreadCountsResponse } from '@crowi/api-contract';

export type FeedReaderFilter = 'unread' | 'all';

export interface FeedCount {
  count: number;
  /** The count is a lower bound. */
  truncated: boolean;
}

/** Known to have nothing unread, as opposed to unknown or a lower bound of zero. */
export const isExactZero = (value: FeedCount | null | undefined) => !!value && value.count === 0 && !value.truncated;

/** `null` means a truncated count of zero, which the caller marks with `feeds.unread.partial` instead of a number. */
export function formatUnreadCount(count: number, truncated: boolean): string | null {
  if (truncated && count === 0) return null;
  if (count > 99) return '99+';
  return truncated ? `${count}+` : String(count);
}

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

export function readerHref(id: string, { page, filter }: { page?: string | null; filter?: FeedReaderFilter } = {}): string {
  const query = new URLSearchParams();
  if (page) query.set('page', page);
  if (filter === 'all') query.set('filter', 'all');
  const search = query.toString();
  return `/_feeds/${id}${search ? `?${search}` : ''}`;
}

/** A feed known to have nothing unread opens on all its pages. */
export function feedEntryHref(id: string, entry: Pick<FeedUnreadCount, 'count' | 'truncated'> | undefined): string {
  return readerHref(id, { filter: isExactZero(entry) ? 'all' : 'unread' });
}
