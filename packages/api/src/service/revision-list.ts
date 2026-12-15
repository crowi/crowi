export type RevisionListUser = Readonly<{
  id: string;
  username: string | null;
  name?: string | null;
  email: string | null;
  image?: string | null;
  createdAt?: Date | string | null;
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

export type RevisionListRepository = Readonly<{
  listReachableRevisions: (window: RevisionListWindow) => Promise<RevisionListPage>;
}>;

export type AuthorizeRevisionList = (
  request: Readonly<{ pageId: string; actorId: string }>,
) => Promise<{ kind: 'hidden' } | { kind: 'allowed'; repository: RevisionListRepository }>;

export type RevisionListInput = Readonly<{ pageId: string; actorId: string; limit: number; offset: number }>;

export type RevisionListResult =
  | { kind: 'hidden' }
  | {
      kind: 'ok';
      rows: readonly RevisionListRow[];
      pager: Readonly<{ prev: number | null; next: number | null; offset: number }>;
    };

export type ListRevisions = (input: RevisionListInput) => Promise<RevisionListResult>;

export const createRevisionListService =
  (authorize: AuthorizeRevisionList): ListRevisions =>
  async ({ pageId, actorId, limit, offset }) => {
    const authorized = await authorize({ pageId, actorId });
    if (authorized.kind !== 'allowed') return { kind: 'hidden' };
    const { rows, hasNext } = await authorized.repository.listReachableRevisions({ offset, limit });
    return {
      kind: 'ok',
      rows,
      pager: {
        prev: offset > 0 ? Math.max(0, offset - limit) : null,
        next: hasNext ? offset + limit : null,
        offset,
      },
    };
  };
