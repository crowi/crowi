/**
 * Build the MongoDB filter that the `'mongo'` search driver runs against
 * the `Page` collection, plus the small helpers that the driver reuses
 * for the `Revision` body lookup.
 *
 * The driver searches live data — there is no separate search index — so
 * the filter must reproduce the visibility rules that the rest of the app
 * applies when reading pages. Everything is expressed as plain Mongo query
 * conditions (`$regex`, `$or`, `$in`, ...) so the generated filter stays
 * easy to assert in unit tests without touching a real database.
 *
 * Design notes:
 *   - Authorization picks exactly one branch from `SearchQuery.authorization`:
 *     the legacy grant filter (mirrors `visiblePageGrantOr` in
 *     `packages/api/src/models/page-visibility.ts`: a non-public page is
 *     hidden unless the viewer created it or is listed in `grantedUsers`)
 *     or the model filter (the page's effective policy is allowed, or its
 *     exact `(pageId, policyId)` pair is claimed). The two are never OR-ed.
 *     Anonymous viewers see public pages only. There is no admin exception.
 *   - Only published / legacy-null status, non-redirect pages outside an
 *     access transition are searchable, matching the API's search
 *     hydration. The search route has no per-viewer draft filter, so every
 *     draft is excluded (matching the ES driver's `shouldIndex`).
 *   - Type filter (portal / public / user) reproduces the legacy
 *     path-shape rules as `$regex` / prefix conditions.
 */

import type { SearchAuthorizationFilter, SearchPageType, SearchQueryViewer } from '@crowi/plugin-api';

// Page grant constants — mirror `packages/api/src/models/page.ts`.
// Hard-coded here because the plugin must not import from @crowi/api
// (that would invert the dependency direction and force a runner
// rebuild on every plugin change).
export const GRANT_PUBLIC = 1;
export const GRANT_RESTRICTED = 2;
export const GRANT_SPECIFIED = 3;
export const GRANT_OWNER = 4;

// Page status values — mirror `packages/api/src/models/page.ts`.
export const STATUS_PUBLISHED = 'published';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/** Clamp a requested page size into the [1, MAX_LIMIT] range. */
export function clampLimit(limit?: number): number {
  if (!limit || limit < 1) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}

/** 1-based page → zero-based skip. */
export function pageToSkip(page: number | undefined, limit: number): number {
  const p = page && page > 0 ? page : 1;
  return (p - 1) * limit;
}

/**
 * Escape a user-supplied string so it can be embedded into a `$regex`
 * verbatim (treating every char literally — this is substring search,
 * not a regex DSL exposed to the user).
 */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `RegExp` matching the query as a case-insensitive substring. Returns
 * `null` for an empty / whitespace-only query so the caller can decide to
 * return zero hits without running a collection scan.
 */
export function keywordRegex(q: string): RegExp | null {
  const trimmed = q.trim();
  if (trimmed === '') return null;
  return new RegExp(escapeRegex(trimmed), 'i');
}

type MongoCondition = Record<string, unknown>;

/**
 * Legacy `$or` clause restricting results to pages the viewer may read.
 * Mirrors `visiblePageGrantOr`; a legacy-null grant is public.
 */
export function grantFilter(viewer?: SearchQueryViewer): MongoCondition[] {
  if (!viewer) {
    return [{ grant: null }, { grant: GRANT_PUBLIC }];
  }
  return [
    { grant: null },
    { grant: GRANT_PUBLIC },
    { grant: GRANT_RESTRICTED, grantedUsers: viewer.id },
    { grant: GRANT_SPECIFIED, grantedUsers: viewer.id },
    { grant: GRANT_OWNER, grantedUsers: viewer.id },
    // The creator can always find their own restricted / owner pages even
    // if they are not listed in grantedUsers.
    { grant: { $ne: GRANT_PUBLIC }, creator: viewer.id },
  ];
}

/** Matches no document. */
export const MATCH_NONE: MongoCondition = { _id: { $in: [] } };

/**
 * The single authorization condition for a query. Legacy authority (or no
 * authorization at all) uses the legacy grant filter; model authority uses
 * only the policy / claim sets, so a page without an effective policy never
 * matches it. A claim matches its exact `(pageId, policyId)` pair only.
 */
export function authorizationFilter(viewer?: SearchQueryViewer, authorization?: SearchAuthorizationFilter): MongoCondition {
  if (!viewer || !authorization || authorization.authority === 'legacy') {
    return { $or: grantFilter(viewer) };
  }
  if (authorization.modelState !== 'ready') {
    throw new Error('@crowi/plugin-search-mongo: model authorization is unavailable; refusing to search.');
  }
  const or: MongoCondition[] = [];
  if (authorization.allowedPolicyIds.length > 0) {
    or.push({ effectiveAccessPolicyId: { $in: authorization.allowedPolicyIds } });
  }
  for (const claim of authorization.allowedClaims) {
    or.push({ _id: claim.pageId, effectiveAccessPolicyId: claim.policyId });
  }
  return or.length > 0 ? { $or: or } : MATCH_NONE;
}

/**
 * Per-type path condition.
 *   - `portal`: path ends with `/`, excluding `/user/*`
 *   - `public`: path does NOT end with `/`, excluding `/user/*`
 *   - `user`:   `/user/*` prefix
 */
export function typeFilter(type: SearchPageType): MongoCondition {
  switch (type) {
    case 'portal':
      return { path: { $regex: /\/$/ }, $nor: [{ path: { $regex: /^\/user\// } }] };
    case 'public':
      return { path: { $not: /\/$/ }, $nor: [{ path: { $regex: /^\/user\// } }] };
    case 'user':
      return { path: { $regex: /^\/user\// } };
  }
}

/** Prefix condition. Normalises a trailing slash, then anchors `^prefix/`. */
export function pathPrefixFilter(pathPrefix: string): MongoCondition {
  const trimmed = pathPrefix.endsWith('/') ? pathPrefix.slice(0, -1) : pathPrefix;
  return { path: { $regex: new RegExp(`^${escapeRegex(trimmed)}/`) } };
}

export interface BuildPageFilterParams {
  /** Keyword regex (case-insensitive substring). Null = no path match. */
  keyword: RegExp | null;
  viewer?: SearchQueryViewer;
  authorization?: SearchAuthorizationFilter;
  type?: SearchPageType;
  pathPrefix?: string;
  /** When true, the filter constrains `path` to the keyword too. */
  matchPath: boolean;
}

/**
 * Compose the base visibility + scope filter shared by the path-match and
 * body-match passes. `matchPath` toggles whether the keyword is applied to
 * `path` (the path / title pass) or left out (the body pass narrows by
 * `_id` separately).
 */
export function buildPageFilter(params: BuildPageFilterParams): MongoCondition {
  const { keyword, viewer, authorization, type, pathPrefix, matchPath } = params;
  const and: MongoCondition[] = [];

  // `null` also matches a missing field, so a legacy page without `status`,
  // `redirectTo` or `accessPolicyTransition` stays searchable, while any
  // non-null redirect (the empty string included) is excluded.
  and.push({ status: { $in: [null, STATUS_PUBLISHED] } });
  and.push({ redirectTo: null });
  and.push({ accessPolicyTransition: null });

  if (matchPath && keyword) {
    and.push({ path: { $regex: keyword } });
  }

  and.push(authorizationFilter(viewer, authorization));

  if (type) {
    and.push(typeFilter(type));
  }

  if (pathPrefix) {
    and.push(pathPrefixFilter(pathPrefix));
  }

  return and.length === 1 ? and[0] : { $and: and };
}

export interface BuildTimeSortedPageFilterParams extends Omit<BuildPageFilterParams, 'keyword' | 'matchPath'> {
  /** Inclusive upper bound of `updatedAt`. */
  updatedAtMax?: Date;
  /** Only positions strictly older than this `(updatedAt, _id)` pair. */
  after?: { updatedAt: Date; id: string };
}

/**
 * The base page filter of the time-sorted walk: the same visibility and scope
 * rules as `buildPageFilter`, over pages with a stored date `updatedAt`, in
 * the `(updatedAt, _id)` keyset below `after`.
 */
export function buildTimeSortedPageFilter(params: BuildTimeSortedPageFilterParams): MongoCondition {
  const { updatedAtMax, after, ...scope } = params;
  const base = buildPageFilter({ ...scope, keyword: null, matchPath: false });
  const and: MongoCondition[] = [base, { updatedAt: { $type: 'date', ...(updatedAtMax ? { $lte: updatedAtMax } : {}) } }];
  if (after) {
    and.push({ $or: [{ updatedAt: { $lt: after.updatedAt } }, { updatedAt: after.updatedAt, _id: { $lt: after.id } }] });
  }
  return { $and: and };
}
