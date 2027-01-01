/**
 * OpenSearch driver implementing the `SearchDriver` contract. Owns
 * the Client, the `${indexName}-current` alias (legacy ops compat),
 * single-doc index / remove, query against the alias, and rebuild-
 * from-scratch in 2k-doc bulk batches with bookmark counts pre-fetched
 * in one aggregate. Document field shape (path / body / username /
 * grant / granted_users / *_count / *_at) matches the ES plugin's
 * shape so a cluster migration is a re-point + rebuild rather than a
 * mapping rewrite.
 *
 * SDK note: `@opensearch-project/opensearch` 3.x returns
 * `{ body, statusCode, ... }` wrappers around every API response (the
 * shape inherited from the old `elasticsearch-js` 7.x line). The
 * Elasticsearch 9 client we use for `@crowi/plugin-search-elasticsearch`
 * collapsed those wrappers — so every call site here unwraps `body`
 * explicitly. Bulk requests likewise take `{ body: operations }`, not
 * the ES 9 `{ operations }` keyword.
 */

import { Client } from '@opensearch-project/opensearch';

type ClientOptions = NonNullable<ConstructorParameters<typeof Client>[0]>;
import type {
  SearchDriver,
  SearchDriverCapabilities,
  SearchHit,
  SearchPosition,
  SearchHits,
  SearchQuery,
  SearchableDoc,
  PluginLogger,
  SearchRebuildOptions,
} from '@crowi/plugin-api';
import { parseQuery } from './parse-query';
import { accessClaimKey, buildSearchBody, buildTimeSortedSearchBody, hasPositiveTerm, type FunctionScoreParams } from './query-builder';
import defaultMapping from './mappings/default.json';
import kuromojiOverlay from './mappings/kuromoji.json';
import sudachiOverlay from './mappings/sudachi.json';

export type Analyzer = 'default' | 'kuromoji' | 'sudachi';

export interface OpenSearchDriverConfig {
  url: string;
  indexName: string;
  requestTimeout: number;
  analyzer: Analyzer;
}

export interface OpenSearchDriverDeps {
  log?: PluginLogger;
  /**
   * Iterate every page in the Mongo Page collection in cursor-style.
   * Plugin can't import the Page model directly, so the manager wires
   * this in from `ctx.model('Page')`. Each yielded doc is the lean
   * shape produced by `Page.getStreamOfFindAll({ publicOnly: false })`.
   */
  iteratePages?: (handler: (page: PageStreamDoc) => Promise<void>) => Promise<void>;
  /** Total page count, used for progress reporting. */
  countAllPages?: () => Promise<number>;
  /**
   * Bulk-fetch bookmark counts for every page in one Mongo aggregate.
   * Avoids the per-doc N+1 lookup the legacy rebuild used. Returns a
   * `Map<pageId, count>`; pages without bookmarks may be absent
   * (caller defaults to 0).
   */
  getBookmarkCountsBulk?: () => Promise<Map<string, number>>;
  /**
   * feature-page-relations-collections D-1/AC-9 — bulk-fetch Like counts
   * for a GIVEN set of page ids, unlike `getBookmarkCountsBulk` above
   * (which takes no arguments and returns every page's count up front).
   * `rebuild()` calls this once per 2000-document flush batch, with that
   * batch's page ids, rather than snapshotting the whole collection
   * before streaming starts — see `indexAllPages`'s call site.
   */
  getLikeCountsBulk?: (pageIds: string[]) => Promise<Map<string, number>>;
  /** Total user count, used to scale the bookmark-count factor. */
  countUsers?: () => Promise<number>;
}

/** The lean Page document shape we expect from the rebuild stream. */
export interface PageStreamDoc {
  _id: { toString: () => string } | string;
  path: string;
  redirectTo: string | null;
  status: string;
  grant: number;
  grantedUsers?: Array<{ toString: () => string } | string>;
  creator?: { username?: string };
  revision?: { body?: string };
  commentCount?: number;
  bookmarkCount?: number;
  createdAt?: Date;
  updatedAt?: Date;
  /** RFC-0020 — denormalized kind hint; `'artifact'` empties `body` (see `pageStreamDocToEsSource`). */
  contentType?: string;
  /** The Page's effective access policy; its string form is indexed. */
  effectiveAccessPolicyId?: { toString(): string } | string | null;
  accessGeneration?: number | null;
  /** Carried by the stream; never a reason to skip a page (the API hides marked pages). */
  accessPolicyTransition?: unknown;
}

export interface OpenSearchDriver extends SearchDriver {
  /** Currently-targeted alias name (`<indexName>-current`). Exposed for tests / admin UI. */
  readonly aliasName: string;
  /** OpenSearch node URI parsed out of `config.url`. */
  readonly node: string;
  /** Base index name (without timestamp / `-current` suffix). */
  readonly baseIndexName: string;
  /** Test-only handle to the underlying client. */
  readonly client: Client;
}

/**
 * Mutable driver state. `createOpenSearchDriver` receives a ref to
 * this; each driver method snapshots the fields it needs *once at the
 * top* of the call, so a concurrent `reconfigure` cannot swap the
 * client / index name mid-operation. `reconfigure` mutates the fields
 * in place via {@link applyConfigInPlace}; the next call sees the new
 * values. An empty `url` leaves `client` as `null` — the methods then
 * throw a `Search not configured` error rather than touching a stale
 * client.
 */
export interface OSDriverState {
  /** `null` when `url` is empty (driver configured-but-disabled). */
  client: Client | null;
  /** OpenSearch node URI parsed out of `config.url`; empty string when `url` is empty. */
  node: string;
  /** Base index name (without timestamp / `-current` suffix). */
  baseIndexName: string;
  /** Runtime alias the driver reads / writes (`<baseIndexName>-current`). */
  aliasName: string;
  analyzer: Analyzer;
  requestTimeout: number;
}

/**
 * Build a fresh {@link OSDriverState} from a config. An empty `url`
 * yields a disabled state (`client: null`) instead of throwing — the
 * driver stays registered but every method rejects with a
 * `Search not configured` error.
 */
export function applyConfig(config: OpenSearchDriverConfig): OSDriverState {
  if (!config.url) {
    return {
      client: null,
      node: '',
      baseIndexName: config.indexName,
      aliasName: `${config.indexName}-current`,
      analyzer: config.analyzer,
      requestTimeout: config.requestTimeout,
    };
  }
  const { node, indexName } = parseUri(config.url, config.indexName);
  const clientOpts: ClientOptions = {
    node,
    requestTimeout: config.requestTimeout,
  };
  return {
    client: new Client(clientOpts),
    node,
    baseIndexName: indexName,
    aliasName: `${indexName}-current`,
    analyzer: config.analyzer,
    requestTimeout: config.requestTimeout,
  };
}

/**
 * Mutate `target` in place to reflect `config`. Used by `reconfigure`:
 * the old client reference is returned so the caller can `close()` it
 * (fire-and-forget) once the swap is done — inflight operations have
 * already snapshotted the old client and will run to completion.
 */
export function applyConfigInPlace(target: OSDriverState, config: OpenSearchDriverConfig): { oldClient: Client | null } {
  const oldClient = target.client;
  // Assign over the freshly-built state so a new OSDriverState field
  // propagates through reconfigure automatically — no manual field
  // list here to fall out of sync with applyConfig.
  Object.assign(target, applyConfig(config));
  return { oldClient };
}

/** TTL for the cached user count used by the bookmark-count function-score factor. */
const USER_COUNT_TTL_MS = 5 * 60 * 1000;

/**
 * Build the search driver around an {@link OSDriverState} ref. Methods
 * snapshot `state` *once at the top* — a `reconfigure` running
 * concurrently with an inflight call cannot swap the client mid-call;
 * the next call sees the new client / index name.
 */
export function createOpenSearchDriver(state: OSDriverState, deps: OpenSearchDriverDeps = {}): OpenSearchDriver {
  const log = deps.log;

  // Cached user count: refreshed on miss, every USER_COUNT_TTL_MS.
  // Avoids hammering Mongo with a full collection count on every
  // search query (the count only feeds a function-score factor, so
  // a stale value is fine).
  let userCountCache: { value: number; at: number } | null = null;
  const getCachedUserCount = async (): Promise<number | null> => {
    if (!deps.countUsers) return null;
    const now = Date.now();
    if (userCountCache && now - userCountCache.at < USER_COUNT_TTL_MS) {
      return userCountCache.value;
    }
    const value = await deps.countUsers();
    userCountCache = { value, at: now };
    return value;
  };

  async function queryTimeSorted(client: Client, aliasName: string, q: SearchQuery): Promise<SearchHits> {
    const parsed = parseQuery(q.q);
    const size = Math.max(1, Math.floor(clampLimit(q.limit)));
    // Built before the no-term shortcut so an unusable authorization input is rejected whatever the keyword.
    const body = buildTimeSortedSearchBody({
      parsed,
      pathPrefix: q.pathPrefix,
      viewer: q.viewer,
      authorization: q.authorization,
      grants: q.grants,
      size,
      after: q.after,
      updatedAtMax: q.updatedAtMax,
    });
    if (!hasPositiveTerm(parsed)) return { total: 0, hits: [] };

    const response = await client.search({
      index: aliasName,
      // A shard that could not answer would leave a hole the next position skips over.
      allow_partial_search_results: false,
      body: body as unknown as Record<string, unknown>,
    } as unknown as Parameters<Client['search']>[0]);

    return { total: 0, ...readTimeSortedHits((response.body ?? {}) as unknown as OsSearchResponseBody, size, q.after) };
  }

  const driver: OpenSearchDriver = {
    // Getters off the state ref: `reconfigure` makes these mutable, so
    // they must always reflect the *current* state, not a boot-time
    // literal. Tests read `driver.client` to install fakes — since the
    // getter returns the same object reference, mutating its methods
    // still works.
    get aliasName() {
      return state.aliasName;
    },
    get node() {
      return state.node;
    },
    get baseIndexName() {
      return state.baseIndexName;
    },
    get client() {
      return requireClient(state.client);
    },

    supportsAuthorizationFilter: true,

    async isIndexingAvailable(): Promise<boolean> {
      return checkUsableIndex(state.client, state.aliasName, log);
    },

    async index(doc: SearchableDoc): Promise<void> {
      // Held for the whole call: a concurrent reconfigure must not retarget it.
      const { client, aliasName } = state;
      if (!client || !(await checkUsableIndex(client, aliasName, log))) return;
      const source = docToEsSource(doc);
      if (!(await ensureAuthorizationMapping(client, aliasName, log))) return;
      try {
        await client.index({
          index: aliasName,
          id: doc.id,
          body: source as unknown as Record<string, unknown>,
          // Never let a write auto-create a concrete index under the alias name.
          require_alias: true,
        } as unknown as Parameters<Client['index']>[0]);
      } catch (err) {
        if (isNotFoundError(err) && !(await checkUsableIndex(client, aliasName, log))) return;
        throw err;
      }
    },

    async remove(id: string): Promise<void> {
      const { client, aliasName } = state;
      if (!client || !(await checkUsableIndex(client, aliasName, log))) return;
      try {
        await client.delete({ index: aliasName, id });
      } catch (err) {
        // Idempotent: a missing doc is fine. The OpenSearch client
        // throws a `ResponseError` with statusCode 404 when the id
        // doesn't exist; swallow only that case.
        if (isNotFoundError(err)) return;
        throw err;
      }
    },

    async capabilities(): Promise<SearchDriverCapabilities> {
      // Held for the whole call: a concurrent reconfigure must not retarget it.
      const { client, aliasName } = state;
      if (!client) return { timeSort: false, timeSortUnavailableReason: 'not-configured' };
      if (!(await checkUsableIndex(client, aliasName, log))) return { timeSort: false, timeSortUnavailableReason: 'rebuild-required' };
      return timeSortCapabilities((await client.indices.getMapping({ index: aliasName })).body);
    },

    async query(q: SearchQuery): Promise<SearchHits> {
      const { client, aliasName } = snapshot(state);
      if (q.sort === 'updatedAtDesc') return queryTimeSorted(client, aliasName, q);
      const page = q.page && q.page > 0 ? q.page : 1;
      const limit = clampLimit(q.limit);
      const from = (page - 1) * limit;

      let functionScore: FunctionScoreParams | undefined;
      const userCount = await getCachedUserCount();
      if (userCount !== null) {
        const factor = 10000 / (userCount || 1);
        functionScore = {
          fieldValueFactor: { field: 'bookmark_count', modifier: 'log1p', factor, missing: 0 },
          boostMode: 'sum',
        };
      }

      const body = buildSearchBody({
        parsed: parseQuery(q.q),
        pathPrefix: q.pathPrefix,
        viewer: q.viewer,
        authorization: q.authorization,
        grants: q.grants,
        functionScore,
        from,
        size: limit,
      });

      // OpenSearch 3.x SDK takes the request body under the `body` key
      // (unlike ES 9 which inlines the body fields). The SDK's TS types
      // for `body` are very loose, so cast through `unknown`.
      const response = await client.search({
        index: aliasName,
        body: body as unknown as Record<string, unknown>,
      } as unknown as Parameters<Client['search']>[0]);

      const payload = (response.body ?? {}) as unknown as OsSearchResponseBody;
      const total = readExactTotal(payload);

      const rawHits = (payload.hits?.hits ?? []) as unknown as OsHit[];
      const hits = rawHits.map((h) => {
        const source = (h._source ?? {}) as { path?: string };
        const snippet = pickSnippet(h.highlight);
        return {
          id: String(h._id),
          path: source.path ?? '',
          score: typeof h._score === 'number' ? h._score : undefined,
          ...(snippet ? { snippet } : {}),
        };
      });

      return { total, hits };
    },

    async rebuild(options?: SearchRebuildOptions): Promise<void> {
      // Snapshot up front: a `reconfigure` mid-rebuild must not retarget
      // a long-running rebuild onto a different cluster / index name —
      // it runs to completion against the cluster it started on.
      const { client, aliasName, baseIndexName, analyzer } = snapshot(state);
      if (!deps.iteratePages || !deps.countAllPages || !deps.getBookmarkCountsBulk || !deps.getLikeCountsBulk) {
        throw new Error('@crowi/plugin-search-opensearch: rebuild() requires iteratePages / countAllPages / getBookmarkCountsBulk / getLikeCountsBulk deps.');
      }

      const newIndexName = createTimestampedIndexName(baseIndexName);
      log?.info('rebuild: creating index %s', newIndexName);

      const mapping = loadMapping(analyzer);
      await client.indices.create({ index: newIndexName, body: mapping as unknown as Record<string, unknown> });

      log?.info('rebuild: prefetching bookmark counts');
      const bookmarkCounts = await deps.getBookmarkCountsBulk();

      log?.info('rebuild: indexing all pages');
      await indexAllPages({
        client,
        indexTarget: newIndexName,
        iteratePages: deps.iteratePages,
        countAllPages: deps.countAllPages,
        bookmarkCounts,
        getLikeCountsBulk: deps.getLikeCountsBulk,
        legacyAcl: options?.legacyAcl !== false,
        log,
      });

      // Every document is in the new index and searchable before the alias moves; a refresh that failed on any
      // shard leaves the old alias in place.
      log?.info('rebuild: refreshing index %s', newIndexName);
      await refreshRebuiltIndex(client, newIndexName);

      log?.info('rebuild: switching alias %s -> %s', aliasName, newIndexName);
      await switchAlias(client, aliasName, newIndexName);

      log?.info('rebuild: cleaning up old indices');
      await deleteOldIndices(client, baseIndexName, newIndexName);
    },
  };

  return driver;
}

/**
 * Thrown by every driver method when `url` is empty (the driver is
 * registered-but-disabled). Surfaces to the search route as a clear
 * "configure OpenSearch" error rather than a `TypeError` on `null`.
 */
const SEARCH_NOT_CONFIGURED = '@crowi/plugin-search-opensearch: Search not configured (OpenSearch url is empty).';

function requireClient(client: Client | null): Client {
  if (!client) {
    throw new Error(SEARCH_NOT_CONFIGURED);
  }
  return client;
}

/**
 * One-line snapshot taken at the top of every driver method. Reading
 * `state` exactly once per call is what makes a concurrent
 * `reconfigure` race-safe.
 */
function snapshot(state: OSDriverState): { client: Client; aliasName: string; baseIndexName: string; analyzer: Analyzer } {
  return {
    client: requireClient(state.client),
    aliasName: state.aliasName,
    baseIndexName: state.baseIndexName,
    analyzer: state.analyzer,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MODULE = '@crowi/plugin-search-opensearch';

type SearchIndexErrorCode = 'SEARCH_INDEX_ALIAS_CONFLICT' | 'SEARCH_INDEX_MAP_FAILED';

/** A driver failure core maps to a fixed reason by `code`. Carries no config or raw cluster error. */
class SearchIndexError extends Error {
  constructor(readonly code: SearchIndexErrorCode) {
    super(`${MODULE}: ${code}`);
    this.name = 'SearchIndexError';
  }
}

/**
 * Whether single-document writes can reach an index under the alias.
 * `false` — no client, or neither the alias nor anything else holds that name —
 * means "not built yet" and is not a failure. A concrete index holding the alias
 * name is not usable either, but it is a failure (`SEARCH_INDEX_ALIAS_CONFLICT`):
 * writing there would bypass the rebuild's alias switch. A failing existence
 * check is rethrown, never read as "absent". SDK 3.x answers `{ body: boolean }`.
 */
async function hasUsableIndex(client: Client | null, aliasName: string): Promise<boolean> {
  if (!client) return false;
  if ((await client.indices.existsAlias({ name: aliasName })).body === true) return true;
  if ((await client.indices.exists({ index: aliasName })).body === true) throw new SearchIndexError('SEARCH_INDEX_ALIAS_CONFLICT');
  return false;
}

async function checkUsableIndex(client: Client | null, aliasName: string, log: PluginLogger | undefined): Promise<boolean> {
  try {
    return await hasUsableIndex(client, aliasName);
  } catch (err) {
    if (err instanceof SearchIndexError) log?.warn('search index alias name is held by a concrete index', { code: err.code, module: MODULE });
    throw err;
  }
}

/** The authorization fields of the default mapping, applied to an existing index before the first write. */
const AUTHORIZATION_MAPPING_PROPERTIES = (() => {
  const properties = (defaultMapping as { mappings: { properties: Record<string, unknown> } }).mappings.properties;
  return {
    effective_policy_id: properties.effective_policy_id,
    access_generation: properties.access_generation,
    access_claim_key: properties.access_claim_key,
  };
})();

/**
 * Per client and alias, the one request that puts the authorization mapping: writes that start together share it, and
 * once it succeeded it is not sent again. A new client re-applies it.
 */
const mappedAliases = new WeakMap<Client, Map<string, Promise<boolean>>>();

/**
 * Put the authorization fields' mapping on the index behind `aliasName` so
 * the first write of those fields cannot create an incompatible dynamic
 * mapping. `true` once applied (remembered per client and alias), `false`
 * when the index turns out not to exist yet (not remembered). Any other
 * failure throws `SEARCH_INDEX_MAP_FAILED`, or the alias conflict.
 */
async function ensureAuthorizationMapping(client: Client, aliasName: string, log?: PluginLogger): Promise<boolean> {
  const aliases = mappedAliases.get(client) ?? new Map<string, Promise<boolean>>();
  mappedAliases.set(client, aliases);
  const shared = aliases.get(aliasName);
  if (shared) return shared;
  const request = putAuthorizationMapping(client, aliasName, log);
  aliases.set(aliasName, request);
  let applied = false;
  try {
    applied = await request;
    return applied;
  } finally {
    if (!applied) aliases.delete(aliasName);
  }
}

async function putAuthorizationMapping(client: Client, aliasName: string, log?: PluginLogger): Promise<boolean> {
  try {
    await client.indices.putMapping({ index: aliasName, body: { properties: AUTHORIZATION_MAPPING_PROPERTIES } } as unknown as Parameters<
      Client['indices']['putMapping']
    >[0]);
    return true;
  } catch (err) {
    if (isNotFoundError(err) && !(await checkUsableIndex(client, aliasName, log))) return false;
    if (err instanceof SearchIndexError) throw err;
    // The client's message can carry the cluster's address, so only the kind of failure is logged.
    const { name, statusCode } = (err ?? {}) as { name?: unknown; statusCode?: unknown };
    log?.warn('search index mapping could not be updated', { code: 'SEARCH_INDEX_MAP_FAILED', module: MODULE, errorName: name, status: statusCode });
    throw new SearchIndexError('SEARCH_INDEX_MAP_FAILED');
  }
}

/**
 * The exact authorized total. A timed-out or partially failed search, a
 * lower-bound (`gte`) total or a missing total is a failed query, never a
 * count to report.
 */
function readExactTotal(response: OsSearchResponseBody): number {
  if (response.timed_out === true || (response._shards?.failed ?? 0) > 0) {
    throw new Error(`${MODULE}: search did not complete on every shard`);
  }
  const raw = response.hits?.total;
  if (typeof raw === 'number') return raw;
  if (raw && typeof raw.value === 'number' && (raw.relation === undefined || raw.relation === 'eq')) return raw.value;
  throw new Error(`${MODULE}: search did not return an exact total`);
}

/** How long a saved page may take to become searchable (refresh interval plus the asynchronous index write). */
const INDEX_LAG_MS = 10_000;

const PAGE_ID_RE = /^[0-9a-f]{24}$/;

/** Whether `a` comes strictly after `b` in the newest-first order. */
const isOlderPosition = (a: { time: number; id: string }, b: { time: number; id: string }): boolean => a.time < b.time || (a.time === b.time && a.id < b.id);

/**
 * The hits of a time-sorted search. Anything but a completed answer whose
 * sort values are well formed and strictly descending is a failed query: a
 * position taken from it could skip pages.
 */
function readTimeSortedHits(response: OsSearchResponseBody, size: number, after: SearchPosition | undefined): { hits: SearchHit[]; next?: SearchPosition } {
  const rawHits = response.hits?.hits;
  if (response.timed_out !== false || response._shards?.failed !== 0 || !Array.isArray(rawHits) || rawHits.length > size) {
    throw new Error(`${MODULE}: time-sorted search did not complete`);
  }
  let previous = after ? { time: Date.parse(after.updatedAt), id: after.id } : undefined;
  const hits = rawHits.map((hit) => {
    const [time, id] = Array.isArray(hit.sort) ? hit.sort : [];
    const path = (hit._source as { path?: unknown } | undefined)?.path;
    const date = typeof time === 'number' ? new Date(time) : undefined;
    if (!date || Number.isNaN(date.getTime()) || typeof id !== 'string' || !PAGE_ID_RE.test(id) || String(hit._id) !== id || typeof path !== 'string') {
      throw new Error(`${MODULE}: time-sorted search returned an unreadable hit`);
    }
    const position = { time: date.getTime(), id };
    if (previous && !isOlderPosition(position, previous)) throw new Error(`${MODULE}: time-sorted search returned hits out of order`);
    previous = position;
    return { id, path, updatedAt: date.toISOString() };
  });
  const last = hits.length === size ? hits[hits.length - 1] : undefined;
  return { hits, ...(last ? { next: { updatedAt: last.updatedAt, id: last.id } } : {}) };
}

/**
 * Whether the mapping behind the alias is one the time-sorted search may run
 * on: a single index built from the current mapping. An index that only
 * gained these fields through dynamic mapping lacks the marker and would
 * silently answer from a partial backfill.
 */
function timeSortCapabilities(response: unknown): SearchDriverCapabilities {
  if (!isPlainObject(response)) throw new Error(`${MODULE}: unreadable mapping response`);
  const rebuildRequired: SearchDriverCapabilities = { timeSort: false, timeSortUnavailableReason: 'rebuild-required' };
  const entries = Object.values(response);
  if (entries.length !== 1) return rebuildRequired;
  const mappings = isPlainObject(entries[0]) ? entries[0].mappings : undefined;
  if (!isPlainObject(mappings)) throw new Error(`${MODULE}: unreadable mapping response`);
  const properties = isPlainObject(mappings.properties) ? mappings.properties : {};
  const pageId = properties.page_id;
  const eligible = properties.feed_time_eligible;
  const marker = isPlainObject(mappings._meta) ? mappings._meta.crowi_feed_time_sort : undefined;
  if (!isPlainObject(pageId) || pageId.type !== 'keyword' || pageId.doc_values === false) return rebuildRequired;
  if (!isPlainObject(eligible) || eligible.type !== 'boolean' || marker !== 1) return rebuildRequired;
  return { timeSort: true, indexLagMs: INDEX_LAG_MS };
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function clampLimit(limit: number | undefined): number {
  if (!limit || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}

/**
 * A Bonsai-style URL follows the format
 * `https://{ID}:{PASSWORD}@{HOST}[/{indexName}]`. Returns the node
 * URL for the SDK and the base index name.
 */
export function parseUri(uri: string, defaultIndexName = 'crowi'): { node: string; indexName: string } {
  if (!uri.startsWith('http')) {
    throw new Error('URL for OpenSearch should starts with http/https');
  }

  const osUrl = new URL(uri);
  const auth = osUrl.username && osUrl.password ? `${osUrl.username}:${osUrl.password}@` : '';
  const node = `${osUrl.protocol}//${auth}${osUrl.host}`;
  const indexName = osUrl.pathname && osUrl.pathname !== '/' ? osUrl.pathname.substring(1) : defaultIndexName;

  return { node, indexName };
}

/**
 * Index name format: `<base>-<utc-timestamp>-<random>`. The random
 * suffix prevents collision when two rebuilds start in the same
 * millisecond (rare but possible in CI / test setups). The format is
 * matched against `TS_INDEX_RE` in `deleteOldIndices` to guard against
 * accidentally deleting unrelated indices that happen to share the
 * `<base>-` prefix.
 */
function createTimestampedIndexName(base: string): string {
  const d = new Date();
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}`;
  const rnd = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${base}-${ts}-${rnd}`;
}

/** Matches the index name format produced by `createTimestampedIndexName`. */
const TS_INDEX_RE = /^.+-\d{17}-[a-z0-9]{4}$/;

type Mapping = Record<string, unknown>;

/**
 * Resolve the mapping for an analyzer. The `default.json` mapping is
 * the base; `kuromoji.json` / `sudachi.json` are overlays that add
 * the `*.ja` analyzer fields (and sudachi additionally registers the
 * `sudachi_*` analyzer / tokenizer in `settings.analysis`). The merge
 * is a small deep-merge of plain JSON objects — adequate for the
 * mapping shapes which are nested-object-only.
 */
function loadMapping(analyzer: Analyzer): Mapping {
  const base = defaultMapping as Mapping;
  if (analyzer === 'default') return base;
  const overlay = (analyzer === 'kuromoji' ? kuromojiOverlay : sudachiOverlay) as Mapping;
  return deepMergeMappings(base, overlay);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMergeMappings(a: Mapping, b: Mapping): Mapping {
  const out: Record<string, unknown> = { ...a };
  for (const key of Object.keys(b)) {
    const av = a[key];
    const bv = b[key];
    if (isPlainObject(av) && isPlainObject(bv)) {
      out[key] = deepMergeMappings(av, bv);
    } else {
      out[key] = bv;
    }
  }
  return out;
}

interface BulkOp {
  index?: { _index: string; _id: string };
  delete?: { _index: string; _id: string };
}

interface PageRebuildContext {
  client: Client;
  indexTarget: string;
  iteratePages: NonNullable<OpenSearchDriverDeps['iteratePages']>;
  countAllPages: NonNullable<OpenSearchDriverDeps['countAllPages']>;
  bookmarkCounts: Map<string, number>;
  getLikeCountsBulk: NonNullable<OpenSearchDriverDeps['getLikeCountsBulk']>;
  /** Whether the documents carry `granted_users` (see `SearchRebuildOptions`). */
  legacyAcl: boolean;
  log?: PluginLogger;
}

/**
 * Docs buffered per flush batch (feature-page-relations-collections
 * AC-9). `bookmark_count` stays a whole-rebuild upfront snapshot
 * (`bookmarkCounts`, unchanged); `like_count` is fetched fresh from
 * `getLikeCountsBulk` at EACH flush, scoped to only this batch's page
 * ids — a like/unlike during the rebuild is stale for at most one batch,
 * not the whole rebuild's duration.
 */
const REBUILD_FLUSH_BATCH_SIZE = 2000;

async function indexAllPages(ctx: PageRebuildContext): Promise<void> {
  const allPageCount = await ctx.countAllPages();
  let buffered: PageStreamDoc[] = [];
  let total = 0;
  let skipped = 0;

  const flush = async (): Promise<void> => {
    if (buffered.length === 0) return;
    const batch = buffered;
    buffered = [];

    const pageIds = batch.map((doc) => (typeof doc._id === 'string' ? doc._id : doc._id.toString()));
    const likeCounts = await ctx.getLikeCountsBulk(pageIds);

    const operations: Array<BulkOp | Record<string, unknown>> = [];
    for (const doc of batch) {
      const id = typeof doc._id === 'string' ? doc._id : doc._id.toString();
      const bookmarkCount = ctx.bookmarkCounts.get(id) ?? 0;
      const likeCount = likeCounts.get(id) ?? 0;
      const source = pageStreamDocToEsSource(doc, bookmarkCount, likeCount, ctx.legacyAcl);
      operations.push({ index: { _index: ctx.indexTarget, _id: id } });
      operations.push(source as unknown as Record<string, unknown>);
    }

    // OpenSearch 3.x SDK: bulk operations go under `body`, not `operations`, and the answer is
    // `{ body: { errors, took, items, ... } }`. A rebuild is complete only when every document of every batch was
    // acknowledged: a request that failed, an item that failed, or an answer whose items cannot be counted rejects the
    // whole rebuild before the alias moves.
    let response: { body?: unknown } | undefined;
    try {
      response = await ctx.client.bulk({
        body: operations,
        timeout: '1d',
      });
    } catch {
      throw new RebuildBarrierError('bulk-request-failed');
    }
    assertBulkAcknowledged(response?.body, batch.length);
  };

  await ctx.iteratePages(async (doc: PageStreamDoc) => {
    // A missing creator does not exclude a page (its username is omitted).
    if (!shouldIndex(doc) || !hasSearchableBody(doc)) {
      skipped++;
      return;
    }
    total++;
    buffered.push(doc);

    if (buffered.length >= REBUILD_FLUSH_BATCH_SIZE) {
      await flush();
    }
  });

  await flush();
  ctx.log?.info('rebuild: indexed total=%d skipped=%d (allPageCount=%d)', total, skipped, allPageCount);
}

/**
 * The indexed set, shared with the API's event and strict reindex paths: a
 * real page (not a redirect) in published or legacy-null status. Drafts, the
 * trash, wip / deprecated and transitional statuses are all excluded — the
 * search route has no per-viewer draft filter, and the API's hydration would
 * drop the others anyway. An access-transition marker is NOT a reason to
 * exclude; the API hides marked pages at hydration.
 */
export function shouldIndex(doc: PageStreamDoc): boolean {
  if (doc.redirectTo !== null && doc.redirectTo !== undefined) return false;
  return doc.status === null || doc.status === undefined || doc.status === 'published';
}

/** The page's current revision exists and has a non-empty body (checked before an artifact's body is emptied). */
function hasSearchableBody(doc: PageStreamDoc): boolean {
  return typeof doc.revision?.body === 'string' && doc.revision.body !== '';
}

/**
 * Why a rebuild stopped before its alias moved. A closed reason only: the backend's own error never leaves the driver,
 * since it can carry document content or cluster details.
 */
export class RebuildBarrierError extends Error {
  readonly reason: 'bulk-request-failed' | 'bulk-item-failed' | 'bulk-response-unreadable' | 'refresh-failed' | 'alias-read-failed' | 'alias-switch-failed';

  constructor(reason: RebuildBarrierError['reason']) {
    super(`@crowi/plugin-search-opensearch: rebuild stopped (${reason})`);
    this.name = 'RebuildBarrierError';
    this.reason = reason;
  }
}

/** A bulk answer body acknowledges a batch only with `errors: false` and one successful item per document sent. */
function assertBulkAcknowledged(body: unknown, documents: number): void {
  if (typeof body !== 'object' || body === null) throw new RebuildBarrierError('bulk-response-unreadable');
  const { errors, items } = body as { errors?: unknown; items?: unknown };
  if (errors === true) throw new RebuildBarrierError('bulk-item-failed');
  if (errors !== false || !Array.isArray(items) || items.length !== documents) throw new RebuildBarrierError('bulk-response-unreadable');
  for (const item of items) {
    const action = typeof item === 'object' && item !== null ? (Object.values(item)[0] as { status?: unknown; error?: unknown } | undefined) : undefined;
    if (!action || typeof action.status !== 'number') throw new RebuildBarrierError('bulk-response-unreadable');
    if (action.status < 200 || action.status >= 300 || action.error !== undefined) throw new RebuildBarrierError('bulk-item-failed');
  }
}

/**
 * Refresh the new index and require every active shard to have refreshed: a shard that failed is not a barrier.
 * `total` also counts replicas the cluster never assigned (always the case on a single node), which appear in
 * neither `successful` nor `failed`, so it cannot be compared with `successful`.
 */
async function refreshRebuiltIndex(client: Client, index: string): Promise<void> {
  let response: { body?: unknown } | undefined;
  try {
    response = await client.indices.refresh({ index });
  } catch {
    throw new RebuildBarrierError('refresh-failed');
  }
  const shards = (response?.body as { _shards?: { total?: unknown; successful?: unknown; failed?: unknown } } | undefined)?._shards;
  if (!shards || typeof shards.successful !== 'number' || shards.successful < 1 || shards.failed !== 0) throw new RebuildBarrierError('refresh-failed');
}

async function switchAlias(client: Client, aliasName: string, newIndex: string): Promise<void> {
  const aliasInfo = await getCurrentAliasInfo(client, aliasName);

  const actions: Record<string, unknown>[] = [{ add: { index: newIndex, alias: aliasName } }];
  if (aliasInfo) {
    // Remove the alias from whatever index it currently points to.
    actions.push({ remove: { index: aliasInfo.index, alias: aliasName } });
  }

  let response: { body?: unknown } | undefined;
  try {
    response = await client.indices.updateAliases({ body: { actions } });
  } catch {
    throw new RebuildBarrierError('alias-switch-failed');
  }
  if ((response?.body as { acknowledged?: unknown } | undefined)?.acknowledged !== true) throw new RebuildBarrierError('alias-switch-failed');
}

/**
 * The index the alias names now, or null when there is no alias yet. Only a plain `false` body from `existsAlias`
 * means "no alias"; a failed or unreadable check, or an alias that exists but cannot be listed, stops the switch instead
 * of being read as absent (which would add the alias without removing it from the old index).
 */
async function getCurrentAliasInfo(client: Client, aliasName: string): Promise<{ alias: string; index: string } | null> {
  let exists: { body?: unknown } | undefined;
  try {
    exists = await client.indices.existsAlias({ name: aliasName });
  } catch {
    throw new RebuildBarrierError('alias-read-failed');
  }
  if (exists?.body === false) return null;
  if (exists?.body !== true) throw new RebuildBarrierError('alias-read-failed');
  let aliases: { body?: unknown } | undefined;
  try {
    aliases = await client.cat.aliases({ name: aliasName, format: 'json' });
  } catch {
    throw new RebuildBarrierError('alias-read-failed');
  }
  const list = aliases?.body;
  if (!Array.isArray(list) || list.length === 0) throw new RebuildBarrierError('alias-read-failed');
  const first = list[0] as { alias?: unknown; index?: unknown };
  if (typeof first.alias !== 'string' || typeof first.index !== 'string') throw new RebuildBarrierError('alias-read-failed');
  return { alias: first.alias, index: first.index };
}

async function deleteOldIndices(client: Client, baseIndexName: string, keepIndexName: string): Promise<void> {
  // Server-side prefix filter so we don't pull every index in the
  // cluster — a Crowi cluster can be shared with other apps.
  const indices = await client.cat.indices({ index: `${baseIndexName}-*`, format: 'json' });
  const list = (indices.body ?? []) as unknown as Array<{ index: string }>;
  // Belt-and-braces: also enforce the timestamp format on the client
  // side. Anything matching `<base>-*` but lacking the 17-digit
  // timestamp + 4-char random suffix is left alone (could be a
  // hand-created index named `<base>-staging` etc.).
  const toDelete = list.map((i) => i.index).filter((name) => name.startsWith(`${baseIndexName}-`) && name !== keepIndexName && TS_INDEX_RE.test(name));
  if (toDelete.length === 0) return;
  await client.indices.delete({ index: toDelete });
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { statusCode?: number; meta?: { statusCode?: number } };
  return e.statusCode === 404 || e.meta?.statusCode === 404;
}

// ---------------------------------------------------------------------------
// Document shape conversion
// ---------------------------------------------------------------------------

/**
 * Single source of truth for the search-doc field names. We keep the
 * `ES_FIELDS` identifier verbatim from the ES plugin: these field
 * names go on the wire to OpenSearch but they are also identical to
 * what the ES plugin writes, by design — a re-point + rebuild between
 * the two backends needs no mapping rewrite. Renaming the constant
 * would obscure that invariant.
 */
export const ES_FIELDS = {
  path: 'path',
  body: 'body',
  username: 'username',
  grant: 'grant',
  grantedUsers: 'granted_users',
  commentCount: 'comment_count',
  bookmarkCount: 'bookmark_count',
  likeCount: 'like_count',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  pageId: 'page_id',
  feedTimeEligible: 'feed_time_eligible',
  effectivePolicyId: 'effective_policy_id',
  accessGeneration: 'access_generation',
  accessClaimKey: 'access_claim_key',
} as const;

interface OsPageSource {
  page_id: string;
  /** Whether `updated_at` is a real stored date; only such documents take part in the time-sorted search. */
  feed_time_eligible: boolean;
  path: string;
  body: string;
  username?: string;
  grant?: number;
  granted_users?: string[];
  comment_count?: number;
  bookmark_count?: number;
  like_count?: number;
  created_at?: Date | string;
  updated_at?: Date | string;
  effective_policy_id?: string;
  access_generation?: number;
  access_claim_key?: string;
}

/**
 * SearchableDoc -> OpenSearch page source. Plugin-API only mandates
 * id / path / body; everything else we look up in `meta.*` for the
 * keys the legacy indexer produced. Unknown / missing keys are simply
 * omitted (mapping is non-strict, so OpenSearch tolerates that).
 */
export function docToEsSource(doc: SearchableDoc): OsPageSource {
  const meta = (doc.meta ?? {}) as Record<string, unknown>;
  const rawUpdatedAt = meta.updated_at ?? meta.updatedAt;
  const hasValidDate = rawUpdatedAt instanceof Date && !Number.isNaN(rawUpdatedAt.getTime());
  const source: OsPageSource = {
    page_id: doc.id,
    // The flag, where the caller has one, records the stored type, which a cast `Date` no longer shows.
    feed_time_eligible: hasValidDate && (meta.feed_time_eligible === undefined || meta.feed_time_eligible === true),
    path: doc.path,
    body: doc.body,
  };
  const username = readString(meta.username);
  if (username !== undefined) source.username = username;
  const grant = readNumber(meta.grant);
  if (grant !== undefined) source.grant = grant;
  const grantedUsers = readStringArray(meta.granted_users ?? meta.grantedUsers);
  if (grantedUsers !== undefined) source.granted_users = grantedUsers;
  const commentCount = readNumber(meta.comment_count ?? meta.commentCount);
  if (commentCount !== undefined) source.comment_count = commentCount;
  const bookmarkCount = readNumber(meta.bookmark_count ?? meta.bookmarkCount);
  if (bookmarkCount !== undefined) source.bookmark_count = bookmarkCount;
  const likeCount = readNumber(meta.like_count ?? meta.likeCount);
  if (likeCount !== undefined) source.like_count = likeCount;
  const createdAt = readDateLike(meta.created_at ?? meta.createdAt);
  if (createdAt !== undefined) source.created_at = createdAt;
  const updatedAt = readDateLike(rawUpdatedAt);
  if (updatedAt !== undefined) source.updated_at = updatedAt;
  const effectivePolicyId = readString(meta.effective_policy_id);
  if (effectivePolicyId !== undefined) source.effective_policy_id = effectivePolicyId;
  const accessGeneration = readSafeInteger(meta.access_generation);
  if (accessGeneration !== undefined) source.access_generation = accessGeneration;
  const claimKey = readString(meta.access_claim_key);
  if (claimKey !== undefined) source.access_claim_key = claimKey;
  return source;
}

/**
 * The authorization meta keys of one page snapshot: its effective policy id,
 * access generation (a missing generation is 0) and the `"<pageId>:<policyId>"`
 * claim key. None of them when the page has no effective policy.
 */
export function accessMetaOf(pageId: string, policy: PageStreamDoc['effectiveAccessPolicyId'], generation: number | null | undefined): Record<string, unknown> {
  if (policy === null || policy === undefined) return {};
  const policyId = typeof policy === 'string' ? policy : policy.toString();
  return { effective_policy_id: policyId, access_generation: generation ?? 0, access_claim_key: accessClaimKey(pageId, policyId) };
}

/**
 * Project a `PageStreamDoc` (Mongo lean shape) into a `SearchableDoc`
 * and route through the canonical `docToEsSource`. Centralises
 * the meta key vocabulary so we have one place to evolve. `likeCount`
 * comes from the caller's per-flush-batch `getLikeCountsBulk` fetch
 * (feature-page-relations-collections D-1/AC-9) — the `Like` collection
 * is the sole source now, there is no `doc.liker` fallback.
 */
function pageStreamDocToEsSource(doc: PageStreamDoc, bookmarkCount: number, likeCount: number, legacyAcl: boolean): OsPageSource {
  // RFC-0020 — an artifact page's body is HTML, not prose; a full
  // rebuild must apply the same exclusion `indexPageInSearch` applies on
  // the event path, or the two would disagree after a rebuild.
  const isArtifact = doc.contentType === 'artifact';
  const id = typeof doc._id === 'string' ? doc._id : doc._id.toString();
  const searchable: SearchableDoc = {
    id,
    path: doc.path,
    body: isArtifact ? '' : (doc.revision?.body ?? ''),
    meta: {
      username: doc.creator?.username,
      grant: doc.grant,
      ...(legacyAcl ? { granted_users: (doc.grantedUsers ?? []).map((u) => (typeof u === 'string' ? u : u.toString())) } : {}),
      comment_count: doc.commentCount ?? 0,
      bookmark_count: bookmarkCount,
      like_count: likeCount,
      created_at: doc.createdAt,
      updated_at: doc.updatedAt,
      // The rebuild stream is lean, so this is the stored type.
      feed_time_eligible: doc.updatedAt instanceof Date,
      ...accessMetaOf(id, doc.effectiveAccessPolicyId, doc.accessGeneration),
    },
  };
  return docToEsSource(searchable);
}

interface OsHit {
  sort?: unknown[];
  _id: unknown;
  _score?: number;
  _source?: unknown;
  highlight?: Record<string, string[]>;
}

interface OsSearchResponseBody {
  timed_out?: boolean;
  _shards?: { failed?: number };
  hits?: {
    total?: number | { value?: number; relation?: string };
    hits?: OsHit[];
  };
}

function pickSnippet(highlight: Record<string, string[]> | undefined): string | undefined {
  if (!highlight) return undefined;
  // Prefer Japanese body, then English body, then path. Pick the first
  // fragment for each — OpenSearch sorts within a field by score so
  // the first is the most relevant.
  for (const field of ['body.ja', 'body', 'path.ja', 'body.en', 'path.en']) {
    const fragments = highlight[field];
    if (fragments && fragments.length > 0) return fragments[0];
  }
  return undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function readSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && typeof (v as { toString?: () => string }).toString === 'function') {
      out.push((v as { toString: () => string }).toString());
    }
  }
  return out;
}

function readDateLike(value: unknown): Date | string | undefined {
  if (value instanceof Date) return value;
  if (typeof value === 'string') return value;
  return undefined;
}
