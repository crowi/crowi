import type { RevisionListRow, RevisionRepository } from 'src/repository/revision-repository';

import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';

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
  (deps: Readonly<{ authorizer: PageRevisionReadAuthorizer; revisions: Pick<RevisionRepository, 'listReachable'> }>): ListRevisions =>
  async ({ pageId, actorId, limit, offset }) => {
    const authorized = await deps.authorizer({ pageId, actorId });
    if (authorized.kind !== 'allowed') return { kind: 'hidden' };
    const { rows, hasNext } = await deps.revisions.listReachable(authorized.scope, { offset, limit });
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
