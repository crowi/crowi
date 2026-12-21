import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageChildDescendantRow, PageRepository } from 'src/repository/page-repository';
import type { PageChildUpdaterRow, UserRepository } from 'src/repository/user-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import { type ChildSegmentGroup, childPathPrefix, groupChildSegments, type PageChildrenDepth, storedUpdaterId } from 'src/service/page-children-grouping';
import { issuePageListScope, type ListAccessMap, type PageListAccessAuthorizer, type PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';

export type PageChildrenInput = Readonly<{
  actorId: string;
  path: string;
  depth: PageChildrenDepth;
  credential: CallerAccessCredential;
}>;

export type PageChildrenNode = Readonly<{
  group: ChildSegmentGroup;
  updater: PageChildUpdaterRow | null;
  pageAccess: PageCallerAccess | null;
  portalAccess: PageCallerAccess | null;
}>;

export type ListPageChildren = (input: PageChildrenInput) => Promise<readonly PageChildrenNode[]>;

export type PageChildrenDependencies = Readonly<{
  authorizer: PageListReadAuthorizer;
  pages: Pick<PageRepository, 'listChildDescendants'>;
  users: Pick<UserRepository, 'findPageChildUpdatersByIds'>;
  access: Pick<PageListAccessAuthorizer, 'projectCallerAccess'>;
}>;

const NO_ACCESS: ListAccessMap = new Map();

/**
 * The folders and pages below a path that the actor may read, down to `depth`, each with its last editor and the
 * actor's access to the node's own page and portal. One scan of the readable subtree feeds every node; the editors
 * are looked up once for the representatives only, and the access once for the output nodes' own rows. A failure of
 * the access projection nulls the access and keeps the nodes; any other failure propagates.
 */
export const createPageChildrenService =
  (deps: PageChildrenDependencies): ListPageChildren =>
  async ({ actorId, path, depth, credential }) => {
    const scope = await issuePageListScope(deps.authorizer, { actorId, lifecycle: 'live' });
    const prefix = childPathPrefix(path);
    const rows = await deps.pages.listChildDescendants(prefix, scope);
    const groups = groupChildSegments(prefix, depth, rows);
    if (groups.length === 0) return [];

    // The representative of a node is the only row whose editor is read; a falsy stored editor is none.
    const updaterIds = new Set<string>();
    for (const group of groups) {
      const id = group.representative === null ? null : storedUpdaterId(group.representative.storedUpdaterRef);
      if (id !== null) updaterIds.add(id);
    }
    const updaters = new Map<string, PageChildUpdaterRow>();
    if (updaterIds.size > 0) for (const updater of await deps.users.findPageChildUpdatersByIds([...updaterIds])) updaters.set(updater.id, updater);

    const accessRows = new Map<PageChildDescendantRow, PageChildDescendantRow>();
    for (const { leaf, portal } of groups) {
      if (leaf) accessRows.set(leaf, leaf);
      if (portal) accessRows.set(portal, portal);
    }
    let access: ListAccessMap = NO_ACCESS;
    if (accessRows.size > 0) {
      try {
        [access = NO_ACCESS] = await deps.access.projectCallerAccess([{ kind: 'children', scope, rows: [...accessRows.keys()] }], credential);
      } catch {
        access = NO_ACCESS;
      }
    }
    const accessOf = (row: PageChildDescendantRow | null): PageCallerAccess | null => (row === null ? null : (access.get(row.id) ?? null));

    return groups.map((group) => {
      const updaterId = group.representative === null ? null : storedUpdaterId(group.representative.storedUpdaterRef);
      return {
        group,
        updater: updaterId === null ? null : (updaters.get(updaterId) ?? null),
        pageAccess: accessOf(group.leaf),
        portalAccess: accessOf(group.portal),
      };
    });
  };
