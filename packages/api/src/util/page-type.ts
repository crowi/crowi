import type { SearchPageType } from '@crowi/api-contract';

/** The same classification the search drivers use for their type filter. Not `Page.isPortal()`, which keeps `/user/alice/` as a portal. */
export type FeedPageType = SearchPageType;

export type PageTypePathPredicate =
  | Readonly<{ kind: 'path-prefix'; prefix: string }>
  | Readonly<{ kind: 'path-not-prefix'; prefix: string }>
  | Readonly<{ kind: 'path-suffix'; suffix: string }>
  | Readonly<{ kind: 'path-not-suffix'; suffix: string }>;
/** A conjunction: a path is of the type when every predicate holds. */
export type PageTypePathFilter = readonly PageTypePathPredicate[];

const USER_PREFIX = '/user/';

export const pageTypeOfPath = (path: string): FeedPageType => {
  if (path.startsWith(USER_PREFIX)) return 'user';
  return path.endsWith('/') ? 'portal' : 'public';
};

export const pageTypeFilter = (type: FeedPageType): PageTypePathFilter => {
  switch (type) {
    case 'user':
      return [{ kind: 'path-prefix', prefix: USER_PREFIX }];
    case 'portal':
      return [
        { kind: 'path-suffix', suffix: '/' },
        { kind: 'path-not-prefix', prefix: USER_PREFIX },
      ];
    case 'public':
      return [
        { kind: 'path-not-suffix', suffix: '/' },
        { kind: 'path-not-prefix', prefix: USER_PREFIX },
      ];
  }
};
