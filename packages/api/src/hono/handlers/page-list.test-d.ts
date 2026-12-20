import type { ListPagesResponse } from '@crowi/api-contract';

import type { PageRepository } from 'src/repository/page-repository';
import type { ListPagesByPath, PathListResult } from 'src/service/page-list';
import type { Pagination } from 'src/util/pagination';

import type { handlePageList, toPageListResponse } from './page-list';

// Compile-only checks: nothing here runs. `@ts-expect-error` lines must keep failing to compile.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

// A listed row answers its access (a value or null), never an absent field.
type ResponseRow = ListPagesResponse['pages'][number];
assertType<Equal<ResponseRow['access'], NonNullable<ResponseRow['access']> | null>>();
// The portal and the content page state their access too.
type ResponsePortal = NonNullable<ListPagesResponse['portalPage']>;
assertType<Equal<'access' extends keyof ResponsePortal ? true : false, true>>();

// The service result converts to the public response, and the helpers keep their shapes.
declare const result: PathListResult;
declare const toResponse: typeof toPageListResponse;
export const response: ListPagesResponse = toResponse(result, undefined, (_version, ast) => ast as never);
assertType<Equal<ReturnType<typeof handlePageList>, Promise<ListPagesResponse>>>();

// A row of the result carries its access: it cannot be left out.
type ResultRow = PathListResult['rows'][number];
export const withoutAccess: ResultRow = {
  row: { id: 'a', path: '/a', creator: null, lastUpdateUser: null },
  relations: { likerCount: 0, seenUsersCount: 0, isLiked: false },
  // @ts-expect-error access is required, null or a value
  access: undefined,
};

// The pager is the shared arithmetic's shape in the result and in the response.
assertType<Equal<PathListResult['pager'], Pagination>>();
export const publicPager: ListPagesResponse['pager'] = {} as Pagination;

// The repository port takes a scope and options, never a Mongo filter.
declare const repository: PageRepository;
declare const scope: Parameters<PageRepository['listByPath']>[1];
const sorted = { limit: 1, offset: 0, sort: 'path', order: 'asc', excludeIds: [] } as const;
void repository.listByPath('/a/', scope, sorted);
// @ts-expect-error a Mongo filter is not a list scope
void repository.listByPath('/a/', { path: { $regex: '^/a' } }, sorted);
// @ts-expect-error a sort the contract does not know
void repository.listByPath('/a/', scope, { ...sorted, sort: 'title' });
// @ts-expect-error the direction is asc or desc, not a Mongo number
void repository.listReadable(undefined, scope, { ...sorted, order: -1 });
// @ts-expect-error exclusions are ids, not ObjectId filters
void repository.listReadable(undefined, scope, { ...sorted, excludeIds: [{ $in: [] }] });

// The service takes an input that names a selection of a path list, never a creator.
declare const list: ListPagesByPath;
void list({
  actorId: 'a',
  credential: { kind: 'web', scopes: new Set() },
  // @ts-expect-error a creator listing is not a path list selection
  selection: { kind: 'creator', userId: 'u', lifecycle: 'live', isTrashPath: false },
  window: { limit: 1, offset: 0, sort: 'path', order: 'asc' },
});
