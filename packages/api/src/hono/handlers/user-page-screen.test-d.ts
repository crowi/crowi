import type { ListMyBookmarksResponse, ListPagesResponse, UserBookmarksResponse, UserPageResponse } from '@crowi/api-contract';
import type { Types } from 'mongoose';

import type { BookmarkCandidate, BookmarkListMetadata, BookmarkListRowSource, BookmarkRepository } from 'src/repository/bookmark-repository';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { CreatorPageListResult } from 'src/service/creator-page-list';
import type { BookmarkListResult, EnrichedBookmarkRow, ListMyBookmarks, ListUserBookmarks } from 'src/service/bookmark-list';
import type { PageCandidateReadAuthorizer } from 'src/service/page-candidate-read-authorizer';
import type { UserPageResult } from 'src/service/user-page';

import type { CreatorPageListHttpResult } from './page-list';
import type { UserBookmarksHttpResult } from './bookmark-list';
import type { UserPageHttpResult } from './user-page';

// Compile-only checks: nothing here runs. `@ts-expect-error` lines must keep failing to compile.

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

// The profile answers a body of the public type, or the fixed not-found body.
declare const profile: UserPageHttpResult;
export const profileBody: UserPageResponse | { error: { code: 'USER_NOT_FOUND'; message: 'User not found' } } = profile.body;
if (profile.status === 200) {
  const ok: UserPageResponse = profile.body;
  void ok;
} else {
  const notFound: { error: { code: 'USER_NOT_FOUND'; message: 'User not found' } } = profile.body;
  void notFound;
}

// A creator listing answers a public list body whichever way it ends.
declare const creator: CreatorPageListHttpResult;
export const creatorBody: ListPagesResponse = creator.body;
// Its rows state their access, a value or null, never an absent field.
type ResponseRow = ListPagesResponse['pages'][number];
assertType<Equal<ResponseRow['access'], NonNullable<ResponseRow['access']> | null>>();
type CreatorRow = Extract<CreatorPageListResult, { kind: 'ok' }>['rows'][number];
export const withoutAccess: CreatorRow = {
  row: { id: 'a', path: '/a', creator: null, lastUpdateUser: null },
  relations: { likerCount: 0, seenUsersCount: 0, isLiked: false },
  // @ts-expect-error access is required, null or a value
  access: undefined,
};

// The profile's rows are page rows without an access.
type ProfileRow = Extract<UserPageResult, { kind: 'ok' }>['recentPages'][number];
assertType<Equal<'access' extends keyof ProfileRow ? true : false, false>>();

// Ids are strings and times are Date or null: a bookmark's rows and its stored-bookmark metadata hold no Mongo value.
assertType<Equal<BookmarkListMetadata['id'], string>>();
assertType<Equal<BookmarkListMetadata['createdAt'], Date | null>>();
assertType<Equal<BookmarkListRowSource['page'], PageListRowSource>>();
// A candidate holds the Page's id alone; the repository's operations take no actor and no Mongo option.
assertType<Equal<BookmarkCandidate, Readonly<{ pageId: string }>>>();
declare const bookmarks: BookmarkRepository;
void bookmarks.locateWindowByUser({ ownerId: 'a', window: { limit: 10, offset: 0 } });
// @ts-expect-error an owner is a string id, not an ObjectId
void bookmarks.locateWindowByUser({ ownerId: {} as Types.ObjectId, window: { limit: 10, offset: 0 } });
// @ts-expect-error the window is limit and offset, not a Mongo option
void bookmarks.locateWindowByUser({ ownerId: 'a', window: { sort: { createdAt: -1 } } });
// @ts-expect-error the repository is not told who is reading
void bookmarks.locateWindowByUser({ ownerId: 'a', actorId: 'b', window: { limit: 10, offset: 0 } });
// The authorizer hands back the same candidate type it was given.
declare const authorizer: PageCandidateReadAuthorizer<BookmarkCandidate>;
assertType<Equal<Awaited<ReturnType<typeof authorizer.authorizeCandidates>>, readonly BookmarkCandidate[]>>();
// The list rows are enriched page rows without an access.
assertType<Equal<'access' extends keyof EnrichedBookmarkRow['page'] ? true : false, false>>();
declare const listMine: ListMyBookmarks;
declare const listOthers: ListUserBookmarks;
assertType<Equal<Awaited<ReturnType<typeof listMine>>, BookmarkListResult>>();
void listMine({ actorId: 'a', window: { limit: 10, offset: 0 } });
void listOthers({ actorId: 'a', username: 'b', window: { limit: 10, offset: 0 } });
// A bookmark list answers a body of the public type, or the fixed not-found body.
declare const others: UserBookmarksHttpResult;
export const othersBody: UserBookmarksResponse | { error: { code: 'USER_NOT_FOUND'; message: 'User not found' } } = others.body;
assertType<Equal<UserBookmarksResponse, ListMyBookmarksResponse>>();
export const withMongoUser: BookmarkListMetadata = {
  id: 'a',
  // @ts-expect-error a reference is a string, not an ObjectId
  user: { kind: 'reference', value: {} as Types.ObjectId },
  createdAt: null,
};
