import { UserPublicStatus } from '@crowi/api-contract';
import type { PageListResult, PageRepository } from 'src/repository/page-repository';
import type { UserRepository } from 'src/repository/user-repository';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import { type EnrichedPageListRow, enrichPageListRows, type PageListRelationDependencies } from 'src/service/page-list-relations';

type PageListScope = Parameters<PageRepository['listByCreator']>[1];

export type UserPageListInput = Readonly<{ actorId: string; username: string; limit: number; offset: number }>;

export type UserPageListResult =
  | Readonly<{ kind: 'user-not-found' }>
  | Readonly<{
      kind: 'ok';
      rows: readonly EnrichedPageListRow[];
      total: number;
      pager: Readonly<{ prev: number | null; next: number | null; offset: number }>;
    }>;

export type ListUserPages = (input: UserPageListInput) => Promise<UserPageListResult>;
export type UserPageListServices = Readonly<{ listUserPages: ListUserPages; listUserSubpages: ListUserPages }>;

export type UserPageListDependencies = PageListRelationDependencies &
  Readonly<{
    users: Pick<UserRepository, 'findByUsername'>;
    authorizer: PageListReadAuthorizer;
    pages: Pick<PageRepository, 'listByCreator' | 'listSubpagesByUserNamespace'>;
  }>;

// A suspended user is gone but the pages they wrote stay browseable, so only the other statuses (registered,
// invited, deleted) have no profile to list pages under.
const isListableStatus = (status: number | undefined): boolean => status === UserPublicStatus.ACTIVE || status === UserPublicStatus.SUSPENDED;

export const createUserPageListServices = (deps: UserPageListDependencies): UserPageListServices => {
  const listFor =
    (
      fetch: (
        target: Readonly<{ id: string; username: string }>,
        scope: PageListScope,
        window: Readonly<{ limit: number; offset: number }>,
      ) => Promise<PageListResult>,
    ): ListUserPages =>
    async ({ actorId, username, limit, offset }) => {
      const target = await deps.users.findByUsername(username);
      if (!target || !isListableStatus(target.status)) return { kind: 'user-not-found' };
      if (typeof target.username !== 'string' || target.username === '') throw new Error('a resolved user has no username');

      const scope = await deps.authorizer({ actorId, lifecycle: 'live' });
      if (scope.actorId !== actorId || scope.lifecycle !== 'live') throw new Error('the list scope was issued for another actor or lifecycle');

      const { rows, total } = await fetch({ id: target.id, username: target.username }, scope, { limit, offset });
      const enriched = await enrichPageListRows(deps, rows, actorId);
      return {
        kind: 'ok',
        rows: enriched,
        total,
        pager: { prev: offset > 0 ? Math.max(0, offset - limit) : null, next: offset + limit < total ? offset + limit : null, offset },
      };
    };

  return {
    listUserPages: listFor((target, scope, window) => deps.pages.listByCreator(target.id, scope, window)),
    // The prefix comes from the resolved row, never the route parameter, so a casing quirk in the URL cannot diverge from the stored path.
    listUserSubpages: listFor((target, scope, window) => deps.pages.listSubpagesByUserNamespace(`/user/${target.username}/`, scope, window)),
  };
};
