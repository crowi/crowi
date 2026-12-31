// @vitest-environment node
import * as m from '@paraglide/messages.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { formatDate, formatDateTime, formatDistanceToNow, formatHistoryDate } from './date-utils';
import { formatDayHeading } from './day-heading';

afterEach(() => {
  vi.useRealTimers();
});

describe('formatHistoryDate', () => {
  it('shows the time for an entry earlier on the same calendar day', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-26T12:30:00.000Z'));

    expect(formatHistoryDate('2026-08-26T12:09:00.000Z')).toBe('12:09');
  });

  it('shows the date for an entry just across the previous calendar-day boundary', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-26T00:01:00.000Z'));

    expect(formatHistoryDate('2026-08-25T23:59:00.000Z')).toBe('8月25日');
  });

  it('includes the year for an entry outside the current year', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-26T12:30:00.000Z'));

    expect(formatHistoryDate('2025-07-25T12:09:00.000Z')).toBe('2025年7月25日');
  });
});

describe('formatDistanceToNow', () => {
  const now = new Date('2026-08-26T12:00:00.000Z');
  const daysAgo = (days: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    return formatDistanceToNow(new Date(now.getTime() - days * 86_400_000).toISOString());
  };

  it.each([
    [28, () => m['notifications.relative_weeks']({ count: 4 })],
    [29, () => m['notifications.relative_weeks']({ count: 4 })],
    [30, () => m['notifications.relative_months']({ count: 1 })],
    [360, () => m['notifications.relative_months']({ count: 12 })],
    [364, () => m['notifications.relative_months']({ count: 12 })],
    [365, () => m['notifications.relative_years']({ count: 1 })],
  ])('never counts zero of a unit, %i days ago', (days, expected) => {
    expect(daysAgo(days)).toBe(expected());
  });
});

describe('formatDate / formatDateTime', () => {
  it('writes the date in the Japanese form on a Japanese screen', () => {
    expect(formatDate('2026-08-25T12:09:00.000Z')).toBe('2026年8月25日');
    expect(formatDateTime('2026-08-25T12:09:00.000Z')).toBe('2026年8月25日 12:09');
  });
});

describe('formatDayHeading', () => {
  // Local-time constructors: the headings are cut at the reader's own midnight.
  const at = (...parts: [number, number, number, number?, number?]) => new Date(...parts);
  const heading = (date: Date, now: Date) => formatDayHeading(date.toISOString(), now);

  it('names today and yesterday by calendar day, not by elapsed hours', () => {
    const now = at(2026, 11, 25, 0, 1);

    expect(heading(at(2026, 11, 25, 0, 0), now)).toBe('今日');
    expect(heading(at(2026, 11, 24, 23, 59), now)).toBe('昨日');
    expect(heading(at(2026, 11, 24, 0, 0), now)).toBe('昨日');
    expect(heading(at(2026, 11, 23, 23, 59), now)).toBe('12月23日');
  });

  it('adds the year outside the current one, while yesterday stays yesterday across New Year', () => {
    const now = at(2027, 0, 1, 9);

    expect(heading(at(2026, 11, 31, 23), now)).toBe('昨日');
    expect(heading(at(2026, 11, 22, 12), now)).toBe('2026年12月22日');
  });
});
