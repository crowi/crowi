import type { RevisionDetailAuthor, RevisionDetailRow } from 'src/repository/revision-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

export type PageListRevisionSource = Pick<RevisionDetailRow, 'id' | 'path' | 'format' | 'author' | 'editVia' | 'createdAt' | 'contentType'>;

/** A listed Page as plain values: stored fields are passed through as they are, never defaulted here. */
export type PageListRowSource = Readonly<{
  id: string;
  path: string;
  revision?: PageListRevisionSource;
  redirectTo?: string | null;
  status?: string | null;
  grant?: number;
  creator: RevisionDetailAuthor | null;
  lastUpdateUser: RevisionDetailAuthor | null;
  commentCount?: number;
  /** As the model getter returned it: an object, or whatever legacy data held (a non-object JSON value, an unparsable string). */
  extended?: unknown;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  latestRevision?: string;
  contentType?: string | null;
}>;

export type PageListWindow = Readonly<{ limit: number; offset: number }>;
export type PageListResult = Readonly<{ rows: readonly PageListRowSource[]; total: number }>;

export type PageRepository = Readonly<{
  /** Pages `creatorId` created that `scope` may read, newest `createdAt` first. `total` counts the same set. */
  listByCreator: (creatorId: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
  /** Pages whose path starts with `prefix` (literally, case-sensitive, the prefix itself excluded) that `scope` may read, by path then id. */
  listSubpagesByUserNamespace: (prefix: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
}>;
