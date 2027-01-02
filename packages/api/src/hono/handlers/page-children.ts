import type { ListPageChildrenResponse } from '@crowi/api-contract';

import type { ListPageChildren, PageChildrenInput, PageChildrenNode } from 'src/service/page-children';
import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';

export const toPageChildrenResponse = (nodes: readonly PageChildrenNode[]): ListPageChildrenResponse => ({
  children: nodes.map(({ group, updater, pageAccess, portalAccess }) => ({
    segment: group.segment,
    path: group.path,
    isPage: group.leaf !== null,
    hasPortal: group.portal !== null,
    ...(group.leaf !== null ? { contentType: group.leaf.contentType ?? ('markdown' as const) } : {}),
    count: group.count,
    lastUpdatedAt: toISOStringOrNull(group.representative?.storedUpdatedAt as Date | string | null | undefined),
    updater: updater === null ? null : toNormalizedPageUser(updater),
    pageAccess,
    portalAccess,
  })),
});

// Failures are deliberately not caught here: the registration keeps one try/catch around this call and the
// `c.json` serialization, so a failure in either lands on the same empty tree.
export const handlePageChildren = async (input: PageChildrenInput, list: ListPageChildren): Promise<ListPageChildrenResponse> =>
  toPageChildrenResponse(await list(input));
