/** A user as stored; the response decides what of it is shown. */
export type RevisionUser = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  status?: number;
}>;

export type RevisionListRow = Readonly<{
  id: string;
  path: string;
  author: RevisionUser | null;
  savedBy?: RevisionUser;
  contributors?: readonly RevisionUser[];
  editVia?: string | null;
  createdAt?: Date | string | null;
  dateKnown?: false;
  contentType?: string | null;
}>;

export type RevisionListWindow = Readonly<{ offset: number; limit: number }>;

export type RevisionListPage = Readonly<{ rows: readonly RevisionListRow[]; hasNext: boolean }>;

/** An authorized page and the version pointers (`Page.revision` / `Page.currentRevision`) its authorization saw. */
export type RevisionReadScope = Readonly<{ pageId: string; canonicalRevisionIds: readonly string[] }>;

export type RevisionRenderMeta = {
  toc?: { level: number; text: string; anchorId: string }[];
  wikiLinks?: { raw: string; target: string; displayText?: string }[];
  mentions?: { username: string }[];
  codeBlockLanguages?: string[];
  rawSpaceLinks?: string[];
  relativeLinks?: string[];
};

export type RevisionDetailRow = Readonly<{
  id: string;
  path: string;
  body: string;
  format?: string | null;
  author: RevisionUser | null;
  editVia?: string | null;
  createdAt?: Date | string | null;
  dateKnown?: false;
  contentType?: string | null;
  meta?: RevisionRenderMeta;
  renderedAst?: unknown;
  rendererVersion?: string;
}>;

/** What an excerpt is built from. The body is never part of it. */
export type RevisionRenderSource = Readonly<{
  id: string;
  contentType?: string | null;
  rendererVersion?: string;
  renderedAst?: unknown;
}>;

export class RevisionQueryTimeoutError extends Error {}

export type RevisionRepository = Readonly<{
  listReachable: (scope: RevisionReadScope, window: RevisionListWindow) => Promise<RevisionListPage>;
  /** The one Page every id names, or null when an id is missing, owners differ, or `ids` is empty. */
  findOwnerPageId: (ids: readonly string[]) => Promise<string | null>;
  findReachable: (scope: RevisionReadScope, id: string) => Promise<RevisionDetailRow | null>;
  /** Every unique id newest first in record order (`REVISION_HISTORY_SORT`), or null when any is missing or unreachable. */
  findManyReachable: (scope: RevisionReadScope, ids: readonly string[]) => Promise<readonly RevisionDetailRow[] | null>;
  /**
   * The render sources of `ids`, leaving out a revision whose stored AST is larger than the excerpt limit. The caller
   * has already authorized the pages the ids come from.
   */
  findRenderSources: (ids: readonly string[]) => Promise<readonly RevisionRenderSource[]>;
}>;
