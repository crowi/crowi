/**
 * The ordered permission levels of the page authorization model. `none` is
 * only meaningful as an exact-user override binding: it lowers a user below
 * whatever their Roles and the system grant. A dependency-free leaf so the
 * validator, the evaluator and the facade share one ordering.
 */
export const PAGE_PERMISSION_LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;

export type PagePermissionLevel = (typeof PAGE_PERMISSION_LEVELS)[number];

const LEVEL_RANK: Record<PagePermissionLevel, number> = { none: 0, read: 1, comment: 2, edit: 3, manage: 4 };

/** Negative when `a` is below `b`, zero when equal, positive when `a` is above `b`. */
export function compareLevel(a: PagePermissionLevel, b: PagePermissionLevel): number {
  return LEVEL_RANK[a] - LEVEL_RANK[b];
}

export function isPagePermissionLevel(value: unknown): value is PagePermissionLevel {
  return typeof value === 'string' && Object.hasOwn(LEVEL_RANK, value);
}

export function maxLevel(a: PagePermissionLevel, b: PagePermissionLevel): PagePermissionLevel {
  return compareLevel(a, b) >= 0 ? a : b;
}
