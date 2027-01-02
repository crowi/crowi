import { dateLocale, formatDate } from './date-utils';

/** The heading over one local day's entries: today, yesterday, else the date, with the year only when it is not this one. */
export function formatDayHeading(dateString: string, now = new Date()): string {
  const date = new Date(dateString);
  const daysBefore = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).toDateString();
  const relative = [0, 1].find((days) => date.toDateString() === daysBefore(days));
  if (relative !== undefined) {
    const label = new Intl.RelativeTimeFormat(dateLocale(), { numeric: 'auto' }).format(-relative, 'day');
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  return formatDate(dateString, date.getFullYear() === now.getFullYear() ? { year: undefined } : {});
}
