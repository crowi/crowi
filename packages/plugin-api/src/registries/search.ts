/**
 * Document shape passed to `index()`. Mirrors the fields the legacy
 * search service indexes (path / body / title / tags / metadata).
 * Drivers may project a subset; `id` and `body` are required.
 */
export interface SearchableDoc {
  id: string;
  path: string;
  body: string;
  /** Optional human-friendly title (often derived from the first heading). */
  title?: string;
  tags?: string[];
  /**
   * Free-form metadata for driver-specific use. Not searchable through
   * the contract; drivers that want to surface custom fields should
   * declare them in their own configSchema.
   *
   * Authorization keys set by core, one snapshot of the page:
   * - `effective_policy_id`: the page's effective access policy id
   * - `access_generation`: the page's access generation (a safe integer)
   * - `access_claim_key`: `"<pageId>:<policyId>"`, the value
   *   {@link SearchAuthorizationFilter.allowedClaims} pairs are encoded to
   * All three are omitted when the page has no effective policy.
   */
  meta?: Record<string, unknown>;
}

/**
 * Page-type filter. Mirrors the legacy ES Searcher's portal/public/user
 * filter, generalised so future drivers (Mongo, Meilisearch, Algolia)
 * can implement them with their own backend semantics.
 *
 * - `portal`: directory-style pages (path ends with `/`), excluding `/user/*`
 * - `public`: leaf pages (path does not end with `/`), excluding `/user/*`
 * - `user`:   `/user/*` pages
 */
export type SearchPageType = 'portal' | 'public' | 'user';

/**
 * The viewer running the search. Drivers consult this to apply the
 * legacy grant filter: pages with `GRANT_OWNER` / `GRANT_RESTRICTED` /
 * `GRANT_SPECIFIED` are only visible to their creator or listed users.
 * There is no administrator exception: an administrator searches under
 * the same filter as everyone else.
 */
export interface SearchQueryViewer {
  /** Mongo ObjectId string of the user. */
  id: string;
  username: string;
}

/**
 * The authorization core has already resolved for the viewer at `level`.
 * A driver applies exactly one branch, chosen by `authority`:
 *
 * - `legacy`: the legacy grant filter built from `viewer` only; the model
 *   sets below never widen it, whatever `modelState` says.
 * - `model` + `modelState: 'ready'`: a page matches when its effective
 *   policy id is in `allowedPolicyIds`, or when its `(pageId, policyId)`
 *   pair is one of `allowedClaims`. Both empty means match nothing. A
 *   claim never matches by page id or policy id alone.
 * - `model` + `modelState: 'unavailable'`: a contract violation; the
 *   driver throws instead of falling back to the legacy filter.
 *
 * Drivers never evaluate Roles, overrides or permission precedence, and
 * never truncate either set.
 */
export interface SearchAuthorizationFilter {
  level: 'read' | 'comment' | 'edit' | 'manage';
  authority: 'legacy' | 'model';
  allowedPolicyIds: string[];
  allowedClaims: Array<{ pageId: string; policyId: string }>;
  modelState: 'ready' | 'unavailable';
}

export interface SearchQueryGrants {
  /** Restrict results to one or more page types. */
  types?: SearchPageType[];
}

/**
 * A position in the `updatedAtDesc` order. Positions compare by `updatedAt`
 * (epoch milliseconds) and then by `id`, both descending.
 */
export interface SearchPosition {
  /** UTC ISO-8601 instant with millisecond precision. */
  updatedAt: string;
  /** Lowercase 24 hex page id. */
  id: string;
}

export interface SearchDriverCapabilities {
  /** The driver serves `sort: 'updatedAtDesc'`. */
  timeSort?: boolean;
  /**
   * How long a saved page may take to show up in the time-sorted sequence.
   * Omitted means 0.
   */
  indexLagMs?: number;
  /** Why `timeSort` is not available, for operator-facing guidance only. */
  timeSortUnavailableReason?: 'rebuild-required' | 'not-configured';
}

/**
 * Search request. Intentionally minimal in v2.0 — query string + paging
 * + optional filters. Richer queries (faceting, highlighting, custom
 * scoring) are deferred to a future RFC.
 */
export interface SearchQuery {
  q: string;
  /** 1-based page number. Defaults to 1. */
  page?: number;
  /** Items per page. Defaults to 50, capped at 200. */
  limit?: number;
  /** Optional path-prefix filter (e.g. `/team/eng/`). */
  pathPrefix?: string;
  /**
   * Identity of the user running the search. When set, drivers apply
   * grant-aware filtering so private pages (owner-only / restricted)
   * are hidden from non-authorised viewers. When omitted, drivers
   * return only public pages (anonymous behaviour).
   */
  viewer?: SearchQueryViewer;
  /**
   * Resolved authorization for `viewer`. Omitted by direct plugin callers,
   * in which case the legacy grant filter applies. Never widens the
   * anonymous (no `viewer`) case beyond public pages.
   */
  authorization?: SearchAuthorizationFilter;
  /** Page-type / metadata filters. */
  grants?: SearchQueryGrants;
  /**
   * `'updatedAtDesc'` asks for matches newest first, walked by position
   * instead of by page number. Only sent to a driver whose
   * {@link SearchDriver.capabilities} reports `timeSort`. In this mode:
   *
   * - `page` is ignored, `total` carries no meaning (0), and hits carry no
   *   `score` or `snippet`.
   * - Only pages with a stored update time are returned, at or below
   *   `updatedAtMax`, and strictly older than `after`.
   * - `limit` (default 50, maximum 200) is the largest number of hits
   *   returned. A full page sets `next` to its last hit. A driver that
   *   stops at its own scan limit with more left to examine sets `next` to
   *   the last position it examined, possibly with no hits. Otherwise the
   *   sequence has ended and there is no `next`.
   *
   * Omitted or `'relevance'` is the ordinary ranked search.
   */
  sort?: 'relevance' | 'updatedAtDesc';
  /** Return positions strictly older than this one (`updatedAtDesc` only). */
  after?: SearchPosition;
  /** Inclusive upper bound of `updatedAt` (`updatedAtDesc` only). */
  updatedAtMax?: string;
}

export interface SearchHit {
  id: string;
  path: string;
  /**
   * Optional ranked snippet around the match. Drivers may return raw
   * text or HTML with the matched terms wrapped in `<mark>`; consumers
   * must sanitise for HTML render.
   */
  snippet?: string;
  /** Driver-specific relevance score; higher is better. */
  score?: number;
  /** The page's update time as the driver saw it (`updatedAtDesc` only). */
  updatedAt?: string;
}

export interface SearchHits {
  /**
   * Number of documents matching the query and the authorization filter
   * in the driver's current index state, before paging and after de-dup.
   * Never an unfiltered or approximate lower-bound count. A stale index
   * can make it over- or under-count; the API corrects only for hits it
   * drops from the returned page.
   */
  total: number;
  hits: SearchHit[];
  /**
   * Optional driver-reported elapsed time in milliseconds. Backends that
   * surface their own timing (e.g. Elasticsearch's `took`) populate this;
   * drivers without a meaningful measurement (regex / Mongo `$text`) may
   * omit it. Surfaced under `meta.took` on the API response.
   */
  took?: number;
  /** Where to continue from (`updatedAtDesc` only). Absent at the end of the sequence. */
  next?: SearchPosition;
}

/**
 * Search backend driver. Active driver is selected by
 * `crowi.config.json:search.driver`. The default is `'mongo'` (Mongo
 * `$regex` over path / title / body), provided by `@crowi/plugin-search-mongo`.
 */
export interface SearchDriver {
  /**
   * Index or update a document. Called from the page-saved event hook;
   * implementations must be idempotent on the same `doc.id`.
   *
   * Core tries the page again by itself after a rejection with
   * `code: 'SEARCH_INDEX_MAP_FAILED'`: use it only when the index could
   * not be prepared and the document was not sent. After any other
   * rejection the write may still have landed, and the page waits for an
   * operator.
   */
  index(doc: SearchableDoc): Promise<void>;

  /** Remove a document from the index. Idempotent. */
  remove(id: string): Promise<void>;

  /**
   * Optional: whether single-document `index` / `remove` can reach a
   * usable index right now. Omitted means always available. `false`
   * (no client configured, or no index under the alias name yet) makes
   * core skip the write as a successful no-op. Throws when the check
   * itself fails, or with `code: 'SEARCH_INDEX_ALIAS_CONFLICT'` when a
   * concrete index occupies the alias name.
   */
  isIndexingAvailable?(): Promise<boolean>;

  /**
   * Must be `true` for core to run searches through this driver: the
   * driver applies {@link SearchQuery.authorization} to both hits and
   * `total`. A driver without it is treated as unavailable.
   */
  supportsAuthorizationFilter?: boolean;

  /**
   * Optional: what `query` supports beyond ranked search. A driver that omits
   * it, or omits `timeSort`, is never sent `sort: 'updatedAtDesc'`. Rejects
   * when the check itself fails.
   */
  capabilities?(): Promise<SearchDriverCapabilities>;

  /** Run a search query and return hits ordered by relevance, or newest first (`sort: 'updatedAtDesc'`). */
  query(q: SearchQuery): Promise<SearchHits>;

  /**
   * Optional: rebuild the full index from scratch. Triggered by the
   * admin "Rebuild index" maintenance op. Drivers without a persistent
   * index (e.g. Mongo regex) can omit this.
   */
  rebuild?(options?: SearchRebuildOptions): Promise<void>;
}

export interface SearchRebuildOptions {
  /**
   * Whether the rebuilt documents carry the legacy ACL fields (`granted_users`), which only the legacy filter reads.
   * Omitted means `true`.
   */
  legacyAcl?: boolean;
}

export interface SearchRegistry {
  register(driverName: string, driver: SearchDriver): void;
}
