import type { Page, PageListRow, PageWithRevision, RevisionListRow } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';

// Detail pages and list rows share these fields; a list row's revision has no body.
type DisplayUserSource = Pick<Page | PageWithRevision | PageListRow, 'creator' | 'lastUpdateUser'> & {
  revision?: string | Pick<RevisionListRow, 'author'> | null;
};

/**
 * Resolve the user to credit for a page: the last editor, else the
 * creator, else the revision author. Populated user fields may arrive as
 * bare ObjectId strings; only the object form carries name / image /
 * username, so the string form is treated as "not resolvable here" and
 * skipped. Returns `null` when none is populated.
 *
 * Accepts the bare `Page` shape too (not just `PageWithRevision`) —
 * `revision` there is `string | Revision | undefined` (unpopulated list /
 * search responses often carry just the ObjectId string), so it gets the
 * same populated-object guard as `creator` / `lastUpdateUser` before its
 * `.author` is read.
 *
 * Shared by the portal header, the page meta-chip row, and every
 * page-list row (`PageListItem`) so the "who touched this page"
 * precedence stays identical across surfaces.
 */
export function resolveDisplayUser(page: DisplayUserSource) {
  const creator = typeof page.creator === 'object' && page.creator ? page.creator : null;
  const lastUpdateUser = typeof page.lastUpdateUser === 'object' && page.lastUpdateUser ? page.lastUpdateUser : null;
  const revision = typeof page.revision === 'object' && page.revision ? page.revision : null;
  const author = revision?.author ?? null;
  return lastUpdateUser ?? creator ?? author;
}

/** The identity fields a user object carries on the wire; `deleted` marks a logically deleted account whose profile is blank. */
export type DisplayIdentity = { name?: string | null; username?: string | null; image?: string | null; deleted?: true };

export function isDeletedDisplayUser(user: DisplayIdentity | null | undefined): boolean {
  return user?.deleted === true;
}

/** A deleted user shows the shared label only; every other user shows name, then username, then `fallback`. */
export function displayUserName(user: DisplayIdentity, fallback = ''): string {
  if (isDeletedDisplayUser(user)) return m['users.deleted_user']();
  return user.name || user.username || fallback;
}

/** The profile link, only for a user that is not deleted and has a username. */
export function displayUserHref(user: DisplayIdentity): string | null {
  if (isDeletedDisplayUser(user) || !user.username) return null;
  return `/user/${user.username}`;
}
