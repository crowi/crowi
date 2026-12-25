import { type QueryFilter, Types } from 'mongoose';

import type { PageDocument } from 'src/models/page';
import { buildPageListReadFilter } from 'src/models/page-list-read-filter';
import type { FeedPosition } from 'src/service/feed-cursor';
import type { FeedPathPlanValue, FeedQueryClause, FeedQueryPlan } from 'src/service/feed-query-plan';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { type PageTypePathPredicate, pageTypeFilter } from 'src/util/page-type';
import { escapeRegExp } from 'src/util/regex';

import { positionBoundFilter } from './position-bound';

export const FEED_QUERY_MAX_TIME_MS = 2000;
/** The server error code of a query that ran past `maxTimeMS`. */
export const MAX_TIME_MS_EXPIRED = 50;
export const FEED_PAGE_SORT = { updatedAt: -1, _id: -1 } as const;

type Filter = Record<string, unknown>;

const anyOf = (filters: Filter[]): Filter => (filters.length === 1 ? filters[0] : { $or: filters });

// Every repeated group starts with a literal `/` its body cannot match, so matching is linear in the path length.
const pathFilter = (value: FeedPathPlanValue): Filter => {
  if (value.op === 'exact') return { path: value.path };
  const head = value.segments.map((segment) => (segment === '*' ? '/[^/]+' : `/${escapeRegExp(segment)}`)).join('');
  return { path: { $regex: new RegExp(`^${head}(?:/.*)?$`) } };
};

const depthExpression = (min: number | undefined, max: number | undefined): RegExp => {
  if (max === 0) return /^\/$/;
  if (max === undefined) return new RegExp(`^(?:/[^/]+){${min}}`);
  return new RegExp(`^(?:/[^/]+){${min ?? 0},${max}}/?$`);
};

const startsWith = (prefix: string): RegExp => new RegExp(`^${escapeRegExp(prefix)}`);
const endsWith = (suffix: string): RegExp => new RegExp(`${escapeRegExp(suffix)}$`);

const predicateFilter = (predicate: PageTypePathPredicate): Filter => {
  switch (predicate.kind) {
    case 'path-prefix':
      return { path: { $regex: startsWith(predicate.prefix) } };
    case 'path-not-prefix':
      return { $nor: [{ path: { $regex: startsWith(predicate.prefix) } }] };
    case 'path-suffix':
      return { path: { $regex: endsWith(predicate.suffix) } };
    case 'path-not-suffix':
      return { path: { $not: endsWith(predicate.suffix) } };
  }
};

const clauseFilter = (clause: FeedQueryClause): Filter => {
  switch (clause.kind) {
    case 'path':
      return anyOf(clause.values.map(pathFilter));
    case 'depth':
      return { path: { $regex: depthExpression(clause.min, clause.max) } };
    case 'user':
      return { [clause.field]: { $in: clause.userIds.map((id) => new Types.ObjectId(id)) } };
    case 'time':
      return { [clause.field]: { ...(clause.after ? { $gte: clause.after } : {}), ...(clause.before ? { $lte: clause.before } : {}) } };
    case 'pageType':
      return anyOf(
        clause.types.map((type) => {
          const predicates = pageTypeFilter(type).map(predicateFilter);
          return predicates.length === 1 ? predicates[0] : { $and: predicates };
        }),
      );
  }
};

export type FeedPageFilterInput = Readonly<{ scope: PageListReadScope; plan: FeedQueryPlan; cursor?: FeedPosition; since?: FeedPosition }>;

export const buildFeedPageFilter = ({ scope, plan, cursor, since }: FeedPageFilterInput): QueryFilter<PageDocument> => {
  const clauses: Filter[] = [
    buildPageListReadFilter(scope) as Filter,
    // Feed lifecycle: published real Pages only, the viewer's own draft included in none.
    { redirectTo: null, status: { $in: [null, 'published'] } },
    // A non-Date `updatedAt` (legacy string) matches neither bound, so it is left out of the selection altogether.
    { $or: [{ updatedAt: { $type: 'date' } }, { updatedAt: null }] },
    ...plan.match.map(clauseFilter),
  ];
  if (plan.exclude.length > 0) clauses.push({ $nor: plan.exclude.map(clauseFilter) });
  if (cursor) clauses.push(positionBoundFilter(cursor, 'older'));
  if (since) clauses.push(positionBoundFilter(since, 'newer'));
  return { $and: clauses } as unknown as QueryFilter<PageDocument>;
};

type FeedCandidateFilterInput = FeedPageFilterInput & Readonly<{ candidates: readonly Readonly<{ updatedAt: Date; id: string }>[]; upperBound: Date }>;

/** The feed selection narrowed to the candidates, each at the exact `updatedAt` the search driver reported. */
export const buildFeedCandidateFilter = ({ candidates, upperBound, ...selection }: FeedCandidateFilterInput): QueryFilter<PageDocument> =>
  ({
    $and: [
      buildFeedPageFilter(selection),
      { $or: candidates.map(({ id, updatedAt }) => ({ _id: new Types.ObjectId(id), updatedAt })) },
      { updatedAt: { $type: 'date', $lte: upperBound } },
    ],
  }) as unknown as QueryFilter<PageDocument>;

/** The same read conditions without a definition: whether a position may be handed out as a cursor. */
export const buildReadableFeedPositionsFilter = (input: Omit<FeedCandidateFilterInput, 'plan'>): QueryFilter<PageDocument> =>
  buildFeedCandidateFilter({ ...input, plan: { match: [], exclude: [] } });

export const buildFeedPageOptions = (limit: number) => ({ sort: FEED_PAGE_SORT, fetchLimit: limit + 1, maxTimeMS: FEED_QUERY_MAX_TIME_MS });
