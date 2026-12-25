// @vitest-environment node
import * as m from '@paraglide/messages.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { formatDate, formatDateTime, formatDistanceToNow, formatHistoryDate } from './date-utils';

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
