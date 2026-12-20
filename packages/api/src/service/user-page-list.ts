import type { PageListResult, PageListWindow, PageRepository } from 'src/repository/page-repository';
import type { UserRepository } from 'src/repository/user-repository';
import { issuePageListScope, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { type EnrichedPageListRow, enrichPageListRows, type PageListRelationDependencies } from 'src/service/page-list-relations';
import { isViewableUserStatus } from 'src/service/user-profile-status';
import { type Pagination, pagerByTotal } from 'src/util/pagination';

export type UserPageListInput = Readonly<{ actorId: string; username: string; limit: number; offset: number }>;

export type UserPageListResult =
  | Readonly<{ kind: 'user-not-found' }>
  | Readonly<{
      kind: 'ok';
      rows: readonly EnrichedPageListRow[];
      total: number;
      pager: Pagination;
    }>;

export type ListUserPages = (input: UserPageListInput) => Promise<UserPageListResult>;
export type UserPageListServices = Readonly<{ listUserPages: ListUserPages; listUserSubpages: ListUserPages }>;

export type UserPageListDependencies = PageListRelationDependencies &
  Readonly<{
    users: Pick<UserRepository, 'findByUsername'>;
    authorizer: PageListReadAuthorizer;
    pages: Pick<PageRepository, 'listByCreator' | 'listSubpagesByUserNamespace'>;
  }>;

export const createUserPageListServices = (deps: UserPageListDependencies): UserPageListServices => {
  const listFor =
    (fetch: (target: Readonly<{ id: string; username: string }>, scope: PageListReadScope, window: PageListWindow) => Promise<PageListResult>): ListUserPages =>
    async ({ actorId, username, limit, offset }) => {
      const target = await deps.users.findByUsername(username);
      if (!target || !isViewableUserStatus(target.status)) return { kind: 'user-not-found' };
      if (typeof target.username !== 'string' || target.username === '') throw new Error('a resolved user has no username');

      const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });

      const { rows, total } = await fetch({ id: target.id, username: target.username }, scope, { limit, offset });
      const enriched = await enrichPageListRows(deps, rows, actorId);
      return {
        kind: 'ok',
        rows: enriched,
        total,
        pager: pagerByTotal({ offset, limit, total }),
      };
    };

  return {
    listUserPages: listFor((target, scope, window) => deps.pages.listByCreator(target.id, scope, window)),
    // The prefix comes from the resolved row, never the route parameter, so a casing quirk in the URL cannot diverge from the stored path.
    listUserSubpages: listFor((target, scope, window) => deps.pages.listSubpagesByUserNamespace(`/user/${target.username}/`, scope, window)),
  };
};
