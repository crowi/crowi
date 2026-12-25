import type { FeedVisibility } from '@crowi/api-contract';

import type { FeedPosition } from 'src/service/feed-cursor';
import type { StoredFeedDefinition } from 'src/service/feed-query-plan';

/** A stored feed as plain values. The user references in `definition` are ids. */
export type FeedRecord = Readonly<{
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  visibility: FeedVisibility;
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
  definition: StoredFeedDefinition;
}>;
export type FeedUpdateInput = Readonly<{
  name?: string;
  description?: string | null;
  visibility?: FeedVisibility;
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
  /** Deletes only a workspace feed and returns its owner; a private one is left and null is returned. */
  deleteWorkspaceById: (id: string) => Promise<Readonly<{ ownerId: string }> | null>;
  countByOwner: (ownerId: string) => Promise<number>;
  /** Up to `limit` feeds `actorId` sees under `scope`, newest `updatedAt` then id first, older than `position`. */
  listVisible: (input: FeedListReadInput) => Promise<FeedListReadResult>;
  /** The same feeds as `listVisible`, each with its definition. */
  listVisibleWithDefinition: (input: FeedListReadInput) => Promise<Readonly<{ rows: readonly FeedRecord[]; hasMore: boolean }>>;
}>;
