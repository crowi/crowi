import type { RevisionDetailAuthor, RevisionDetailRow } from 'src/repository/revision-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import type { PageViewReadScope } from 'src/service/page-read-authorizer';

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

/** The scope a view authorization issued: the Page it allowed. Only the authorizer that issued it can have `findView` read it. */
export type PageViewReadEvidence = Readonly<{ kind: 'allowed' }> & PageViewReadScope;

/** Stored dates are Dates (or absent); a value that is not a Date is null. */
export type PageViewAuthorRow = Readonly<Omit<RevisionDetailAuthor, 'createdAt'> & { createdAt: Date | null }>;
export type PageViewRevisionRow = Readonly<
  Omit<RevisionDetailRow, 'createdAt' | 'author'> & {
    createdAt: Date | null;
    author: PageViewAuthorRow | null;
  }
>;
/** A viewed Page as plain values, with the selected Revision's body. `renderSource` is what the renderer reads; it never reaches a response. */
export type PageViewRow = Readonly<
  Omit<PageListRowSource, 'revision' | 'createdAt' | 'updatedAt' | 'creator' | 'lastUpdateUser'> & {
    revision: PageViewRevisionRow | null;
    renderSource: Readonly<Pick<RevisionDetailRow, 'body' | 'meta' | 'renderedAst' | 'rendererVersion' | 'contentType'>> | null;
    createdAt: Date | null;
    updatedAt: Date | null;
    creator: PageViewAuthorRow | null;
    lastUpdateUser: PageViewAuthorRow | null;
  }
>;

export type PageRepository = Readonly<{
  /** Pages `creatorId` created that `scope` may read, newest `createdAt` first. `total` counts the same set. */
  listByCreator: (creatorId: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
  /** Pages whose path starts with `prefix` (literally, case-sensitive, the prefix itself excluded) that `scope` may read, by path then id. */
  listSubpagesByUserNamespace: (prefix: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
  /** The Page `scope` allowed, with its selected Revision and users. Null when the version named is not reachable. */
  findView: (scope: PageViewReadEvidence) => Promise<PageViewRow | null>;
}>;
