import {
  FEED_DELIVERY_UPDATE_WINDOW_MS,
  type FeedScheduleSettings,
  isValidTimeZone,
  resolveLocalInstant,
  scheduleHashOf,
  scheduleHashOfSlotKey,
  slackDueSlot,
} from './feed-delivery-schedule';
import { FEED_DELIVERY_RETENTION_DAYS } from './feed-delivery-constants';

const settings = (extra: Partial<FeedScheduleSettings> = {}): FeedScheduleSettings => ({
  timing: 'daily',
  timeOfDay: '09:00',
  timeZone: 'Asia/Tokyo',
  enabledAt: new Date('2026-01-01T00:00:00Z'),
  scheduleChangedAt: null,
  ...extra,
});

const at = (iso: string) => new Date(iso);

describe('slot keys', () => {
  it('are <timing>:<bucket>:<sh> and change with the schedule', () => {
    const now = at('2026-03-11T05:00:00Z'); // Wednesday 14:00 in Tokyo
    const daily = slackDueSlot(settings(), now);
    expect(daily?.key).toMatch(/^daily:2026-03-11:[0-9a-f]{8}$/);
    expect(slackDueSlot(settings({ timing: 'weekly' }), now)?.key).toMatch(/^weekly:2026-W11:[0-9a-f]{8}$/);
    expect(slackDueSlot(settings({ timing: 'on_update' }), now)?.key).toMatch(
      new RegExp(`^on_update:${Math.floor(now.getTime() / FEED_DELIVERY_UPDATE_WINDOW_MS)}:[0-9a-f]{8}$`),
    );
    const base = scheduleHashOf(settings());
    expect(scheduleHashOfSlotKey(daily?.key as string)).toBe(base);
    for (const changed of [{ timing: 'weekly' as const }, { timeOfDay: '10:00' }, { timeZone: 'UTC' }]) {
      expect(scheduleHashOf(settings(changed))).not.toBe(base);
    }
  });
});

describe('wall clock times', () => {
  it('sends 09:00 in Tokyo at 00:00Z and weekly on Monday', () => {
    expect(slackDueSlot(settings(), at('2026-03-11T05:00:00Z'))?.at).toEqual(at('2026-03-11T00:00:00Z'));
    expect(slackDueSlot(settings(), at('2026-03-10T23:59:59Z'))?.at).toEqual(at('2026-03-10T00:00:00Z'));
    expect(slackDueSlot(settings({ timing: 'weekly' }), at('2026-03-11T05:00:00Z'))?.at).toEqual(at('2026-03-09T00:00:00Z'));
    expect(slackDueSlot(settings({ timing: 'weekly' }), at('2026-03-08T23:00:00Z'))?.at).toEqual(at('2026-03-02T00:00:00Z'));
  });

  it('jumps over a missing time and takes the earlier of a repeated one, one slot a day', () => {
    const zone = 'America/New_York';
    // 2026-03-08 02:00 -> 03:00
    expect(resolveLocalInstant(zone, { year: 2026, month: 3, day: 8 }, { hour: 2, minute: 30 })).toEqual(at('2026-03-08T07:00:00Z'));
    // 2026-11-01 01:30 happens twice; the EDT one comes first
    expect(resolveLocalInstant(zone, { year: 2026, month: 11, day: 1 }, { hour: 1, minute: 30 })).toEqual(at('2026-11-01T05:30:00Z'));
    expect(resolveLocalInstant(zone, { year: 2026, month: 3, day: 10 }, { hour: 9, minute: 7 })).toEqual(at('2026-03-10T13:07:00Z'));
    const repeated = settings({ timeZone: zone, timeOfDay: '01:30' });
    const keys = [at('2026-11-01T05:30:00Z'), at('2026-11-01T06:30:00Z')].map((now) => slackDueSlot(repeated, now)?.key);
    expect(new Set(keys).size).toBe(1);
  });

  it('keeps a slot due for less than the time its row is retained', () => {
    const weekly = settings({ timing: 'weekly', timeZone: 'America/New_York' });
    const first = slackDueSlot(weekly, at('2026-10-27T00:00:00Z'));
    const next = slackDueSlot(weekly, at('2026-11-03T00:00:00Z'));
    expect(first?.key).not.toBe(next?.key);
    const due = (next?.at.getTime() as number) - (first?.at.getTime() as number);
    expect(due).toBe(7 * 86_400_000 + 3_600_000);
    expect(due).toBeLessThan(FEED_DELIVERY_RETENTION_DAYS * 86_400_000);
  });

  it('knows IANA zones', () => {
    expect(isValidTimeZone('Europe/Paris')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('schedule floor', () => {
  const now = at('2026-03-11T01:00:00Z'); // 10:00 in Tokyo

  it('sends nothing scheduled before the notification was turned on', () => {
    const enabled = at('2026-03-10T23:00:00Z'); // 08:00
    expect(slackDueSlot(settings({ enabledAt: enabled }), at('2026-03-10T23:30:00Z'))).toBeNull();
    expect(slackDueSlot(settings({ enabledAt: enabled }), now)?.at).toEqual(at('2026-03-11T00:00:00Z'));
  });

  it.each([
    { timeOfDay: '23:00' },
    { timeOfDay: '08:00' },
    { timing: 'weekly' as const },
    { timeZone: 'UTC' },
    {},
  ])('sends nothing right after a change or a resume (%j)', (change) => {
    const changed = settings({ enabledAt: at('2026-03-04T00:00:00Z'), scheduleChangedAt: now, ...change });
    expect(slackDueSlot(changed, at('2026-03-11T01:00:30Z'))).toBeNull();
    expect(slackDueSlot(changed, at('2026-03-20T01:00:00Z'))).not.toBeNull();
  });

  it('waits for the next window after a change inside one', () => {
    const changed = settings({ timing: 'on_update', scheduleChangedAt: at('2026-03-11T01:01:00Z') });
    expect(slackDueSlot(changed, at('2026-03-11T01:02:00Z'))).toBeNull();
    expect(slackDueSlot(changed, at('2026-03-11T01:05:00Z'))).not.toBeNull();
  });
});
