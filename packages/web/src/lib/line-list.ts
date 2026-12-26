/**
 * A textarea holding one entry per line, as the `string[]` the API takes. The
 * server also trims entries and drops empty ones; doing it here lets a form
 * tell a real change from a change of whitespace.
 */
export const parseLineList = (raw: string): string[] =>
  raw
    .split(/\r\n|\r|\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

export const formatLineList = (list: string[]): string => list.join('\n');

export const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index]);
