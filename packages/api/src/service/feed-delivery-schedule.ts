/** When a feed's digest is due. Wall-clock times are resolved in the feed's IANA time zone; no I/O. */
import type { FeedNotificationTiming } from '@crowi/api-contract';
import { createHash } from 'node:crypto';

export const FEED_DELIVERY_UPDATE_WINDOW_MS = 300_000;

export type CivilDate = Readonly<{ year: number; month: number; day: number }>;
export type TimeOfDay = Readonly<{ hour: number; minute: number }>;
export type FeedSchedule = Readonly<{ timing: FeedNotificationTiming; timeOfDay: string; timeZone: string }>;
export type FeedScheduleSettings = FeedSchedule & Readonly<{ enabledAt: Date | null; scheduleChangedAt: Date | null }>;
export type FeedDueSlot = Readonly<{ key: string; at: Date }>;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const parseTimeOfDay = (value: string): TimeOfDay => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error('timeOfDay must be HH:MM');
  return { hour: Number(match[1]), minute: Number(match[2]) };
};

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterOf = (timeZone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
};

export const isValidTimeZone = (timeZone: string): boolean => {
  try {
    formatterOf(timeZone);
    return true;
  } catch {
    return false;
  }
};

/** The wall clock of `instant` in `timeZone`, written as if it were UTC. */
const wallClockMs = (timeZone: string, instant: number): number => {
  const parts: Record<string, number> = {};
  for (const { type, value } of formatterOf(timeZone).formatToParts(instant)) parts[type] = Number(value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
};

export const localDateOf = (instant: Date, timeZone: string): CivilDate => {
  const wall = new Date(wallClockMs(timeZone, instant.getTime()));
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() };
};

const civilMs = ({ year, month, day }: CivilDate): number => Date.UTC(year, month - 1, day);
const civilOf = (ms: number): CivilDate => {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
};
const addDays = (date: CivilDate, days: number): CivilDate => civilOf(civilMs(date) + days * DAY_MS);
const ymd = (date: CivilDate): string => new Date(civilMs(date)).toISOString().slice(0, 10);

/**
 * The instant the wall clock of `timeZone` reads `time` on `date`: the earlier one when it reads it twice, and the
 * moment the clock jumps past it when it never does.
 */
export const resolveLocalInstant = (timeZone: string, date: CivilDate, time: TimeOfDay): Date => {
  const wanted = civilMs(date) + (time.hour * 60 + time.minute) * MINUTE_MS;
  const offsets = [-2, 0, 2].map((days) => {
    const probe = wanted + days * DAY_MS;
    return wallClockMs(timeZone, probe) - probe;
  });
  const matches = offsets.map((offset) => wanted - offset).filter((candidate) => wallClockMs(timeZone, candidate) === wanted);
  if (matches.length > 0) return new Date(Math.min(...matches));
  let instant = wanted - Math.max(...offsets);
  while (wallClockMs(timeZone, instant) < wanted) instant += MINUTE_MS;
  return new Date(instant);
};

/** The Monday of the ISO week of `date`, and the week's `YYYY-Www` name. */
export const isoWeekOf = (date: CivilDate): Readonly<{ monday: CivilDate; name: string }> => {
  const weekday = (new Date(civilMs(date)).getUTCDay() + 6) % 7;
  const monday = addDays(date, -weekday);
  const thursday = addDays(monday, 3);
  const week = Math.floor((civilMs(thursday) - Date.UTC(thursday.year, 0, 1)) / (7 * DAY_MS)) + 1;
  return { monday, name: `${thursday.year}-W${String(week).padStart(2, '0')}` };
};

export const scheduleHashOf = ({ timing, timeOfDay, timeZone }: FeedSchedule): string =>
  createHash('sha256').update(`${timing}|${timeOfDay}|${timeZone}`).digest('hex').slice(0, 8);

export const scheduleHashOfSlotKey = (slotKey: string): string => slotKey.slice(slotKey.lastIndexOf(':') + 1);

export const slackSlotKeyOf = (timing: FeedNotificationTiming, bucket: string | number, hash: string): string => `${timing}:${bucket}:${hash}`;

export const crowiSlotKeyOf = (bucket: number): string => `crowi:on-update:${bucket}`;

/** The start of the window an `on_update` slot key names. */
export const onUpdateSlotStart = (slotKey: string): number => Number(slotKey.split(':')[1]) * FEED_DELIVERY_UPDATE_WINDOW_MS;

/** Nothing scheduled before this is sent: it lies before the notification was turned on or its schedule changed. */
export const scheduleFloorOf = ({ enabledAt, scheduleChangedAt }: Pick<FeedScheduleSettings, 'enabledAt' | 'scheduleChangedAt'>): number =>
  Math.max(enabledAt?.getTime() ?? 0, scheduleChangedAt?.getTime() ?? 0);

/** The latest slot at or before `now`, or null when there is none to send. */
export const slackDueSlot = (settings: FeedScheduleSettings, now: Date): FeedDueSlot | null => {
  if (settings.enabledAt === null) return null;
  const floor = scheduleFloorOf(settings);
  const hash = scheduleHashOf(settings);
  const { timing, timeZone } = settings;

  if (timing === 'on_update') {
    const bucket = Math.floor(now.getTime() / FEED_DELIVERY_UPDATE_WINDOW_MS);
    const at = bucket * FEED_DELIVERY_UPDATE_WINDOW_MS;
    // A window the schedule changed within is skipped; the next one is the first.
    if (now.getTime() < floor || at < floor) return null;
    return { key: slackSlotKeyOf(timing, bucket, hash), at: new Date(at) };
  }

  const time = parseTimeOfDay(settings.timeOfDay);
  let date = localDateOf(now, timeZone);
  if (timing === 'weekly') date = isoWeekOf(date).monday;
  let at = resolveLocalInstant(timeZone, date, time);
  if (at.getTime() > now.getTime()) {
    date = addDays(date, timing === 'weekly' ? -7 : -1);
    at = resolveLocalInstant(timeZone, date, time);
  }
  if (at.getTime() < floor) return null;
  return { key: slackSlotKeyOf(timing, timing === 'weekly' ? isoWeekOf(date).name : ymd(date), hash), at };
};
