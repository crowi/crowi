/**
 * Build an OpenSearch search request body from the SearchQuery shape
 * exposed by `@crowi/plugin-api`. The driver passes a parsed
 * keyword/phrase tree plus the viewer + grants from the original
 * SearchQuery; this module composes them into a single bool query.
 *
 * The wire shape is identical to Elasticsearch's query DSL (OpenSearch
 * forked from ES 7.10.2 and has kept the search API surface compatible),
 * so the builder is a 1:1 copy of `@crowi/plugin-search-elasticsearch`'s
 * builder for now. Kept private here rather than shared because the two
 * drivers may diverge in the future (e.g. OpenSearch's neural / k-NN
 * extensions) and hard-coupling them would block that.
 *
 * Design notes:
 *   - All filters are composed at the top-level `bool`. We never nest
 *     a second `bool` for the same operator type (must / filter /
 *     should / must_not), so the generated body is small and easy to
 *     diff in tests.
 *   - Authorization picks exactly one branch from
 *     `SearchQuery.authorization`, never OR-ing the two:
 *     legacy — a page is visible when public (a missing `grant` field is
 *     a legacy public page), when its `username` is the viewer's, or when
 *     `granted_users` contains the viewer id;
 *     model — a page is visible when its `effective_policy_id` is allowed
 *     or its `access_claim_key` is one of the claimed `pageId:policyId`
 *     pairs. Both are single `terms` clauses, so the clause count does
 *     not grow with the number of policies or claims.
 *     There is no administrator exception.
 *   - Type filter (portal / public / user) reproduces the legacy
 *     `path.raw` regex / prefix queries.
 */

import type { SearchAuthorizationFilter, SearchPageType, SearchPosition, SearchQueryGrants, SearchQueryViewer } from '@crowi/plugin-api';
import type { ParsedSearchQuery } from './parse-query';

// Page grant constants — mirror `packages/api/src/models/page.ts`.
// Hard-coded here because the plugin must not import from @crowi/api
// (that would invert the dependency direction and force a runner
// rebuild on every plugin change).
export const GRANT_PUBLIC = 1;
export const GRANT_RESTRICTED = 2;
export const GRANT_SPECIFIED = 3;
export const GRANT_OWNER = 4;

// TODO: By user's i18n setting, change boost or search target fields.
export const defaultKeywordQueryFields = ['path.ja^2', 'body.ja', 'path.en^1.2', 'body.en'];
// Not use "*.ja" fields here because we want to analyse (parse) phrase
// search words.
export const defaultPhraseQueryFields = ['path.raw^2', 'body'];

const portalQuery = { regexp: { 'path.raw': '.*/' } };
const userPathQuery = { prefix: { 'path.raw': '/user/' } };

export type FunctionScoreParams = {
  fieldValueFactor: {
    field: string;
    factor?: number;
    modifier?: 'log' | 'log1p' | 'log2p' | 'ln' | 'ln1p' | 'ln2p' | 'square' | 'sqrt' | 'reciprocal' | 'none';
    missing: number;
  };
  boostMode: 'multiply' | 'replace' | 'sum' | 'avg' | 'max' | 'min';
};

export interface BuildSearchBodyParams {
  parsed: ParsedSearchQuery;
  pathPrefix?: string;
  viewer?: SearchQueryViewer;
  authorization?: SearchAuthorizationFilter;
  grants?: SearchQueryGrants;
  functionScore?: FunctionScoreParams;
  from: number;
  size: number;
}

// Loose typing: the OpenSearch SDK accepts plain JSON for the request
// body, so we keep this internal type representation close to the wire
// format. Using `unknown` keeps the shape opaque; tests rely on
// snapshot equality rather than structural typing.
type OsQueryBody = Record<string, unknown>;

interface BoolBuckets {
  must: OsQueryBody[];
  filter: OsQueryBody[];
  should: OsQueryBody[];
  must_not: OsQueryBody[];
}

const emptyBuckets = (): BoolBuckets => ({ must: [], filter: [], should: [], must_not: [] });

const appendKeywords = (buckets: BoolBuckets, keywords: string[], operator: 'and' | 'or', kind: 'must' | 'must_not'): void => {
  if (keywords.length === 0) return;
  buckets[kind].push({
    multi_match: {
      query: keywords.join(' '),
      fields: defaultKeywordQueryFields,
      operator,
    },
  });
};

const appendPhrases = (buckets: BoolBuckets, phrases: string[], operator: 'and' | 'or', kind: 'must' | 'must_not'): void => {
  for (const phrase of phrases) {
    buckets[kind].push({
      multi_match: {
        type: 'phrase',
        query: phrase,
        fields: defaultPhraseQueryFields,
        operator,
      },
    });
  }
};

const appendTypeFilter = (buckets: BoolBuckets, type: SearchPageType): void => {
  switch (type) {
    case 'portal':
      buckets.must_not.push(userPathQuery);
      buckets.filter.push(portalQuery);
      return;
    case 'public':
      buckets.must_not.push(userPathQuery);
      buckets.must_not.push(portalQuery);
      return;
    case 'user':
      buckets.filter.push(userPathQuery);
      return;
  }
};

// A `prefix` query, not a `wildcard` one: a page path may contain `*`, `?` and backslashes, which a wildcard pattern reads
// as syntax and would turn into a search of another subtree.
const appendPathPrefix = (buckets: BoolBuckets, pathPrefix: string): void => {
  const trimmed = pathPrefix.endsWith('/') ? pathPrefix.slice(0, -1) : pathPrefix;
  buckets.filter.push({
    prefix: {
      'path.raw': `${trimmed}/`,
    },
  });
};

/** `"<pageId>:<policyId>"` — the same encoding the indexer writes to `access_claim_key`. */
export const accessClaimKey = (pageId: string, policyId: string): string => `${pageId}:${policyId}`;

const MATCH_NONE = { bool: { must_not: [{ match_all: {} }] } };

const appendGrantFilter = (buckets: BoolBuckets, viewer?: SearchQueryViewer, authorization?: SearchAuthorizationFilter): void => {
  if (!viewer) {
    // Anonymous viewer: only public pages, whatever the authorization says.
    buckets.filter.push({ match: { grant: GRANT_PUBLIC } });
    return;
  }

  if (!authorization || authorization.authority === 'legacy') {
    buckets.filter.push({
      bool: {
        should: [
          { term: { grant: GRANT_PUBLIC } },
          { bool: { must_not: [{ exists: { field: 'grant' } }] } },
          { term: { username: viewer.username } },
          { term: { granted_users: viewer.id } },
        ],
        minimum_should_match: 1,
      },
    });
    return;
  }

  if (authorization.modelState !== 'ready') {
    throw new Error('model authorization is unavailable; refusing to search.');
  }
  const should: Record<string, unknown>[] = [];
  if (authorization.allowedPolicyIds.length > 0) {
    should.push({ terms: { effective_policy_id: authorization.allowedPolicyIds } });
  }
  if (authorization.allowedClaims.length > 0) {
    should.push({ terms: { access_claim_key: authorization.allowedClaims.map((c) => accessClaimKey(c.pageId, c.policyId)) } });
  }
  buckets.filter.push(should.length > 0 ? { bool: { should, minimum_should_match: 1 } } : MATCH_NONE);
};

/** The keyword, path, type and authorization clauses shared by the ranked and the time-sorted search. */
function buildSearchBool(params: Pick<BuildSearchBodyParams, 'parsed' | 'pathPrefix' | 'viewer' | 'authorization' | 'grants'>): BoolBuckets {
  const { parsed, pathPrefix, viewer, authorization, grants } = params;
  const buckets = emptyBuckets();

  appendKeywords(buckets, parsed.keywords.positive, 'and', 'must');
  appendKeywords(buckets, parsed.keywords.negative, 'or', 'must_not');
  appendPhrases(buckets, parsed.phrases.positive, 'and', 'must');
  appendPhrases(buckets, parsed.phrases.negative, 'or', 'must_not');

  if (pathPrefix) {
    appendPathPrefix(buckets, pathPrefix);
  }

  if (grants?.types && grants.types.length > 0) {
    // Multiple types are OR-combined as separate `should` clauses.
    if (grants.types.length === 1) {
      appendTypeFilter(buckets, grants.types[0]);
    } else {
      const typeShoulds: OsQueryBody[] = grants.types.map((t) => {
        const inner = emptyBuckets();
        appendTypeFilter(inner, t);
        return { bool: pruneBool(inner) };
      });
      buckets.filter.push({
        bool: { should: typeShoulds, minimum_should_match: 1 },
      });
    }
  }

  appendGrantFilter(buckets, viewer, authorization);

  return buckets;
}

/**
 * Build the OpenSearch search request body. Returns an object suitable
 * for `client.search({ index, body })`.
 */
export function buildSearchBody(params: BuildSearchBodyParams): {
  from: number;
  size: number;
  sort: Array<Record<string, unknown>>;
  track_total_hits: true;
  highlight: Record<string, unknown>;
  query: Record<string, unknown>;
  _source: string[];
} {
  const { functionScore, from, size } = params;

  const baseQuery: Record<string, unknown> = { bool: pruneBool(buildSearchBool(params)) };

  const query = functionScore
    ? {
        function_score: {
          query: baseQuery,
          field_value_factor: functionScore.fieldValueFactor,
          boost_mode: functionScore.boostMode,
        },
      }
    : baseQuery;

  return {
    from,
    size,
    sort: [{ _score: 'desc' }],
    // An exact count, never the default 10k lower bound.
    track_total_hits: true,
    highlight: {
      pre_tags: ['<mark>'],
      post_tags: ['</mark>'],
      fields: {
        'path.ja': {},
        'body.ja': {},
        body: {},
      },
    },
    query,
    _source: ['path', 'bookmark_count', 'username', 'grant'],
  };
}

export interface BuildTimeSortedSearchBodyParams extends Pick<BuildSearchBodyParams, 'parsed' | 'pathPrefix' | 'viewer' | 'authorization' | 'grants'> {
  size: number;
  /** Only positions strictly older than this one. */
  after?: SearchPosition;
  /** Inclusive upper bound of `updated_at`. */
  updatedAtMax?: string;
}

/** Whether the query has a term a page must contain. */
export const hasPositiveTerm = (parsed: ParsedSearchQuery): boolean => parsed.keywords.positive.length > 0 || parsed.phrases.positive.length > 0;

/**
 * The newest-first search: the same bool clauses as the ranked search, ordered
 * by `(updated_at, page_id)` and walked with `search_after`. Only documents the
 * indexer marked as carrying a real update date take part. A query without a
 * positive term matches nothing.
 */
export function buildTimeSortedSearchBody(params: BuildTimeSortedSearchBodyParams): {
  size: number;
  sort: Array<Record<string, 'desc'>>;
  search_after?: [number, string];
  track_total_hits: false;
  query: Record<string, unknown>;
  _source: string[];
} {
  const { parsed, size, after, updatedAtMax } = params;
  const buckets = buildSearchBool(params);
  buckets.filter.push({ exists: { field: 'updated_at' } }, { exists: { field: 'page_id' } }, { term: { feed_time_eligible: true } });
  if (updatedAtMax !== undefined) buckets.filter.push({ range: { updated_at: { lte: updatedAtMax } } });
  if (!hasPositiveTerm(parsed)) buckets.filter.push(MATCH_NONE);

  return {
    size,
    sort: [{ updated_at: 'desc' }, { page_id: 'desc' }],
    ...(after ? { search_after: [Date.parse(after.updatedAt), after.id] as [number, string] } : {}),
    track_total_hits: false,
    query: { bool: pruneBool(buckets) },
    _source: ['path'],
  };
}

/**
 * Strip empty arrays so the wire body stays compact. OpenSearch
 * accepts an empty bool clause but it pollutes snapshots.
 */
function pruneBool(buckets: BoolBuckets): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (buckets.must.length > 0) out.must = buckets.must;
  if (buckets.filter.length > 0) out.filter = buckets.filter;
  if (buckets.should.length > 0) out.should = buckets.should;
  if (buckets.must_not.length > 0) out.must_not = buckets.must_not;
  return out;
}
