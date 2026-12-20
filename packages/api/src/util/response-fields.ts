import type { PageUser } from '@crowi/api-contract';
import { UserEmailSchema, UserPublicStatus } from '@crowi/api-contract';

export const toISOStringOrNull = (date: Date | string | null | undefined): string | null => {
  if (!date) return null;
  return date instanceof Date ? date.toISOString() : String(date);
};

export type PageUserSource = Readonly<{
  id: string;
  username: string | null;
  name?: string | null;
  email: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  deleted?: true;
}>;

export type PageUserResponse<T extends PageUserSource> = Omit<PageUser, 'username' | 'name' | 'email' | 'deleted'> &
  Pick<T, 'username' | 'name' | 'email'> & { deleted?: true };

/**
 * `username` / `name` / `email` are copied as stored (never defaulted); `name` is left off entirely when the
 * source has no such key so the JSON keeps omitting it.
 */
export const toPageUserResponse = <T extends PageUserSource>(user: T): PageUserResponse<T> => {
  const { id, username, email } = user;
  const response = {
    _id: id,
    id,
    username,
    ...('name' in user ? { name: user.name } : {}),
    email,
    image: user.image || null,
    createdAt: toISOStringOrNull(user.createdAt) || new Date().toISOString(),
    ...(user.deleted ? { deleted: true as const } : {}),
  };
  return response as unknown as PageUserResponse<T>;
};

export const isDeletedUserStatus = (status: number | undefined): boolean => status === UserPublicStatus.DELETED;

/** Blank profile of a logically deleted user. Blank values cannot be mistaken for stored ones. */
export const DELETED_USER_PROFILE = { name: '', username: '', email: '', image: null, introduction: '', deleted: true as const };

/** A stored email that is not email-shaped (a legacy suspend wrote `-`) would fail the response schema, so it is blanked on the wire. */
export const publicEmail = (email: string | null | undefined): string => (email != null && UserEmailSchema.safeParse(email).success ? email : '');

/** A user as plain values: the id already a string, profile fields as stored (possibly missing). */
export type NormalizedPageUserSource = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  status?: number;
}>;

export const toNormalizedPageUser = (user: NormalizedPageUserSource): PageUser => {
  const createdAt = toISOStringOrNull(user.createdAt) || new Date().toISOString();
  const { id } = user;
  if (isDeletedUserStatus(user.status)) {
    const { name, username, email, image, deleted } = DELETED_USER_PROFILE;
    return { _id: id, id, name, username, email, image, createdAt, deleted };
  }
  return {
    _id: id,
    id,
    username: user.username ?? '',
    name: user.name ?? '',
    email: publicEmail(user.email),
    image: user.image || null,
    createdAt,
  };
};
