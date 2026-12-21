import type { PageRepository, PageListWindow } from 'src/repository/page-repository';
import type { UserRepository } from 'src/repository/user-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { PathListRow } from 'src/service/page-list';
import { issuePageListScope, type ListAccessMap, type PageListAccessAuthorizer, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListLifecycle } from 'src/service/page-list-read-scope';
import { type PageListRelationDependencies, readPageRelationCounts } from 'src/service/page-list-relations';
import { type Pagination, pagerByFullPage, pagerFromHasNext } from 'src/util/pagination';

export type CreatorPageListInput = Readonly<{
  actorId: string;
  userId: string;
  lifecycle: PageListLifecycle;
  window: PageListWindow;
  credential: CallerAccessCredential;
}>;

export type CreatorPageListResult =
  | Readonly<{ kind: 'user-not-found'; pager: Pagination }>
  | Readonly<{ kind: 'ok'; rows: readonly PathListRow[]; total: number; pager: Pagination }>;

export type ListPagesByCreator = (input: CreatorPageListInput) => Promise<CreatorPageListResult>;

export type CreatorPageListDependencies = PageListRelationDependencies &
  Readonly<{
    users: Pick<UserRepository, 'findById'>;
    authorizer: PageListReadAuthorizer;
    pages: Pick<PageRepository, 'listByCreator'>;
    access: Pick<PageListAccessAuthorizer, 'projectCallerAccess'>;
  }>;

const NO_ACCESS: ListAccessMap = new Map();

/**
 * The Pages one user created that the actor may read, newest first, with the actor's access to each. The actor's
 * scope is issued before the user is looked up, so whether that user exists is only learned by someone allowed to
 * list. The user is found by id whatever their status. A user who does not exist is answered with a fixed empty page,
 * which a user who has no readable Page is not.
 */
export const createCreatorPageListService =
  (deps: CreatorPageListDependencies): ListPagesByCreator =>
  async ({ actorId, userId, lifecycle, window, credential }) => {
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle });
    const target = await deps.users.findById(userId);
    // A fixed value: `pagerByTotal` would answer a negative limit with a negative next offset.
    if (!target) return { kind: 'user-not-found', pager: pagerFromHasNext({ offset: 0, limit: window.limit, hasNext: false }) };

    const { rows, total } = await deps.pages.listByCreator(target.id, scope, window);
    const [relationsOf, accessMaps] = await Promise.all([
      readPageRelationCounts(
        deps,
        rows.map((row) => row.id),
        actorId,
      ),
      rows.length === 0 ? Promise.resolve<readonly ListAccessMap[]>([]) : deps.access.projectCallerAccess([{ scope, rows }], credential),
    ]);
    const [access = NO_ACCESS] = accessMaps;
    return {
      kind: 'ok',
      rows: rows.map((row) => ({ row, relations: relationsOf(row.id), access: access.get(row.id) ?? null })),
      total,
      pager: pagerByFullPage({ ...window, length: rows.length }),
    };
  };
