import { type FeedPageType, type PageTypePathFilter, pageTypeFilter, pageTypeOfPath } from './page-type';

const matches = (path: string, filter: PageTypePathFilter): boolean =>
  filter.every((predicate) => {
    switch (predicate.kind) {
      case 'path-prefix':
        return path.startsWith(predicate.prefix);
      case 'path-not-prefix':
        return !path.startsWith(predicate.prefix);
      case 'path-suffix':
        return path.endsWith(predicate.suffix);
      case 'path-not-suffix':
        return !path.endsWith(predicate.suffix);
    }
  });

const EXPECTED: [string, FeedPageType][] = [
  ['/', 'portal'],
  ['/a/', 'portal'],
  ['/a', 'public'],
  ['/user/alice/', 'user'],
  ['/user/alice', 'user'],
  ['/user/', 'user'],
  ['/user', 'public'],
  ['/team/user/x', 'public'],
];

describe('page type', () => {
  it.each(EXPECTED)('classifies %s as %s', (path, type) => {
    expect(pageTypeOfPath(path)).toBe(type);
  });

  it.each(EXPECTED)('the filter of each type agrees for %s', (path, type) => {
    for (const candidate of ['portal', 'public', 'user'] as const) {
      expect(matches(path, pageTypeFilter(candidate))).toBe(candidate === type);
    }
  });
});
