import type { NormalizedPageUserSource } from 'src/util/response-fields';

/** The user a stored bookmark names: a populated user as plain values, or the stored reference as a string. */
export type BookmarkUserReference = Readonly<{ kind: 'reference'; value: string }> | Readonly<{ kind: 'user'; user: NormalizedPageUserSource }>;

/** A stored bookmark without its Page, as plain values. */
export type BookmarkListMetadata = Readonly<{ id: string; user: BookmarkUserReference; createdAt: Date | null }>;

export type BookmarkRepository = Readonly<{
  /** How many bookmark rows `userId` saved, whether or not their Pages are still readable or present. */
  countByUserId: (userId: string) => Promise<number>;
}>;
