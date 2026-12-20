import { mongo, type QueryFilter, Types } from 'mongoose';
import type { PageDocument } from 'src/models/page';
import type { PageViewer } from 'src/service/page-authorization-read';
import type { ModelDecisionOptions } from 'src/service/page-authorization-evaluator';
import type { ReadLifecycle } from 'src/service/page-authorization';
import type { PageListAuthorizationSets, PageListReadScope } from 'src/service/page-list-read-scope';
import { AuthorizationModelError } from './authorization-model-support';
import type { PagePermissionLevel } from './page-permission-level';
import { buildReadEvidenceClause } from './page-read-evidence';
import { isDraftStatusHiddenFrom, visiblePageGrantOr } from './page-visibility';

/**
 * The Mongo conditions every read-level list is built from. The authorization (which decides who may read what) and
 * the repositories (which run the queries) both import this leaf, so a condition is written once.
 */

export const POLICY_ID_INLINE_CHUNK = 2048;
export const CLAIM_PAIR_INLINE_CHUNK = 512;

export const chunked = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

export const LIFECYCLE_STATUSES: Record<ReadLifecycle, readonly (string | null)[]> = {
  live: [null, 'published'],
  any: [null, 'published', 'deleted', 'wip', 'deprecated'],
  // The internal recipient lifecycle: everything a reader could reach except trash.
  notification: [null, 'published', 'wip', 'deprecated'],
};

/**
 * The positive lifecycle whitelist, shared by point decisions and query clauses so they cannot drift:
 * a status is visible only if it is listed (or it is the actor's own draft). A status added later is
 * hidden until listed here, which is a false negative rather than a leak.
 */
export function isHiddenByLifecycle(
  evidence: { status: string | null; creator: Types.ObjectId | null },
  actorId: Types.ObjectId,
  lifecycle: ReadLifecycle,
): boolean {
  if (evidence.status === 'draft') return isDraftStatusHiddenFrom('draft', evidence.creator, actorId);
  return !LIFECYCLE_STATUSES[lifecycle].includes(evidence.status);
}

export function buildLifecycleClause(actorId: Types.ObjectId, lifecycle: ReadLifecycle): Record<string, unknown> {
  return { $or: [{ status: { $in: [...LIFECYCLE_STATUSES[lifecycle]] } }, { status: 'draft', creator: actorId }] };
}

/** Everything an authorization fragment (chunks, transition and lifecycle clauses) may add to a query, in BSON bytes. */
export const MAX_AUTHORIZATION_QUERY_BSON_BYTES = 8 * 1024 * 1024;

/** The authorization fragment of a query grew past its byte budget. Nothing was truncated and nothing was sent. */
export class AuthorizationQueryTooLargeError extends AuthorizationModelError {
  constructor() {
    super('query-too-large', 'authorization query fragment exceeds its size budget');
  }
}

export function measureAuthorizationFragmentBytes(fragment: object): number {
  return mongo.BSON.calculateObjectSize(fragment as mongo.Document);
}

/**
 * Refuse a fragment over budget instead of cutting clauses off: a truncated authorization clause would
 * silently widen or narrow what a query returns. The complete command a consumer sends is measured by
 * that consumer; this covers the authorization fragment it composes from.
 */
export function assertAuthorizationFragmentWithinBudget(fragment: object): void {
  if (measureAuthorizationFragmentBytes(fragment) > MAX_AUTHORIZATION_QUERY_BSON_BYTES) throw new AuthorizationQueryTooLargeError();
}

export const MATCH_NOTHING = { _id: { $in: [] } } as unknown as QueryFilter<PageDocument>;

/**
 * The legacy list/count filter: real Pages only (no redirect stub), no Page in an authorization transition,
 * readable under the legacy grant rule, inside the lifecycle whitelist — always one `$and`, in this order. A
 * read-level viewer ends it with the read-evidence clause.
 */
export function legacyReadFilter(
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  lifecycle: ReadLifecycle,
  opts: { readEntry?: true } = {},
): QueryFilter<PageDocument> {
  if (level === 'none') return MATCH_NOTHING;
  const clauses: Record<string, unknown>[] = [
    { redirectTo: null },
    { accessPolicyTransition: null },
    { $or: visiblePageGrantOr(actorId) },
    buildLifecycleClause(actorId, lifecycle),
  ];
  if (opts.readEntry) clauses.push(buildReadEvidenceClause());
  return { $and: clauses } as unknown as QueryFilter<PageDocument>;
}

/**
 * The query predicate for one set of authorization sets: real Pages, no transition marker, inside the lifecycle
 * whitelist, and either under a policy the actor's principals earn outright or exactly one claimed Page under its
 * current policy. Every clause is an equality on state the point decision reads, which is what keeps the two equal.
 */
export function buildModelReadFilterFromSets(
  actorId: Types.ObjectId,
  sets: PageListAuthorizationSets,
  opts: ModelDecisionOptions = {},
): QueryFilter<PageDocument> {
  const arms: Record<string, unknown>[] = [];
  for (const chunk of chunked(sets.allowedPolicyIds, POLICY_ID_INLINE_CHUNK)) {
    arms.push({ effectiveAccessPolicyId: { $in: chunk.map((id) => new Types.ObjectId(id)) } });
  }
  for (const chunk of chunked(sets.allowedClaims, CLAIM_PAIR_INLINE_CHUNK)) {
    arms.push({
      $or: chunk.map((pair) => ({ _id: new Types.ObjectId(pair.pageId), redirectTo: null, effectiveAccessPolicyId: new Types.ObjectId(pair.policyId) })),
    });
  }
  if (arms.length === 0) return { _id: { $in: [] } } as QueryFilter<PageDocument>;
  const clauses: Record<string, unknown>[] = [
    { redirectTo: null },
    { accessPolicyTransition: null },
    buildLifecycleClause(actorId, opts.lifecycle ?? 'live'),
    { $or: arms },
  ];
  if (opts.readEntry) clauses.push(buildReadEvidenceClause());
  return { $and: clauses } as unknown as QueryFilter<PageDocument>;
}

/** The filter of an issued scope, at read level with read-entry on. A denial matches nothing. */
export function buildPageListReadFilter(scope: PageListReadScope): QueryFilter<PageDocument> {
  const actorId = new Types.ObjectId(scope.actorId);
  switch (scope.kind) {
    case 'legacy':
      return legacyReadFilter(actorId, 'read', scope.lifecycle, { readEntry: true });
    case 'model':
      return buildModelReadFilterFromSets(actorId, scope, { lifecycle: scope.lifecycle, readEntry: true });
    case 'denied':
      return MATCH_NOTHING;
  }
}

/** The viewer the existing statics take, from an issued scope. No authorization is read here. */
export function pageListScopeToViewer(scope: PageListReadScope): PageViewer {
  return { id: new Types.ObjectId(scope.actorId), readFilter: buildPageListReadFilter(scope), authority: scope.authority };
}
