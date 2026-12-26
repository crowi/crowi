import type { FeedVisibility } from '@crowi/api-contract';

import type { FeedPosition } from 'src/service/feed-cursor';
import type { StoredFeedDefinition } from 'src/service/feed-query-plan';

/** The users and Roles (ids) a restricted feed is shared with. */
export type FeedSharedWith = Readonly<{ userIds: readonly string[]; roleIds: readonly string[] }>;
/** Who is looking: a user and the Roles they are an explicit member of. */
export type FeedViewer = Readonly<{ userId: string; roleIds: readonly string[] }>;

/** A stored feed as plain values. The user references in `definition` are ids. */
export type FeedRecord = Readonly<{
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  visibility: FeedVisibility;
  /** Empty for a row written without it. */
  sharedWith: FeedSharedWith;
  definition: StoredFeedDefinition;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}>;
export type FeedSummaryRecord = Omit<FeedRecord, 'definition'>;
export type FeedCreateInput = Readonly<{
  ownerId: string;
  name: string;
  description: string | null;
  visibility: FeedVisibility;
  sharedWith?: FeedSharedWith;
  definition: StoredFeedDefinition;
}>;
export type FeedUpdateInput = Readonly<{
  name?: string;
  description?: string | null;
  visibility?: FeedVisibility;
  sharedWith?: FeedSharedWith;
  definition?: StoredFeedDefinition;
}>;
export type FeedUpdateWriteResult =
  | Readonly<{ kind: 'updated'; record: FeedRecord }>
  | Readonly<{ kind: 'not-found' }>
  /** The stored version is not the expected one; `record` is what is stored. */
  | Readonly<{ kind: 'conflict'; record: FeedRecord }>;
export type FeedListReadInput = Readonly<{
  actorId: string;
  scope: 'mine' | 'shared' | 'all';
  position?: FeedPosition;
  limit: number;
  /** The Roles `actorId` is a member of. */
  roleIds: readonly string[];
}>;
export type FeedListReadResult = Readonly<{ rows: readonly FeedSummaryRecord[]; hasMore: boolean }>;

/** Feeds only: it reads no Page. A malformed id is a miss (null / false), never an error. */
export type FeedRepository = Readonly<{
  create: (input: FeedCreateInput) => Promise<FeedRecord>;
  findById: (id: string) => Promise<FeedRecord | null>;
  /**
   * `not-found` unless a feed with this id belongs to `ownerId`. Each update raises `version` by one; with
   * `expectedVersion`, only a feed at that version is updated, decided by the write itself.
   */
  updateByOwner: (id: string, ownerId: string, patch: FeedUpdateInput, options?: Readonly<{ expectedVersion?: number }>) => Promise<FeedUpdateWriteResult>;
  deleteByOwner: (id: string, ownerId: string) => Promise<boolean>;
  /**
   * Deletes a workspace feed, or a restricted feed shared with `viewer`, in one write and returns its owner. Anything
   * else is left and null is returned. The owner is not a condition.
   */
  deleteVisibleAsAdmin: (id: string, viewer: FeedViewer) => Promise<Readonly<{ ownerId: string }> | null>;
  countByOwner: (ownerId: string) => Promise<number>;
  /** Up to `limit` feeds `actorId` sees under `scope`, newest `updatedAt` then id first, older than `position`. */
  listVisible: (input: FeedListReadInput) => Promise<FeedListReadResult>;
  /** The same feeds as `listVisible`, each with its definition. */
  listVisibleWithDefinition: (input: FeedListReadInput) => Promise<Readonly<{ rows: readonly FeedRecord[]; hasMore: boolean }>>;
}>;
