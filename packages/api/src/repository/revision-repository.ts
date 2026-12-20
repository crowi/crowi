export type RevisionListUser = Readonly<{
  id: string;
  username: string | null;
  name?: string | null;
  email: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  /** Set only for a logically deleted user, whose profile fields are already blank. */
  deleted?: true;
}>;

export type RevisionListRow = Readonly<{
  id: string;
  path: string;
  author: RevisionListUser | null;
  savedBy?: RevisionListUser;
  contributors?: readonly RevisionListUser[];
  editVia?: string | null;
  createdAt?: Date | string | null;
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

export type RevisionDetailAuthor = Readonly<{
  id: string;
  username?: string | null;
  name?: string | null;
  email?: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
  status?: number;
}>;

export type RevisionDetailRow = Readonly<{
  id: string;
  path: string;
  body: string;
  format?: string | null;
  author: RevisionDetailAuthor | null;
  editVia?: string | null;
  createdAt?: Date | string | null;
  contentType?: string | null;
  meta?: RevisionRenderMeta;
  renderedAst?: unknown;
  rendererVersion?: string;
}>;

export type RevisionRepository = Readonly<{
  listReachable: (scope: RevisionReadScope, window: RevisionListWindow) => Promise<RevisionListPage>;
  /** The one Page every id names, or null when an id is missing, owners differ, or `ids` is empty. */
  findOwnerPageId: (ids: readonly string[]) => Promise<string | null>;
  findReachable: (scope: RevisionReadScope, id: string) => Promise<RevisionDetailRow | null>;
  /** Every unique id newest first, or null when any is missing or unreachable. */
  findManyReachable: (scope: RevisionReadScope, ids: readonly string[]) => Promise<readonly RevisionDetailRow[] | null>;
}>;
