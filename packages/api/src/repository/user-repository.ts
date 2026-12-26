export type UserProfileRow = Readonly<{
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

/** A user as the sidebar shows a Page's last editor: the same plain values the page response mapper reads. */
export type PageChildUpdaterRow = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  status?: number;
}>;

export type UserRepository = Readonly<{
  /** Only active users among `ids`, newest `createdAt` first (the order of equal times is undefined). */
  findActiveByIds: (ids: readonly string[]) => Promise<readonly UserProfileRow[]>;
  /** The row whose username is exactly `username`, whatever its status, or null. */
  findByUsername: (username: string) => Promise<UserProfileRow | null>;
  /** The row with the id `id`, whatever its status, or null. An id that is not an ObjectId rejects. */
  findById: (id: string) => Promise<UserProfileRow | null>;
  /** The rows with these usernames whatever their status, in the database's own order; a name with no row is left out. */
  findByUsernames: (usernames: readonly string[]) => Promise<readonly UserProfileRow[]>;
  /** The rows with these ids whatever their status, in the database's own order; an id with no row is left out. */
  findByIds: (ids: readonly string[]) => Promise<readonly UserProfileRow[]>;
  /** The users with these ids whatever their status, in the database's own order; a missing user is left out. An id that is not an ObjectId rejects. */
  findPageChildUpdatersByIds: (ids: readonly string[]) => Promise<readonly PageChildUpdaterRow[]>;
}>;
