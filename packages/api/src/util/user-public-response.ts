import type { UserPublic } from '@crowi/api-contract';
import { UserPublicStatus } from '@crowi/api-contract';

import { DELETED_USER_PROFILE, isDeletedUserStatus, publicEmail, toISOStringOrNull } from 'src/util/response-fields';

/** A user as plain values: the id already a string, every other field as stored (possibly missing). */
export type UserPublicSource = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  introduction?: string | null;
  createdAt?: Date | string | null;
  admin?: boolean | null;
  status?: number;
}>;

export type StoredEmailMask = (stored: string | null | undefined) => string;

type UserPublicStatusValue = (typeof UserPublicStatus)[keyof typeof UserPublicStatus];
const KNOWN_USER_STATUSES = new Set<number>(Object.values(UserPublicStatus));

// Hand-edited rows or pre-migration data outside the known statuses collapse to `undefined` so the response
// still satisfies the schema instead of failing response validation.
const toUserStatus = (status: number | undefined): UserPublicStatusValue | undefined =>
  status !== undefined && KNOWN_USER_STATUSES.has(status) ? (status as UserPublicStatusValue) : undefined;

export const buildUserPublicResponse = (source: UserPublicSource, email: StoredEmailMask): UserPublic => ({
  _id: source.id,
  id: source.id,
  username: source.username ?? '',
  name: source.name ?? '',
  email: email(source.email),
  image: source.image ?? null,
  introduction: source.introduction ?? '',
  createdAt: toISOStringOrNull(source.createdAt) ?? new Date().toISOString(),
  admin: source.admin ?? false,
  status: toUserStatus(source.status),
});

export const toUserPublicResponse = (source: UserPublicSource): UserPublic => {
  const base = buildUserPublicResponse(source, publicEmail);
  return isDeletedUserStatus(source.status) ? { ...base, ...DELETED_USER_PROFILE } : base;
};
