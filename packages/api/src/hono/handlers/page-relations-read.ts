import type { Liker, UserPublic } from '@crowi/api-contract';

import type {
  GetLikers,
  GetSeenUsers,
  GetWatchStatus,
  LikerRow,
  LikersInput,
  SeenUsersInput,
  SeenUsersListing,
  WatchStatusInput,
} from 'src/service/page-relations-read';
import { toUserPublicResponse } from 'src/util/user-public-response';

import { INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleRelatedPageRead } from './_helpers/related-page-read';

type PageRelationHttpError = { status: 400; body: typeof INVALID_PAGE_ID_BODY } | { status: 404; body: typeof PAGE_NOT_FOUND_BODY };

export type SeenUsersBody = { seenUsers: UserPublic[]; seenUsersCount: number };
export type SeenUsersHttpResult = PageRelationHttpError | { status: 200; body: SeenUsersBody };
export type WatchStatusHttpResult = PageRelationHttpError | { status: 200; body: { watching: boolean } };
export type LikersHttpResult = PageRelationHttpError | { status: 200; body: { users: Liker[]; totalCount: number } };

/** Shared by `GET /pages/seen-users` and `POST /pages/seen`. */
export const toSeenUsersBody = (listing: SeenUsersListing): SeenUsersBody => ({
  seenUsers: listing.users.map(toUserPublicResponse),
  seenUsersCount: listing.count,
});

const toLikerResponse = (row: LikerRow): Liker => ({
  id: row.userId,
  username: row.username ?? '',
  displayName: row.name ?? row.username ?? '',
  avatarUrl: row.image ?? null,
  likedAt: row.likedAt ? row.likedAt.toISOString() : null,
});

// Service and projection failures are not caught here: the registration owns the error handling of each route.
export const handleSeenUsers = (input: SeenUsersInput, getSeenUsers: GetSeenUsers): Promise<SeenUsersHttpResult> =>
  handleRelatedPageRead(input, getSeenUsers, INVALID_PAGE_ID_BODY, toSeenUsersBody);

export const handleWatchStatus = (input: WatchStatusInput, getWatchStatus: GetWatchStatus): Promise<WatchStatusHttpResult> =>
  handleRelatedPageRead(input, getWatchStatus, INVALID_PAGE_ID_BODY, (result) => ({ watching: result.watching }));

export const handleLikers = (input: LikersInput, getLikers: GetLikers): Promise<LikersHttpResult> =>
  handleRelatedPageRead(input, getLikers, INVALID_PAGE_ID_BODY, (result) => ({ users: result.likers.map(toLikerResponse), totalCount: result.totalCount }));
