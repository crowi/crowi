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
import { isValidObjectId } from 'src/util/object-id';
import { toUserPublicResponse } from 'src/util/user-public-response';

import { INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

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
export const handleSeenUsers = async (input: SeenUsersInput, getSeenUsers: GetSeenUsers): Promise<SeenUsersHttpResult> => {
  if (!isValidObjectId(input.pageId)) return { status: 400, body: INVALID_PAGE_ID_BODY };
  const result = await getSeenUsers(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: toSeenUsersBody(result) };
};

export const handleWatchStatus = async (input: WatchStatusInput, getWatchStatus: GetWatchStatus): Promise<WatchStatusHttpResult> => {
  if (!isValidObjectId(input.pageId)) return { status: 400, body: INVALID_PAGE_ID_BODY };
  const result = await getWatchStatus(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: { watching: result.watching } };
};

export const handleLikers = async (input: LikersInput, getLikers: GetLikers): Promise<LikersHttpResult> => {
  if (!isValidObjectId(input.pageId)) return { status: 400, body: INVALID_PAGE_ID_BODY };
  const result = await getLikers(input);
  if (result.kind === 'hidden') return { status: 404, body: PAGE_NOT_FOUND_BODY };
  return { status: 200, body: { users: result.likers.map(toLikerResponse), totalCount: result.totalCount } };
};
