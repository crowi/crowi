import type { PageUser } from '@crowi/api-contract';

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
