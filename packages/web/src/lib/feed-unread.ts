// The sidebar loads this file on every page; the counts only the feed screens work out are in `feed-unread-counts.ts`.
import type { FeedUnreadCount } from '@crowi/api-contract';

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
