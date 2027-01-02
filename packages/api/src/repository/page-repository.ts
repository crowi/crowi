import type { RevisionUser, RevisionDetailRow } from 'src/repository/revision-repository';
import type { ListPagesSort, PageContentType } from '@crowi/api-contract';

import type { FeedPosition } from 'src/service/feed-cursor';
import type { FeedQueryPlan } from 'src/service/feed-query-plan';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import type { PageMutationReadScope, PageViewReadScope } from 'src/service/page-read-authorizer';

export type PageListRevisionSource = Pick<RevisionDetailRow, 'id' | 'path' | 'format' | 'author' | 'editVia' | 'createdAt' | 'dateKnown' | 'contentType'>;

/** A listed Page as plain values: stored fields are passed through as they are, never defaulted here. */
export type PageListRowSource = Readonly<{
  id: string;
  path: string;
  revision?: PageListRevisionSource;
  redirectTo?: string | null;
  status?: string | null;
  grant?: number;
  creator: RevisionUser | null;
  lastUpdateUser: RevisionUser | null;
  commentCount?: number;
  /** As the model getter returned it: an object, or whatever legacy data held (a non-object JSON value, an unparsable string). */
  extended?: unknown;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
  latestRevision?: string;
  contentType?: string | null;
  /** The stored `revision` pointer, for read state. It never reaches a response. */
  canonicalRevisionId?: string | null;
}>;

export type PageListWindow = Readonly<{ limit: number; offset: number }>;
export type PageListResult = Readonly<{ rows: readonly PageListRowSource[]; total: number }>;

/** The scope a view authorization issued: the Page it allowed. Only the authorizer that issued it can have `findView` read it. */
export type PageViewReadEvidence = Readonly<{ kind: 'allowed' }> & PageViewReadScope;

/** Stored dates are Dates (or absent); a value that is not a Date is null. */
export type PageViewAuthorRow = Readonly<Omit<RevisionUser, 'createdAt'> & { createdAt: Date | null }>;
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

/** The scope a like or unlike authorization issued: the Page it allowed. Only the authorizer that issued it can have `readMutationResponse` read it. */
export type PageMutationReadEvidence = Readonly<{ kind: 'allowed' }> & PageMutationReadScope;

export type PageMutationRevisionRow = Readonly<Omit<PageViewRevisionRow, 'meta' | 'renderedAst' | 'rendererVersion'>>;
/** The Page a like or unlike answers with, as plain values: the default Page response carries no Revision meta or AST. */
export type PageMutationRow = Readonly<
  Omit<PageListRowSource, 'revision' | 'createdAt' | 'updatedAt' | 'creator' | 'lastUpdateUser'> & {
    revision?: PageMutationRevisionRow;
    createdAt: Date | null;
    updatedAt: Date | null;
    creator: PageViewAuthorRow | null;
    lastUpdateUser: PageViewAuthorRow | null;
  }
>;

/** A list window with the order the listing runs in. */
export type SortedPageListWindow = PageListWindow & Readonly<{ sort: ListPagesSort; order: 'asc' | 'desc' }>;
export type PageListOptions = SortedPageListWindow & Readonly<{ excludeIds: readonly string[] }>;
/** The portal Page a listing found, and which Revision of it the listing shows. An opaque reference to one request's reads, never an input to build. */
export type PortalCandidate = Readonly<{ id: string; revisionKind: 'canonical' | 'historical' }>;

/**
 * One Page under a sidebar folder, as plain values. `storedUpdatedAt` and `storedUpdaterRef` are what the stored row
 * held, uninterpreted (legacy rows may hold any value): only the grouping helpers and the response mapper read them.
 */
export type PageChildDescendantRow = Readonly<{
  id: string;
  path: string;
  status: string | null;
  contentType: PageContentType | null;
  storedUpdatedAt: unknown;
  storedUpdaterRef: unknown;
}>;
export type PageAutocompleteAnchor = 'substring' | 'prefix';
/** A Page whose path matched a completion query; `storedUpdatedAt` is the stored value, uninterpreted. */
export type PageAutocompleteCandidate = Readonly<{
  id: string;
  path: string;
  storedUpdatedAt: unknown;
}>;

/** What a comment post compares at the end of its write: the Page's lifecycle status (null for a legacy page with none) and path. */
export type CommentPageSnapshot = Readonly<{ status: unknown; path: string }>;

/** The feed selection query ran past its time limit; nothing of it is returned. */
export class FeedPageQueryTimeoutError extends Error {}
export type FeedPageReadInput = Readonly<{
  scope: PageListReadScope;
  plan: FeedQueryPlan;
  cursor?: FeedPosition;
  since?: FeedPosition;
  limit: number;
}>;
export type FeedPageReadResult = Readonly<{ rows: readonly PageListRowSource[]; hasMore: boolean }>;

export type FeedCountReadInput = Readonly<{ scope: PageListReadScope; plan: FeedQueryPlan }>;
/** `capped`: at least `value` Pages are selected. `unknown`: they could not be counted. */
export type FeedCountResult = Readonly<{ kind: 'count'; value: number; capped: boolean }> | Readonly<{ kind: 'unknown' }>;

/** A Page a scan looks at, without populating anything. */
export type FeedRevisionPageRow = Readonly<{
  id: string;
  revisionId: string | null;
  updatedAt: Date | null;
  path: string;
  lastUpdateUserId: string | null;
}>;
export type FeedRevisionScanInput = Readonly<{ scope: PageListReadScope; plan: FeedQueryPlan; cursor?: FeedPosition; limit: number }>;
export type FeedRevisionScanResult = Readonly<{ rows: readonly FeedRevisionPageRow[]; hasMore: boolean }>;
export type ReadablePageRevision = Readonly<{ pageId: string; revisionId: string | null }>;

/** A position of a Page that has an update time. */
export type DatedFeedPosition = Readonly<{ updatedAt: Date; id: string }>;
export type FeedPositionReadInput = Readonly<{
  scope: PageListReadScope;
  /** At most 200 for `findFeedCandidates`, at most 1005 for `findReadableFeedPositions`. */
  candidates: readonly DatedFeedPosition[];
  upperBound: Date;
  cursor?: FeedPosition;
  since?: FeedPosition;
}>;
export type FeedCandidateReadInput = FeedPositionReadInput & Readonly<{ plan: FeedQueryPlan }>;

export type PageRepository = Readonly<{
  /**
   * The rows of the candidates that are still published Pages `scope` may read, at exactly the candidate's `updatedAt`,
   * that the Page conditions of `plan` select. In no particular order; read from the primary.
   */
  findFeedCandidates: (input: FeedCandidateReadInput) => Promise<readonly PageListRowSource[]>;
  /** Which candidates are published Pages `scope` may read at exactly that `updatedAt`, whatever a feed selects. */
  findReadableFeedPositions: (input: FeedPositionReadInput) => Promise<readonly DatedFeedPosition[]>;
  /** Published Pages `scope` may read that `plan` selects, between the two positions, newest `updatedAt` then id first. */
  findFeedPage: (input: FeedPageReadInput) => Promise<FeedPageReadResult>;
  /** How many Pages `findFeedPage` would select in all, up to `FEED_LIMITS.maxCount`. Never rejects. */
  countFeedPages: (input: FeedCountReadInput) => Promise<FeedCountResult>;
  /** The same selection and order as `findFeedPage`, as plain revision pointers. */
  findFeedPageRevisions: (input: FeedRevisionScanInput) => Promise<FeedRevisionScanResult>;
  /** Of `pageIds`, those `scope` may read, with their stored revision pointer. In no particular order. */
  readReadablePageRevisions: (scope: PageListReadScope, pageIds: readonly string[]) => Promise<readonly ReadablePageRevision[]>;
  /** Pages `creatorId` created that `scope` may read, newest `createdAt` first. `total` counts the same set. */
  listByCreator: (creatorId: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
  /** Pages whose path starts with `prefix` (literally, case-sensitive, the prefix itself excluded) that `scope` may read, by path then id. */
  listSubpagesByUserNamespace: (prefix: string, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>;
  /** The Page `scope` allowed, with its selected Revision and users. Null when the version named is not reachable. */
  findView: (scope: PageViewReadEvidence) => Promise<PageViewRow | null>;
  /** Pages whose path starts with `path` (literally, case-sensitive; a trailing `/` also takes the slash-less twin) that `scope` may read, less `excludeIds`. `total` counts the same set. */
  listByPath: (path: string, scope: PageListReadScope, options: PageListOptions) => Promise<PageListResult>;
  /** Every readable Page `scope` allows, less `excludeIds`, narrowed to a literal case-sensitive path prefix when one is given. `total` counts the same set. */
  listReadable: (prefix: string | undefined, scope: PageListReadScope, options: PageListOptions) => Promise<PageListResult>;
  /** True while the Page still exists, read from the primary. */
  existsForRelationWrite: (pageId: string) => Promise<boolean>;
  /** The Page's status and path read from the primary, or null when the Page is gone. A missing status is null. */
  readCommentPostSnapshot: (pageId: string) => Promise<CommentPageSnapshot | null>;
  /** The Page `scope` allowed, populated again, as the plain values a like or unlike responds with. */
  readMutationResponse: (scope: PageMutationReadEvidence) => Promise<PageMutationRow>;
  /** Every Page `scope` may read (live only) whose path starts with `prefix`, literally and case-sensitively, the prefix itself included, in the database's own order. */
  listChildDescendants: (prefix: string, scope: PageListReadScope) => Promise<readonly PageChildDescendantRow[]>;
  /**
   * Pages `scope` may read (live only) whose path contains `q` (or starts with it for `prefix`), literally and
   * case-insensitively. Whole-path and whole-leaf matches are read first, then the ones that start with `q`, then the
   * rest, at most 200 of each by path, and no further tier once `wanted` were found: a better match is never cut off
   * by worse ones. Except for `prefix`, the leading `/` of a path may be left out of `q`.
   */
  findAutocompleteCandidates: (
    q: string,
    anchor: PageAutocompleteAnchor,
    scope: PageListReadScope,
    wanted?: number,
  ) => Promise<readonly PageAutocompleteCandidate[]>;
  /** The portal Page at exactly `path` that the any-lifecycle `scope` lists, or null. `revisionId` names an earlier version to show. */
  locatePortal: (path: string, revisionId: string | null, scope: PageListReadScope) => Promise<PortalCandidate | null>;
  /** Completes a candidate whose revision, if historical, was authorized: the Page with the Revision to show, or null when that version is not reachable. */
  completePortal: (candidate: PortalCandidate, scope: PageListReadScope) => Promise<PortalCandidate | null>;
  /** The completed candidate's Page as plain values. */
  readPortalRow: (candidate: PortalCandidate, scope: PageListReadScope) => Promise<PageViewRow>;
}>;
