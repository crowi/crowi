import type { FeedUnreadCountsResponse } from '@crowi/api-contract';
import { describe, expect, it } from 'vitest';
import { feedEntryHref, formatUnreadCount, readerHref } from './feed-unread';
import { feedCountOf, limitUnreadRows, sumUnreadCounts } from './feed-unread-counts';

const response = (counts: FeedUnreadCountsResponse['counts'], truncated = false): FeedUnreadCountsResponse => ({ counts, truncated });
const entry = (count: number, truncated = false, feedId = 'f1') => ({ feedId, count, truncated });

describe('formatUnreadCount', () => {
  it.each([
    [0, false, '0'],
    [3, true, '3+'],
    [99, false, '99'],
    [100, false, '99+'],
    [100, true, '99+'],
    [0, true, null],
  ])('shows %i (truncated: %s) as %s', (count, truncated, text) => {
    expect(formatUnreadCount(count, truncated)).toBe(text);
  });
});

describe('counts', () => {
  it('adds up the feeds and carries truncation from the response or from any feed', () => {
    expect(sumUnreadCounts(response([entry(2), entry(3, false, 'f2')]))).toEqual({ count: 5, truncated: false });
    expect(sumUnreadCounts(response([entry(2), entry(1, true, 'f2')]))).toEqual({ count: 3, truncated: true });
    const partial = sumUnreadCounts(response([entry(0)], true));
    expect(partial).toEqual({ count: 0, truncated: true });
    expect(formatUnreadCount(partial.count, partial.truncated)).toBeNull();
  });

  it('gives one feed its entry, a lower bound when feeds were left out, or nothing', () => {
    expect(feedCountOf(response([entry(2)]), 'f1')).toEqual({ count: 2, truncated: false });
    expect(feedCountOf(response([entry(2)], true), 'other')).toEqual({ count: 0, truncated: true });
    expect(feedCountOf(response([entry(2)]), 'other')).toBeNull();
    expect(feedCountOf(undefined, 'f1')).toBeNull();
  });
});

describe('limitUnreadRows', () => {
  const row = (id: number, unread = true) => ({ id, read: { unread, lastReadRevisionId: null, readAt: null } });

  it('cuts at the exact count, not counting read rows, and ends the list there', () => {
    const rows = [row(1), row(2, false), row(3), row(4)];

    expect(limitUnreadRows(rows, { count: 2, truncated: false }, true)).toEqual({ rows: [rows[0], rows[2]], hasNextPage: false, cutOff: true });
    expect(limitUnreadRows(rows, { count: 5, truncated: false }, true)).toEqual({ rows: [rows[0], rows[2], rows[3]], hasNextPage: true, cutOff: false });
    expect(limitUnreadRows(rows, { count: 0, truncated: false }, false)).toEqual({ rows: [], hasNextPage: false, cutOff: false });
  });

  it.each([null, { count: 1, truncated: true }])('leaves the server rows alone when the count is %j', (count) => {
    const rows = [row(1), row(2, false)];

    expect(limitUnreadRows(rows, count, true)).toEqual({ rows, hasNextPage: true, cutOff: false });
  });
});

describe('reader links', () => {
  it('holds the open page and the filter in the query', () => {
    expect(readerHref('f1')).toBe('/_feeds/f1');
    expect(readerHref('f1', { page: 'p1', filter: 'all' })).toBe('/_feeds/f1?page=p1&filter=all');
    expect(readerHref('f1', { page: null, filter: 'unread' })).toBe('/_feeds/f1');
  });

  it('opens on all pages only when the feed is known to have nothing unread', () => {
    expect(feedEntryHref('f1', entry(0))).toBe('/_feeds/f1?filter=all');
    for (const unknown of [undefined, entry(0, true), entry(1)]) expect(feedEntryHref('f1', unknown)).toBe('/_feeds/f1');
  });
});
