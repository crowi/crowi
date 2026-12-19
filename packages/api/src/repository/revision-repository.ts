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

export type RevisionRepository = Readonly<{
  listReachable: (scope: RevisionReadScope, window: RevisionListWindow) => Promise<RevisionListPage>;
}>;
