import { Client } from '@elastic/elasticsearch';
import { accessMetaOf, applyConfig, createElasticsearchDriver, docToEsSource, parseUri, shouldIndex } from '../driver';
import type { ElasticsearchDriverConfig, ElasticsearchDriverDeps, ESDriverState, PageStreamDoc } from '../driver';
import type { SearchableDoc, StateCell } from '@crowi/plugin-api';
import { classifyElasticsearchError, type ElasticsearchConfig, probeElasticsearchCluster, resolveVerificationRequestTimeout } from '../index';

const CONFIG: ElasticsearchDriverConfig = { url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' };

/**
 * Minimal `StateCell<T>` for these tests. `createElasticsearchDriver`
 * now takes a `StateCell<ESDriverState>` (feature-plugin-state-cell-primitive)
 * instead of a raw mutable state ref. The real implementation lives in
 * `@crowi/api` (`packages/api/src/plugin/plugin-state-cell.ts`, with its
 * own exhaustive dispose-drain unit tests) — this package only depends
 * on `@crowi/plugin-api` (the type-only contract), not `@crowi/api`, so
 * tests here need their own tiny cell. Same generation/refCount
 * algorithm as the real one, just local to this test file.
 */
function createTestStateCell<T>(initial: T): StateCell<T> {
  let generation = 0;
  let current = initial;
  const generations = new Map<number, { value: T; refCount: number; dispose?: (v: T) => void | Promise<void> }>();
  generations.set(0, { value: initial, refCount: 0 });

  function maybeDispose(gen: number): void {
    if (gen === generation) return;
    const entry = generations.get(gen);
    if (!entry || entry.refCount > 0) return;
    generations.delete(gen);
    if (entry.dispose) {
      const dispose = entry.dispose;
      // Mirrors the real cell's `.catch(() => {})` guard against an
      // unhandled promise rejection (see plugin-state-cell.ts).
      Promise.resolve()
        .then(() => dispose(entry.value))
        .catch(() => {});
    }
  }

  return {
    get: () => current,
    async withValue(fn) {
      const gen = generation;
      const entry = generations.get(gen);
      if (!entry) throw new Error('state cell: generation missing — internal invariant broken');
      entry.refCount++;
      try {
        return await fn(entry.value);
      } finally {
        entry.refCount--;
        maybeDispose(gen);
      }
    },
    set(next, opts) {
      const prevGen = generation;
      // `prevGen`'s entry always exists (created at construction or by the previous `set()`).
      const prevEntry = generations.get(prevGen)!;
      prevEntry.dispose = opts?.dispose;
      generation++;
      current = next;
      generations.set(generation, { value: next, refCount: 0 });
      maybeDispose(prevGen);
    },
  };
}

/** One acknowledged bulk item per document of an `[op, source, op, source, ...]` operations list. */
const ackItems = (operations: readonly unknown[]) => operations.filter((_, i) => i % 2 === 0).map(() => ({ index: { status: 201 } }));
/** A refresh every shard answered. */
const SHARDS_OK = { _shards: { total: 1, successful: 1, failed: 0 } };

describe('shouldIndex', () => {
  const base: PageStreamDoc = { _id: 'p1', path: '/foo', redirectTo: null, status: 'published', grant: 1 };

  it('indexes a published page', () => {
    expect(shouldIndex(base)).toBe(true);
  });

  it('excludes redirects, deleted pages and drafts', () => {
    expect(shouldIndex({ ...base, redirectTo: '/bar' })).toBe(false);
    expect(shouldIndex({ ...base, status: 'deleted' })).toBe(false);
    // Drafts have no per-viewer filter on the search route, so the rebuild
    // path must drop them just like the incremental indexing path does.
    expect(shouldIndex({ ...base, status: 'draft' })).toBe(false);
  });

  // feature-restricted-grant-share-banner §"index 側の status 境界の整合" —
  // wip / deprecated are excluded too, matching list's visibility boundary,
  // so the search hydration's status drop never turns these into
  // permanent dead hits.
  it('excludes wip and deprecated pages', () => {
    expect(shouldIndex({ ...base, status: 'wip' })).toBe(false);
    expect(shouldIndex({ ...base, status: 'deprecated' })).toBe(false);
  });
});

describe('parseUri', () => {
  it('parses host + index name', () => {
    expect(parseUri('http://127.0.0.1:9200/crowi')).toEqual({
      node: 'http://127.0.0.1:9200',
      indexName: 'crowi',
    });
    expect(parseUri('https://user:pass@example.com:9200/myidx')).toEqual({
      node: 'https://user:pass@example.com:9200',
      indexName: 'myidx',
    });
  });

  it('defaults indexName when path is empty', () => {
    expect(parseUri('http://127.0.0.1:9200')).toEqual({ node: 'http://127.0.0.1:9200', indexName: 'crowi' });
    expect(parseUri('http://elasticsearch:9200/')).toEqual({ node: 'http://elasticsearch:9200', indexName: 'crowi' });
  });

  it('throws when scheme is missing', () => {
    expect(() => parseUri('elasticsearch:9200/')).toThrow(/should starts with http/);
  });
});

describe('docToEsSource', () => {
  it('expands meta fields into ES doc fields', () => {
    const doc: SearchableDoc = {
      id: 'abc',
      path: '/foo',
      body: 'hello',
      meta: {
        username: 'alice',
        grant: 4,
        granted_users: ['u1', 'u2'],
        comment_count: 3,
        bookmark_count: 7,
        like_count: 2,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-02-01T00:00:00Z',
      },
    };
    expect(docToEsSource(doc)).toEqual({
      page_id: 'abc',
      feed_time_eligible: false,
      path: '/foo',
      body: 'hello',
      username: 'alice',
      grant: 4,
      granted_users: ['u1', 'u2'],
      comment_count: 3,
      bookmark_count: 7,
      like_count: 2,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    });
  });

  it('also accepts camelCase metadata keys', () => {
    const doc: SearchableDoc = {
      id: 'abc',
      path: '/foo',
      body: 'hello',
      meta: { grantedUsers: ['x'], commentCount: 1, bookmarkCount: 2, likeCount: 3, createdAt: new Date('2026-03-04T05:06:07Z') },
    };
    const out = docToEsSource(doc);
    expect(out.granted_users).toEqual(['x']);
    expect(out.comment_count).toBe(1);
    expect(out.bookmark_count).toBe(2);
    expect(out.like_count).toBe(3);
    expect(out.created_at).toBeInstanceOf(Date);
  });

  it('omits absent / invalid fields rather than emitting nulls', () => {
    expect(docToEsSource({ id: 'a', path: '/p', body: 'b' })).toEqual({ page_id: 'a', feed_time_eligible: false, path: '/p', body: 'b' });
  });
});

describe('createElasticsearchDriver query()', () => {
  const installFakeClient = (response: unknown) => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)), { countUsers: async () => 5 });
    const fakeSearch = jest.fn().mockResolvedValue(response);
    (driver.client as unknown as { search: typeof fakeSearch }).search = fakeSearch;
    return { driver, fakeSearch };
  };

  it('translates ES9 hits into SearchHits + maps highlight to snippet', async () => {
    const { driver, fakeSearch } = installFakeClient({
      hits: {
        total: { value: 2 },
        hits: [
          { _id: 'p1', _score: 1.5, _source: { path: '/foo' }, highlight: { 'body.ja': ['<mark>hit</mark> body'] } },
          { _id: 'p2', _score: 0.8, _source: { path: '/bar' } },
        ],
      },
    });

    const result = await driver.query({ q: 'hit', viewer: { id: 'u', username: 'alice' } });
    expect(result.total).toBe(2);
    expect(result.hits).toEqual([
      { id: 'p1', path: '/foo', score: 1.5, snippet: '<mark>hit</mark> body' },
      { id: 'p2', path: '/bar', score: 0.8 },
    ]);

    expect(fakeSearch).toHaveBeenCalledTimes(1);
    const call = fakeSearch.mock.calls[0][0];
    expect(call.index).toBe('crowi-current');
    expect(call.from).toBe(0);
    expect(call.size).toBe(50);
    expect(JSON.stringify(call)).not.toContain('"_type"');
  });

  it('handles plain-number total (ES9 with track_total_hits=false)', async () => {
    const { driver } = installFakeClient({ hits: { total: 7, hits: [] } });
    const result = await driver.query({ q: 'x' });
    expect(result.total).toBe(7);
  });

  it('clamps oversized limit and computes from from page', async () => {
    const { driver, fakeSearch } = installFakeClient({ hits: { total: 0, hits: [] } });
    await driver.query({ q: 'x', page: 3, limit: 999 });
    const call = fakeSearch.mock.calls[0][0];
    expect(call.size).toBe(200);
    expect(call.from).toBe(2 * 200); // (page-1) * size
  });
});

describe('createElasticsearchDriver index/remove()', () => {
  it('index() sends a single ES9 index request (no _type, no bulk overhead)', async () => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)));
    installFakes(driver.client);
    const fakeIndex = jest.fn().mockResolvedValue({ result: 'created' });
    (driver.client as unknown as { index: typeof fakeIndex }).index = fakeIndex;

    await driver.index({
      id: 'p1',
      path: '/p',
      body: 'b',
      meta: { username: 'alice', grant: 1 },
    });

    expect(fakeIndex).toHaveBeenCalledTimes(1);
    const call = fakeIndex.mock.calls[0][0];
    expect(call).toEqual({
      index: 'crowi-current',
      id: 'p1',
      document: { page_id: 'p1', feed_time_eligible: false, path: '/p', body: 'b', username: 'alice', grant: 1 },
      require_alias: true,
    });
    expect(JSON.stringify(call)).not.toContain('"_type"');
  });

  it('remove() sends a single ES9 delete request', async () => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)));
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockResolvedValue({ result: 'deleted' });
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await driver.remove('pX');

    expect(fakeDelete).toHaveBeenCalledTimes(1);
    expect(fakeDelete.mock.calls[0][0]).toEqual({ index: 'crowi-current', id: 'pX' });
  });

  it('remove() swallows 404 (idempotent)', async () => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)));
    const notFound = Object.assign(new Error('not found'), { statusCode: 404 });
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockRejectedValue(notFound);
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await expect(driver.remove('missing')).resolves.toBeUndefined();
  });

  it('remove() rethrows non-404 errors', async () => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)));
    const serverErr = Object.assign(new Error('boom'), { statusCode: 500 });
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockRejectedValue(serverErr);
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await expect(driver.remove('pX')).rejects.toThrow('boom');
  });
});

describe('createElasticsearchDriver rebuild() — per-flush-batch like counts (feature-page-relations-collections AC-9)', () => {
  function fakePageStreamDoc(id: string): PageStreamDoc {
    return {
      _id: id,
      path: `/${id}`,
      redirectTo: null,
      status: 'published',
      grant: 1,
      creator: { username: 'alice' },
      revision: { body: 'body' },
      commentCount: 0,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
  }

  it("buffers docs to the 2000-doc flush boundary and calls getLikeCountsBulk once per batch, scoped to that batch's page ids — never a single upfront snapshot", async () => {
    const TOTAL_DOCS = 2500;
    const docs = Array.from({ length: TOTAL_DOCS }, (_, i) => fakePageStreamDoc(`p${i}`));

    const getLikeCountsBulkCalls: string[][] = [];
    const getLikeCountsBulk = jest.fn(async (pageIds: string[]) => {
      getLikeCountsBulkCalls.push([...pageIds]);
      return new Map(pageIds.map((id) => [id, 7]));
    });

    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)), {
      iteratePages: async (handler) => {
        for (const doc of docs) await handler(doc);
      },
      countAllPages: async () => TOTAL_DOCS,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk,
    });

    const client = driver.client as unknown as {
      indices: { create: jest.Mock; existsAlias: jest.Mock; updateAliases: jest.Mock; delete: jest.Mock };
      cat: { aliases: jest.Mock; indices: jest.Mock };
      bulk: jest.Mock;
    };
    client.indices.create = jest.fn().mockResolvedValue({});
    client.indices.existsAlias = jest.fn().mockResolvedValue(false);
    client.indices.updateAliases = jest.fn().mockResolvedValue({ acknowledged: true });
    (client.indices as unknown as Record<string, jest.Mock>).refresh = jest.fn().mockResolvedValue(SHARDS_OK);
    client.indices.delete = jest.fn().mockResolvedValue({});
    client.cat.aliases = jest.fn().mockResolvedValue([]);
    client.cat.indices = jest.fn().mockResolvedValue([]);
    const bulkCalls: Array<Array<Record<string, unknown>>> = [];
    client.bulk = jest.fn(async ({ operations }: { operations: Array<Record<string, unknown>> }) => {
      bulkCalls.push(operations);
      return { errors: false, took: 1, items: ackItems(operations) };
    });

    await driver.rebuild?.();

    // 2500 docs at a 2000-doc flush boundary -> exactly 2 batches (2000 + 500),
    // never one call covering the whole rebuild.
    expect(getLikeCountsBulkCalls).toHaveLength(2);
    expect(getLikeCountsBulkCalls[0]).toHaveLength(2000);
    expect(getLikeCountsBulkCalls[1]).toHaveLength(500);
    // No overlap / gap: the two batches partition the full doc set exactly.
    const allRequestedIds = new Set([...getLikeCountsBulkCalls[0], ...getLikeCountsBulkCalls[1]]);
    expect(allRequestedIds.size).toBe(TOTAL_DOCS);

    // Each bulk() call carries 2 ops per doc (index meta + source).
    expect(bulkCalls[0]).toHaveLength(4000);
    expect(bulkCalls[1]).toHaveLength(1000);
    // The projected source doc for the first indexed page carries the
    // per-batch like count this test's stub returned.
    const firstSource = bulkCalls[0][1] as { like_count?: number };
    expect(firstSource.like_count).toBe(7);
  });

  it('throws when getLikeCountsBulk is not provided (dependency is required, not optional-with-fallback)', async () => {
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)), {
      iteratePages: async () => {},
      countAllPages: async () => 0,
      getBookmarkCountsBulk: async () => new Map(),
    });

    await expect(driver.rebuild?.()).rejects.toThrow(/getLikeCountsBulk/);
  });
});

describe('createElasticsearchDriver rebuild() — RFC-0020 artifact body exclusion (AC-CH-8)', () => {
  function fakePageStreamDoc(id: string, overrides?: Partial<PageStreamDoc>): PageStreamDoc {
    return {
      _id: id,
      path: `/${id}`,
      redirectTo: null,
      status: 'published',
      grant: 1,
      creator: { username: 'alice' },
      revision: { body: 'body text' },
      commentCount: 0,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    };
  }

  it('empties body for an artifact page while keeping its path, and keeps body for a Markdown page', async () => {
    const docs = [fakePageStreamDoc('artifact-1', { contentType: 'artifact' }), fakePageStreamDoc('markdown-1')];

    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)), {
      iteratePages: async (handler) => {
        for (const doc of docs) await handler(doc);
      },
      countAllPages: async () => docs.length,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 0])),
    });

    const client = driver.client as unknown as {
      indices: { create: jest.Mock; existsAlias: jest.Mock; updateAliases: jest.Mock; delete: jest.Mock };
      cat: { aliases: jest.Mock; indices: jest.Mock };
      bulk: jest.Mock;
    };
    client.indices.create = jest.fn().mockResolvedValue({});
    client.indices.existsAlias = jest.fn().mockResolvedValue(false);
    client.indices.updateAliases = jest.fn().mockResolvedValue({ acknowledged: true });
    (client.indices as unknown as Record<string, jest.Mock>).refresh = jest.fn().mockResolvedValue(SHARDS_OK);
    client.indices.delete = jest.fn().mockResolvedValue({});
    client.cat.aliases = jest.fn().mockResolvedValue([]);
    client.cat.indices = jest.fn().mockResolvedValue([]);
    const operations: Array<Record<string, unknown>> = [];
    client.bulk = jest.fn(async ({ operations: ops }: { operations: Array<Record<string, unknown>> }) => {
      operations.push(...ops);
      return { errors: false, took: 1, items: ackItems(ops) };
    });

    await driver.rebuild?.();

    const sources = operations.filter((op) => 'path' in op) as Array<{ path: string; body: string }>;
    const artifactSource = sources.find((s) => s.path === '/artifact-1');
    const markdownSource = sources.find((s) => s.path === '/markdown-1');
    expect(artifactSource?.body).toBe('');
    expect(markdownSource?.body).toBe('body text');
  });
});

describe('createElasticsearchDriver query() user-count caching', () => {
  it('caches countUsers() across query calls', async () => {
    const countUsers = jest.fn(async () => 42);
    const driver = createElasticsearchDriver(createTestStateCell(applyConfig(CONFIG)), { countUsers });
    const fakeSearch = jest.fn().mockResolvedValue({ hits: { total: 0, hits: [] } });
    (driver.client as unknown as { search: typeof fakeSearch }).search = fakeSearch;

    await driver.query({ q: 'a' });
    await driver.query({ q: 'b' });
    await driver.query({ q: 'c' });

    expect(countUsers).toHaveBeenCalledTimes(1);
  });
});

describe('applyConfig', () => {
  it('builds a connected state from a configured url', () => {
    const state = applyConfig(CONFIG);
    expect(state.client).not.toBeNull();
    expect(state.node).toBe('http://localhost:9200');
    expect(state.baseIndexName).toBe('crowi');
    expect(state.aliasName).toBe('crowi-current');
    expect(state.analyzer).toBe('default');
    expect(state.requestTimeout).toBe(5000);
  });

  it('uses the configured indexName when the url names no index, and the url path when it does', () => {
    const bare = applyConfig({ ...CONFIG, url: 'http://localhost:9200', indexName: 'mywiki' });
    expect(bare.baseIndexName).toBe('mywiki');
    expect(bare.aliasName).toBe('mywiki-current');
    const named = applyConfig({ ...CONFIG, url: 'http://localhost:9200/fromurl', indexName: 'mywiki' });
    expect(named.aliasName).toBe('fromurl-current');
  });

  it('yields a disabled state (client=null) when url is empty', () => {
    const state = applyConfig({ url: '', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' });
    expect(state.client).toBeNull();
    expect(state.node).toBe('');
    expect(state.aliasName).toBe('crowi-current');
  });
});

describe('reconfigure: driver bound to a StateCell', () => {
  it('a driver bound to the state cell sees the new alias on the next query', async () => {
    const cell = createTestStateCell(applyConfig(CONFIG));
    const driver = createElasticsearchDriver(cell);

    const firstSearch = jest.fn().mockResolvedValue({ hits: { total: 0, hits: [] } });
    (cell.get().client as unknown as { search: typeof firstSearch }).search = firstSearch;
    await driver.query({ q: 'before' });
    expect(firstSearch.mock.calls[0][0].index).toBe('crowi-current');

    cell.set(applyConfig({ ...CONFIG, url: 'http://es:9200/wiki', indexName: 'wiki' }));
    const secondSearch = jest.fn().mockResolvedValue({ hits: { total: 0, hits: [] } });
    (cell.get().client as unknown as { search: typeof secondSearch }).search = secondSearch;
    await driver.query({ q: 'after' });
    expect(secondSearch.mock.calls[0][0].index).toBe('wiki-current');
  });

  it('an inflight query() completes on the snapshotted old client despite a mid-flight reconfigure', async () => {
    const cell = createTestStateCell(applyConfig(CONFIG));
    const driver = createElasticsearchDriver(cell);
    const oldClient = cell.get().client;

    // Old client's search resolves only after we trigger it explicitly.
    let releaseOldSearch: (() => void) | undefined;
    const oldSearch = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseOldSearch = () => resolve({ hits: { total: 1, hits: [{ _id: 'p1', _source: { path: '/old' } }] } });
        }),
    );
    (oldClient as unknown as { search: typeof oldSearch }).search = oldSearch;

    // Start the query; it snapshots the old client via withValue().
    const inflight = driver.query({ q: 'inflight' });
    await Promise.resolve(); // let query() reach the snapshot + await

    // Reconfigure mid-flight: swaps in a brand-new client.
    cell.set(applyConfig({ ...CONFIG, url: 'http://es:9200/wiki', indexName: 'wiki' }));
    expect(cell.get().client).not.toBe(oldClient);

    // The inflight query must still resolve via the OLD client.
    releaseOldSearch?.();
    const result = await inflight;
    expect(oldSearch).toHaveBeenCalledTimes(1);
    expect(result.hits[0].path).toBe('/old');
  });

  it('a reconfigure dispose() is deferred until the inflight query() (holding a withValue()) settles (AC-3)', async () => {
    const cell = createTestStateCell(applyConfig(CONFIG));
    const driver = createElasticsearchDriver(cell);
    const oldClient = cell.get().client;

    let releaseOldSearch: (() => void) | undefined;
    const oldSearch = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseOldSearch = () => resolve({ hits: { total: 0, hits: [] } });
        }),
    );
    (oldClient as unknown as { search: typeof oldSearch }).search = oldSearch;

    const inflight = driver.query({ q: 'inflight' });
    await Promise.resolve();

    const dispose = jest.fn();
    cell.set(applyConfig({ ...CONFIG, url: 'http://es:9200/wiki', indexName: 'wiki' }), { dispose });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dispose).not.toHaveBeenCalled();

    releaseOldSearch?.();
    await inflight;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('throws "Search not configured" from query / rebuild once url is reconfigured to empty', async () => {
    const cell = createTestStateCell(applyConfig(CONFIG));
    const driver = createElasticsearchDriver(cell);
    cell.set(applyConfig({ ...CONFIG, url: '' }));

    await expect(driver.query({ q: 'x' })).rejects.toThrow(/Search not configured/);
    // Single-document writes without a client are a successful no-op (not built yet).
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).resolves.toBeUndefined();
    await expect(driver.remove('p')).resolves.toBeUndefined();
    expect(driver.rebuild).toBeDefined();
    await expect(driver.rebuild?.()).rejects.toThrow(/Search not configured/);
  });
});

describe('plugin reconfigure() hook', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pluginModule = require('../index') as typeof import('../index');
  const plugin = pluginModule.default;

  // Mirrors `PluginManager.getOrCreateStateCell()`: one cell per test
  // (reset in `beforeEach`), shared across every `makeCtx()`-built ctx
  // in that test — exactly like the real activation-time `ctx` and a
  // later `reconfigure(ctx)` share one cell via the plugin name (AC-2).
  let sharedCell: StateCell<unknown> | undefined;

  beforeEach(() => {
    sharedCell = undefined;
  });

  const makeCtx = (config: Record<string, unknown>) => {
    const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const models: Record<string, unknown> = {
      Page: { allPageCount: async () => 0, getStreamOfFindAll: () => ({ eachAsync: async () => {} }) },
      Bookmark: { aggregate: async () => [] },
      User: { countDocuments: () => ({ exec: async () => 0 }) },
    };
    return {
      log,
      config: <T>() => config as T,
      model: (name: string) => models[name],
      setConfig: async () => {},
      dependencyConfig: <T>() => ({}) as T,
      state: <T>(initial: T): StateCell<T> => {
        if (!sharedCell) sharedCell = createTestStateCell(initial) as StateCell<unknown>;
        return sharedCell as StateCell<T>;
      },
    };
  };

  it('exposes reconfigure (so PluginInfo.supportsHotReload is derived true)', () => {
    expect(typeof plugin.reconfigure).toBe('function');
  });

  it('swaps the live client and closes the previous one once drained (AC-3/AC-5)', async () => {
    const { registerSearch, reconfigure } = plugin;
    if (!registerSearch || !reconfigure) throw new Error('plugin must expose registerSearch + reconfigure');

    const registry = { register: jest.fn() };
    const bootCtx = makeCtx({ url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerSearch(registry as any, bootCtx as any);

    const driver = registry.register.mock.calls[0][1] as import('../driver').ElasticsearchDriver;
    const firstClient = driver.client;
    const close = jest.fn().mockResolvedValue(undefined);
    (firstClient as unknown as { close: typeof close }).close = close;

    const reCtx = makeCtx({ url: 'http://es:9200/wiki', indexName: 'wiki', requestTimeout: 9000, analyzer: 'kuromoji' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await reconfigure(reCtx as any);

    expect(driver.baseIndexName).toBe('wiki');
    expect(driver.aliasName).toBe('wiki-current');
    expect(driver.client).not.toBe(firstClient);

    // No search/index/remove/rebuild was in flight against the previous
    // client, so its dispose (close()) fires on the next microtask —
    // not fire-and-forget the instant reconfigure() returns, but not
    // held up either.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('resets the "activated at boot" flag on a later registerSearch() call with an empty url (regression: stale flag must not survive a re-run)', async () => {
    const { registerSearch, reconfigure } = plugin;
    if (!registerSearch || !reconfigure) throw new Error('plugin must expose registerSearch + reconfigure');

    // First "boot": url is configured, so the driver registers and the
    // internal `activatedAtBoot` flag flips to true.
    const registry1 = { register: jest.fn() };
    const bootCtx = makeCtx({ url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerSearch(registry1 as any, bootCtx as any);
    expect(registry1.register).toHaveBeenCalledTimes(1);

    // A later `registerSearch()` call against the same module instance
    // sees an empty url and must reset the flag rather than leave it
    // stuck at `true` from the earlier call — without the fix,
    // `reconfigure()` below would wrongly skip its "restart required"
    // guard and proceed as if a driver were still live.
    const registry2 = { register: jest.fn() };
    const emptyUrlCtx = makeCtx({ url: '', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerSearch(registry2 as any, emptyUrlCtx as any);
    expect(registry2.register).not.toHaveBeenCalled();

    const reCtx = makeCtx({ url: 'http://es:9200/wiki', indexName: 'wiki', requestTimeout: 9000, analyzer: 'kuromoji' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await reconfigure(reCtx as any);

    expect(reCtx.log.warn).toHaveBeenCalledWith(expect.stringContaining('restart is required'));
  });
});

describe('probeElasticsearchCluster / verifyConfig (feature-plugin-config-live-verification, AC-5)', () => {
  const CONFIG: ElasticsearchConfig = { url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' };

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pluginModule = require('../index') as typeof import('../index');
  const plugin = pluginModule.default;

  it('AC-5: plugin.verifyConfig builds its client from the snapshot config with maxRetries 0 and requestTimeout capped at 10s, is info-only, and always closes', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const esModule = require('@elastic/elasticsearch') as typeof import('@elastic/elasticsearch');
    const OriginalClient = esModule.Client;
    const info = jest.fn().mockResolvedValue({ cluster_name: 'test' });
    const close = jest.fn().mockResolvedValue(undefined);
    const search = jest.fn();
    const index = jest.fn();
    const capturedOptions: Array<{ node?: string; maxRetries?: number; requestTimeout?: number }> = [];

    // Spies on the constructor itself (not just prototype methods, as the
    // rest of this describe block does) — the options object handed to
    // `new Client(...)` is otherwise unobservable, and that's exactly what
    // this test needs to prove: a snapshot-derived node, a hardcoded
    // maxRetries: 0, and the requestTimeout cap.
    const clientSpy = jest.spyOn(esModule, 'Client').mockImplementation(function (
      this: unknown,
      opts: { node?: string; maxRetries?: number; requestTimeout?: number },
    ) {
      capturedOptions.push(opts);
      return Object.assign(Object.create(OriginalClient.prototype), { info, close, search, index });
      // biome-ignore lint/suspicious/noExplicitAny: mockImplementation's constructor signature is looser than the real overload set
    } as any);

    const snapshotConfig: ElasticsearchConfig = {
      url: 'https://es-user:es-pass@es.example.com:9243/snapshot-index',
      indexName: 'snapshot-index',
      requestTimeout: 120_000, // above the 10s cap — must be clamped, not passed through
      analyzer: 'default',
    };
    const snapshot = {
      config: <T>() => snapshotConfig as unknown as T,
      dependencyConfig: (): never => {
        throw new Error('elasticsearch has no dependencies');
      },
    };

    const result = await plugin.verifyConfig!(snapshot, { timeoutMs: 10_000 });

    expect(result).toEqual({ status: 'ok' });
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0].node).toContain('es.example.com');
    expect(capturedOptions[0].maxRetries).toBe(0);
    expect(capturedOptions[0].requestTimeout).toBe(10_000);
    expect(info).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    // info-only: no index/search call is ever made by verification.
    expect(search).not.toHaveBeenCalled();
    expect(index).not.toHaveBeenCalled();

    clientSpy.mockRestore();
  });

  // `probeElasticsearchCluster` builds its own one-shot client internally
  // (never the driver's hot-reload `StateCell` client), so there is no
  // instance to monkey-patch externally — override the prototype for the
  // duration of each test instead (same "don't mock the whole SDK module,
  // patch the specific method" spirit as `driver.client.search = ...`
  // elsewhere in this file, just at the prototype level since no instance
  // is reachable ahead of time).
  const originalInfo = Client.prototype.info;
  const originalClose = Client.prototype.close;

  afterEach(() => {
    Client.prototype.info = originalInfo;
    Client.prototype.close = originalClose;
  });

  it('AC-5: a successful info() call reports ok and always closes the one-shot client', async () => {
    const info = jest.fn().mockResolvedValue({ cluster_name: 'test' });
    const close = jest.fn().mockResolvedValue(undefined);
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.info = info as any;
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.close = close as any;

    const result = await probeElasticsearchCluster(CONFIG);

    expect(result).toEqual({ status: 'ok' });
    expect(info).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('never retries on failure (maxRetries: 0) — info() is attempted exactly once even when it keeps failing', async () => {
    const info = jest.fn().mockRejectedValue(Object.assign(new Error('down'), { name: 'ConnectionError' }));
    const close = jest.fn().mockResolvedValue(undefined);
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.info = info as any;
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.close = close as any;

    const result = await probeElasticsearchCluster(CONFIG);

    expect(result).toEqual({ status: 'failed', reason: 'unreachable' });
    // The real client's own retry policy is what `maxRetries: 0` disables;
    // this mock always fails regardless of retries, so a single call here
    // is exactly what we'd see with retries turned off. Not a proof the
    // SDK's internal retry logic is wired correctly (that's the SDK's own
    // test suite's job) — see `resolveVerificationRequestTimeout` below
    // for the same "assert the input we hand the SDK" pattern applied to
    // `requestTimeout`, which — unlike `maxRetries` — has no visible
    // proxy at all through a mocked client method.
    expect(info).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a malformed url (parseUri throws) never constructs/closes a client and reports unknown', async () => {
    const close = jest.fn();
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.close = close as any;

    const result = await probeElasticsearchCluster({ ...CONFIG, url: 'not-a-url' });

    expect(result).toEqual({ status: 'failed', reason: 'unknown' });
    expect(close).not.toHaveBeenCalled();
  });

  it('closes the client even when info() rejects', async () => {
    const info = jest.fn().mockRejectedValue(new Error('boom'));
    const close = jest.fn().mockResolvedValue(undefined);
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.info = info as any;
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.close = close as any;

    await probeElasticsearchCluster(CONFIG);

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a close() failure is swallowed and never overrides a successful verdict', async () => {
    const info = jest.fn().mockResolvedValue({});
    const close = jest.fn().mockRejectedValue(new Error('close failed'));
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.info = info as any;
    // biome-ignore lint/suspicious/noExplicitAny: prototype override needs a loose signature to match the real client's overloads
    Client.prototype.close = close as any;

    const result = await probeElasticsearchCluster(CONFIG);

    expect(result).toEqual({ status: 'ok' });
  });
});

describe('resolveVerificationRequestTimeout (feature-plugin-config-live-verification §3/§4)', () => {
  it('passes an already-small requestTimeout through unchanged', () => {
    expect(resolveVerificationRequestTimeout(5000)).toBe(5000);
  });

  it('caps a large operator-configured requestTimeout at 10s', () => {
    expect(resolveVerificationRequestTimeout(120_000)).toBe(10_000);
  });

  it('caps exactly at the 10s boundary', () => {
    expect(resolveVerificationRequestTimeout(10_000)).toBe(10_000);
    expect(resolveVerificationRequestTimeout(10_001)).toBe(10_000);
  });
});

describe('classifyElasticsearchError (feature-plugin-config-live-verification AC-12-adjacent table)', () => {
  it.each([401, 403])('a direct .statusCode of %d -> auth-failed', (statusCode) => {
    expect(classifyElasticsearchError(Object.assign(new Error('x'), { statusCode }))).toBe('auth-failed');
  });

  it('a .meta.statusCode of 401/403 -> auth-failed', () => {
    expect(classifyElasticsearchError({ meta: { statusCode: 401 } })).toBe('auth-failed');
    expect(classifyElasticsearchError({ meta: { statusCode: 403 } })).toBe('auth-failed');
  });

  it('statusCode 404 -> resource-missing', () => {
    expect(classifyElasticsearchError(Object.assign(new Error('x'), { statusCode: 404 }))).toBe('resource-missing');
  });

  it.each(['ConnectionError', 'TimeoutError', 'NoLivingConnectionsError'])('a %s -> unreachable', (name) => {
    expect(classifyElasticsearchError({ name })).toBe('unreachable');
  });

  it('anything not in the table -> unknown', () => {
    expect(classifyElasticsearchError(new Error('mystery'))).toBe('unknown');
    expect(classifyElasticsearchError(Object.assign(new Error('x'), { statusCode: 500 }))).toBe('unknown');
    expect(classifyElasticsearchError({ name: 'SomeOtherError' })).toBe('unknown');
  });
});

const ok = <T>(value: T): T => value;
const MODULE = '@crowi/plugin-search-elasticsearch';
const makeDriver = (deps: ElasticsearchDriverDeps = {}, config: ElasticsearchDriverConfig = CONFIG) => {
  const cell = createTestStateCell(applyConfig(config));
  const driver = createElasticsearchDriver(cell, deps);
  return { driver, reconfigure: (next: ElasticsearchDriverConfig) => cell.set(applyConfig(next)) };
};
const indexDocOf = (call: unknown) => (call as { document: unknown }).document;
const bulkOpsOf = (call: unknown) => (call as { operations: unknown[] }).operations;
const searchBodyOf = (call: unknown) => call as { track_total_hits?: boolean; query?: unknown };
const createdMappingOf = (call: unknown) => call as { mappings: { properties: Record<string, unknown> } };

// ---------------------------------------------------------------------------
// RFC-0026 search contract: authorization source keys, the indexed set,
// exact totals, single-document readiness and the authorization mapping.
// ---------------------------------------------------------------------------

type FakeClient = {
  indices: Record<string, jest.Mock>;
  cat: Record<string, jest.Mock>;
  index: jest.Mock;
  delete: jest.Mock;
  bulk: jest.Mock;
  search: jest.Mock;
};

const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 });

/** Install fakes for every client call the driver can make; the alias is ready by default. */
const installFakes = (client: unknown): FakeClient => {
  const fake = client as FakeClient;
  fake.indices.existsAlias = jest.fn().mockResolvedValue(ok(true));
  fake.indices.exists = jest.fn().mockResolvedValue(ok(false));
  fake.indices.putMapping = jest.fn().mockResolvedValue(ok({ acknowledged: true }));
  fake.indices.create = jest.fn().mockResolvedValue(ok({ acknowledged: true }));
  fake.indices.updateAliases = jest.fn().mockResolvedValue(ok({ acknowledged: true }));
  fake.indices.delete = jest.fn().mockResolvedValue(ok({ acknowledged: true }));
  fake.cat.aliases = jest.fn().mockResolvedValue(ok([]));
  fake.cat.indices = jest.fn().mockResolvedValue(ok([]));
  fake.index = jest.fn().mockResolvedValue(ok({ result: 'created' }));
  fake.delete = jest.fn().mockResolvedValue(ok({ result: 'deleted' }));
  fake.bulk = jest.fn(async ({ operations }: { operations: unknown[] }) => ok({ errors: false, took: 1, items: ackItems(operations) }));
  fake.indices.refresh = jest.fn().mockResolvedValue(ok(SHARDS_OK));
  fake.search = jest.fn().mockResolvedValue(ok({ hits: { total: 0, hits: [] } }));
  return fake;
};

const makeLog = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });

const POLICY = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const objectIdLike = (hex: string) => ({ toString: () => hex });

const streamDoc = (id: string, overrides: Partial<PageStreamDoc> = {}): PageStreamDoc => ({
  _id: objectIdLike(id),
  path: `/${id}`,
  redirectTo: null,
  status: 'published',
  grant: 1,
  creator: { username: 'alice' },
  revision: { body: `body of ${id}` },
  ...overrides,
});

const rebuildWith = async (docs: PageStreamDoc[], log = makeLog(), options?: { legacyAcl?: boolean }, config?: ElasticsearchDriverConfig) => {
  const deps: Parameters<typeof makeDriver>[0] = {
    log,
    iteratePages: async (handler) => {
      for (const doc of docs) await handler(doc);
    },
    countAllPages: async () => docs.length,
    getBookmarkCountsBulk: async () => new Map(),
    getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 0])),
  };
  const { driver } = makeDriver(deps, config);
  const client = installFakes(driver.client);
  client.indices.existsAlias.mockResolvedValue(ok(false));
  await driver.rebuild?.(options);
  const ops = client.bulk.mock.calls.flatMap((call) => bulkOpsOf(call[0]));
  const sources = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < ops.length; i += 2) sources.set((ops[i] as { index: { _id: string } }).index._id, ops[i + 1] as Record<string, unknown>);
  return { driver, client, sources };
};

describe('highlight offsets in the rebuild mapping', () => {
  type FieldMapping = { index_options?: string; fields?: Record<string, FieldMapping> };

  const createdFields = async (analyzer: ElasticsearchDriverConfig['analyzer']) => {
    const { client } = await rebuildWith([streamDoc('aaaaaaaaaaaaaaaaaaaaaaaa')], makeLog(), undefined, { ...CONFIG, analyzer });
    return createdMappingOf(client.indices.create.mock.calls[0][0]).mappings.properties as Record<'path' | 'body', FieldMapping>;
  };

  it.each(['kuromoji', 'sudachi'] as const)('%s stores offsets on body and body.ja only', async (analyzer) => {
    const { body, path } = await createdFields(analyzer);

    expect(body.index_options).toBe('offsets');
    expect(body.fields?.ja?.index_options).toBe('offsets');
    expect(body.fields?.en).toBeDefined();
    expect(body.fields?.en?.index_options).toBeUndefined();
    expect(path.index_options).toBeUndefined();
    expect(path.fields?.ja).toBeDefined();
    expect(path.fields?.ja?.index_options).toBeUndefined();
  });

  it('default stores offsets on body but not on body.en', async () => {
    const { body } = await createdFields('default');

    expect(body.index_options).toBe('offsets');
    expect(body.fields?.en).toBeDefined();
    expect(body.fields?.en?.index_options).toBeUndefined();
  });
});

describe('legacy ACL fields in the rebuild', () => {
  it('rebuild without legacyAcl omits granted_users', async () => {
    const pageId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const docs = [streamDoc(pageId, { grantedUsers: ['u1'] })];

    expect((await rebuildWith(docs)).sources.get(pageId)?.granted_users).toEqual(['u1']);
    const without = (await rebuildWith(docs, makeLog(), { legacyAcl: false })).sources.get(pageId) ?? {};
    expect(without.path).toBe(`/${pageId}`);
    expect('granted_users' in without).toBe(false);
  });
});

describe('D-2 authorization source keys', () => {
  it('D-2 の3キーの docToEsSource / rebuild bulk payload、claim key の page:policy 正規化と nullish policy 時の省略、mapping keyword/long/keyword', async () => {
    const pageId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    // ObjectId-shaped and string policy refs give the same canonical keys.
    expect(accessMetaOf(pageId, objectIdLike(POLICY), 3)).toEqual({
      effective_policy_id: POLICY,
      access_generation: 3,
      access_claim_key: `${pageId}:${POLICY}`,
    });
    expect(accessMetaOf(pageId, POLICY, 3)).toEqual(accessMetaOf(pageId, objectIdLike(POLICY), 3));
    // A nullish generation is 0; a value past 32 bits is kept as is.
    expect(accessMetaOf(pageId, POLICY, null).access_generation).toBe(0);
    expect(accessMetaOf(pageId, POLICY, undefined).access_generation).toBe(0);
    expect(accessMetaOf(pageId, POLICY, 2 ** 40).access_generation).toBe(2 ** 40);
    // No effective policy: none of the three keys.
    expect(accessMetaOf(pageId, null, 5)).toEqual({});
    expect(accessMetaOf(pageId, undefined, 5)).toEqual({});

    // docToEsSource copies the three keys through explicitly.
    const source = docToEsSource({ id: pageId, path: '/p', body: 'b', meta: { grant: 1, ...accessMetaOf(pageId, POLICY, 2 ** 40) } });
    expect(source).toEqual({
      page_id: pageId,
      feed_time_eligible: false,
      path: '/p',
      body: 'b',
      grant: 1,
      effective_policy_id: POLICY,
      access_generation: 2 ** 40,
      access_claim_key: `${pageId}:${POLICY}`,
    });
    expect(docToEsSource({ id: pageId, path: '/p', body: 'b', meta: { access_generation: 1.5 } }).access_generation).toBeUndefined();

    // The rebuild stream projects the same keys from the same row.
    const { client, sources } = await rebuildWith([
      streamDoc(pageId, { effectiveAccessPolicyId: objectIdLike(POLICY), accessGeneration: 2 ** 40 }),
      streamDoc('cccccccccccccccccccccccc', { effectiveAccessPolicyId: POLICY, accessGeneration: null }),
      streamDoc('dddddddddddddddddddddddd', { effectiveAccessPolicyId: null, accessGeneration: 9 }),
    ]);
    expect(sources.get(pageId)).toMatchObject({ effective_policy_id: POLICY, access_generation: 2 ** 40, access_claim_key: `${pageId}:${POLICY}` });
    expect(sources.get('cccccccccccccccccccccccc')).toMatchObject({ access_generation: 0, access_claim_key: `cccccccccccccccccccccccc:${POLICY}` });
    const noPolicy = sources.get('dddddddddddddddddddddddd') ?? {};
    expect('effective_policy_id' in noPolicy || 'access_generation' in noPolicy || 'access_claim_key' in noPolicy).toBe(false);

    // The new index's mapping declares keyword / long / keyword.
    const properties = createdMappingOf(client.indices.create.mock.calls[0][0]).mappings.properties;
    expect(properties.effective_policy_id).toEqual({ type: 'keyword' });
    expect(properties.access_generation).toEqual({ type: 'long' });
    expect(properties.access_claim_key).toEqual({ type: 'keyword' });
  });
});

describe('S-1 / S-2 indexed set in the rebuild', () => {
  it('S-1 / S-2 の同じ fixture matrix を rebuild bulk と比較し、creator 欠損の公開 Page、marker 付き Page の source を確認', async () => {
    const included = {
      published: streamDoc('published'),
      legacyNullStatus: streamDoc('legacy-null', { status: null as unknown as string }),
      creatorless: streamDoc('creatorless', { creator: undefined }),
      marked: streamDoc('marked', { effectiveAccessPolicyId: POLICY, accessGeneration: 2, accessPolicyTransition: { operationId: 'op' } }),
      artifact: streamDoc('artifact', { contentType: 'artifact', revision: { body: '<html></html>' } }),
    };
    const excluded = {
      draft: streamDoc('draft', { status: 'draft' }),
      deleted: streamDoc('deleted', { status: 'deleted' }),
      wip: streamDoc('wip', { status: 'wip' }),
      deprecated: streamDoc('deprecated', { status: 'deprecated' }),
      transitional: streamDoc('renaming', { status: 'renaming' }),
      redirect: streamDoc('redirect', { redirectTo: '/elsewhere' }),
      emptyRedirect: streamDoc('empty-redirect', { redirectTo: '' }),
      noRevision: streamDoc('no-revision', { revision: undefined }),
      nullBody: streamDoc('null-body', { revision: { body: null as unknown as string } }),
      emptyBody: streamDoc('empty-body', { revision: { body: '' } }),
      emptyArtifact: streamDoc('empty-artifact', { contentType: 'artifact', revision: { body: '' } }),
    };
    const { sources } = await rebuildWith([...Object.values(included), ...Object.values(excluded)]);
    expect([...sources.keys()].sort()).toEqual(['artifact', 'creatorless', 'legacy-null', 'marked', 'published']);
    expect(sources.get('creatorless')?.username).toBeUndefined();
    expect(sources.get('creatorless')?.path).toBe('/creatorless');
    expect(sources.get('marked')).toMatchObject({ effective_policy_id: POLICY, access_generation: 2, access_claim_key: `marked:${POLICY}` });
    expect(sources.get('artifact')).toMatchObject({ path: '/artifact', body: '' });
    // shouldIndex is the same set the event path uses
    for (const doc of Object.values(included)) expect(shouldIndex(doc)).toBe(true);
    for (const key of ['draft', 'deleted', 'wip', 'deprecated', 'transitional', 'redirect', 'emptyRedirect'] as const)
      expect(shouldIndex(excluded[key])).toBe(false);
  });
});

describe('D-6 capability and D-3 exact totals', () => {
  it('D-6のcapability=trueとquery failure', async () => {
    const { driver } = makeDriver();
    expect(driver.supportsAuthorizationFilter).toBe(true);
    const client = installFakes(driver.client);
    client.search.mockRejectedValue(Object.assign(new Error('cluster down'), { statusCode: 503 }));
    await expect(driver.query({ q: 'x', viewer: { id: 'u', username: 'alice' } })).rejects.toThrow('cluster down');
  });

  it('D-3のtrack_total_hits転送、numeric/object total、gte/timeout/partial failure拒否', async () => {
    const { driver } = makeDriver();
    const client = installFakes(driver.client);
    const authorization = { level: 'read' as const, authority: 'model' as const, allowedPolicyIds: ['p1'], allowedClaims: [], modelState: 'ready' as const };
    const answer = async (response: unknown) => {
      client.search.mockResolvedValueOnce(ok(response));
      return driver.query({ q: 'x', viewer: { id: 'u', username: 'alice' }, authorization });
    };

    expect((await answer({ hits: { total: 7, hits: [] } })).total).toBe(7);
    const request = searchBodyOf(client.search.mock.calls[0][0]);
    expect(request.track_total_hits).toBe(true);
    expect(JSON.stringify(request.query)).toContain('effective_policy_id');

    expect((await answer({ hits: { total: { value: 5, relation: 'eq' }, hits: [] } })).total).toBe(5);
    expect((await answer({ hits: { total: { value: 4 }, hits: [] } })).total).toBe(4);
    await expect(answer({ hits: { total: { value: 10000, relation: 'gte' }, hits: [] } })).rejects.toThrow(/exact total/);
    await expect(answer({ timed_out: true, hits: { total: { value: 3, relation: 'eq' }, hits: [] } })).rejects.toThrow(/every shard/);
    await expect(answer({ _shards: { total: 2, failed: 1 }, hits: { total: { value: 3, relation: 'eq' }, hits: [] } })).rejects.toThrow(/every shard/);
    await expect(answer({ hits: { hits: [] } })).rejects.toThrow(/exact total/);
  });
});

describe('N-1 single-document readiness and M-2 authorization mapping', () => {
  it('N-1 の client未設定/alias名が空いている状態で index/remove/mapping/create 未呼出、index の require_alias、alias確認rejectを失敗とする。M-2 の mapping→index・失敗→再試行・StateCell差替後の別client、mapping時のN-1再確認がfalseなら正常終了し成功をmemoizeしない', async () => {
    // No client configured: a successful no-op, nothing to call.
    const unset = makeDriver({}, { ...CONFIG, url: '' }).driver;
    await expect(unset.isIndexingAvailable?.()).resolves.toBe(false);
    await expect(unset.index({ id: 'p', path: '/p', body: 'b' })).resolves.toBeUndefined();
    await expect(unset.remove('p')).resolves.toBeUndefined();

    // The alias name is free: a no-op without mapping / write / create.
    const { driver, reconfigure } = makeDriver();
    let client = installFakes(driver.client);
    client.indices.existsAlias.mockResolvedValue(ok(false));
    await expect(driver.isIndexingAvailable?.()).resolves.toBe(false);
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).resolves.toBeUndefined();
    await expect(driver.remove('p')).resolves.toBeUndefined();
    expect(client.indices.putMapping).not.toHaveBeenCalled();
    expect(client.index).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
    expect(client.indices.create).not.toHaveBeenCalled();

    // A failing alias check is a failure, never "absent".
    client.indices.existsAlias.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(driver.isIndexingAvailable?.()).rejects.toThrow('ECONNREFUSED');
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).rejects.toThrow('ECONNREFUSED');
    await expect(driver.remove('p')).rejects.toThrow('ECONNREFUSED');
    expect(client.index).not.toHaveBeenCalled();

    // Ready: mapping first, then the write with require_alias; the mapping is remembered.
    client.indices.existsAlias.mockResolvedValue(ok(true));
    await driver.index({ id: 'p', path: '/p', body: 'b' });
    await driver.index({ id: 'q', path: '/q', body: 'b' });
    expect(client.indices.putMapping).toHaveBeenCalledTimes(1);
    expect(client.indices.putMapping.mock.invocationCallOrder[0]).toBeLessThan(client.index.mock.invocationCallOrder[0]);
    expect(client.index.mock.calls[0][0]).toMatchObject({ index: 'crowi-current', id: 'p', require_alias: true });
    expect(indexDocOf(client.index.mock.calls[0][0])).toEqual({ page_id: 'p', feed_time_eligible: false, path: '/p', body: 'b' });

    // A different connection re-applies the mapping.
    reconfigure({ ...CONFIG, url: 'http://search:9200/wiki', indexName: 'wiki' });
    client = installFakes(driver.client);
    await driver.index({ id: 'p', path: '/p', body: 'b' });
    expect(client.indices.putMapping).toHaveBeenCalledTimes(1);
    expect(client.index.mock.calls[0][0]).toMatchObject({ index: 'wiki-current' });

    // A mapping failure is a fixed error, no write; the next call retries.
    reconfigure({ ...CONFIG, url: 'http://search:9200/retry', indexName: 'retry' });
    client = installFakes(driver.client);
    client.indices.putMapping.mockRejectedValueOnce(Object.assign(new Error('mapper_parsing_exception'), { statusCode: 400 }));
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).rejects.toMatchObject({ code: 'SEARCH_INDEX_MAP_FAILED' });
    expect(client.index).not.toHaveBeenCalled();
    await driver.index({ id: 'p', path: '/p', body: 'b' });
    expect(client.indices.putMapping).toHaveBeenCalledTimes(2);
    expect(client.index).toHaveBeenCalledTimes(1);

    // Writes that start together share one mapping request. Its failure reaches each of them, is logged once with its
    // status and without the cluster's text, and is not remembered.
    const log = makeLog();
    const together = makeDriver({ log });
    const sharing = installFakes(together.driver.client);
    sharing.indices.putMapping.mockRejectedValueOnce(
      Object.assign(new Error('http://user:pw@search:9200 timed out'), { name: 'ResponseError', statusCode: 503 }),
    );
    const docs = ['a', 'b', 'c'].map((id) => ({ id, path: `/${id}`, body: 'b' }));
    const failed = await Promise.allSettled(docs.map((doc) => together.driver.index(doc)));
    expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(sharing.indices.putMapping).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls).toEqual([
      [expect.any(String), expect.objectContaining({ code: 'SEARCH_INDEX_MAP_FAILED', errorName: 'ResponseError', status: 503 })],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('search:9200');
    await Promise.all(docs.map((doc) => together.driver.index(doc)));
    expect(sharing.indices.putMapping).toHaveBeenCalledTimes(2);
    expect(sharing.index).toHaveBeenCalledTimes(3);

    // Mapping not-found and the re-check says not ready: a normal no-op, not remembered.
    reconfigure({ ...CONFIG, url: 'http://search:9200/gone', indexName: 'gone' });
    client = installFakes(driver.client);
    client.indices.putMapping.mockRejectedValueOnce(notFound());
    client.indices.existsAlias.mockResolvedValueOnce(ok(true)).mockResolvedValueOnce(ok(false));
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).resolves.toBeUndefined();
    expect(client.index).not.toHaveBeenCalled();
    await driver.index({ id: 'p', path: '/p', body: 'b' });
    expect(client.indices.putMapping).toHaveBeenCalledTimes(2);

    // Index not-found (the alias vanished after the check): re-checked, a no-op when not ready.
    client.index.mockRejectedValueOnce(notFound());
    client.indices.existsAlias.mockResolvedValueOnce(ok(true)).mockResolvedValueOnce(ok(false));
    await expect(driver.index({ id: 'r', path: '/r', body: 'b' })).resolves.toBeUndefined();
    // ...and a failure when the index is still there.
    client.index.mockRejectedValueOnce(notFound());
    await expect(driver.index({ id: 's', path: '/s', body: 'b' })).rejects.toThrow('not found');
  });

  it('N-1 alias-name-conflict: existsAlias=false / exists=true で isIndexingAvailable・index・remove が固定エラーと warning を出し mapping/write/create 未呼出。not-found後の再確認で占有を検出した場合もno-opにしない。exists確認rejectを不在に丸めず、concrete index削除後は未準備、rebuild後は利用可能へ再判定', async () => {
    const log = makeLog();
    const { driver } = makeDriver({ log });
    const client = installFakes(driver.client);
    client.indices.existsAlias.mockResolvedValue(ok(false));
    client.indices.exists.mockResolvedValue(ok(true));

    await expect(driver.isIndexingAvailable?.()).rejects.toMatchObject({ code: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).rejects.toMatchObject({ code: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    await expect(driver.remove('p')).rejects.toMatchObject({ code: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    expect(client.indices.putMapping).not.toHaveBeenCalled();
    expect(client.index).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
    expect(client.indices.create).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(3);
    for (const call of log.warn.mock.calls) {
      expect(call[1]).toEqual({ code: 'SEARCH_INDEX_ALIAS_CONFLICT', module: MODULE });
      expect(JSON.stringify(call)).not.toContain('localhost');
    }

    // Detected on the re-check after a not-found: still the conflict, never a no-op.
    client.indices.existsAlias.mockReset().mockResolvedValueOnce(ok(true)).mockResolvedValue(ok(false));
    client.index.mockRejectedValueOnce(notFound());
    await expect(driver.index({ id: 'p', path: '/p', body: 'b' })).rejects.toMatchObject({ code: 'SEARCH_INDEX_ALIAS_CONFLICT' });

    // A failing concrete-index check is not "absent".
    client.indices.exists.mockRejectedValueOnce(new Error('security_exception'));
    await expect(driver.isIndexingAvailable?.()).rejects.toThrow('security_exception');

    // The concrete index deleted: not ready; after a rebuild created the alias: usable.
    client.indices.exists.mockResolvedValue(ok(false));
    await expect(driver.isIndexingAvailable?.()).resolves.toBe(false);
    client.indices.existsAlias.mockResolvedValue(ok(true));
    await expect(driver.isIndexingAvailable?.()).resolves.toBe(true);
  });

  it('N-1: alias名が空いている状態での単一文書操作→初回rebuildがlive PageとD-2のmappingから作成→通常index可能。未準備中の古いpayloadを再送せず現在の3キーとS-1対象集合が入る', async () => {
    const live = [streamDoc('live', { effectiveAccessPolicyId: POLICY, accessGeneration: 4 }), streamDoc('live-draft', { status: 'draft' })];
    const { driver } = makeDriver({
      iteratePages: async (handler) => {
        for (const doc of live) await handler(doc);
      },
      countAllPages: async () => live.length,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 0])),
    });
    const client = installFakes(driver.client);
    client.indices.existsAlias.mockResolvedValue(ok(false));

    // Before the first rebuild: a stale single-document write is a no-op and is not replayed.
    await driver.index({ id: 'live', path: '/stale-path', body: 'stale body', meta: { effective_policy_id: 'old-policy' } });
    expect(client.index).not.toHaveBeenCalled();

    await driver.rebuild?.();
    const properties = createdMappingOf(client.indices.create.mock.calls[0][0]).mappings.properties;
    expect(properties.access_claim_key).toEqual({ type: 'keyword' });
    const ops = client.bulk.mock.calls.flatMap((call) => bulkOpsOf(call[0]));
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({
      path: '/live',
      body: 'body of live',
      effective_policy_id: POLICY,
      access_generation: 4,
      access_claim_key: `live:${POLICY}`,
    });
    expect(JSON.stringify(ops)).not.toContain('stale');

    // Once the alias exists, single-document writes go through.
    client.indices.existsAlias.mockResolvedValue(ok(true));
    await driver.index({ id: 'live', path: '/live', body: 'edited' });
    expect(client.index).toHaveBeenCalledTimes(1);
    expect(client.index.mock.calls[0][0]).toMatchObject({ require_alias: true });
  });
});

describe('実rebuild fixtureのpolicy ID/generation/markerとalias ACK、authority別のhits/total、adminなし、先頭/中間/末尾bulk例外・item error・応答欠落でrejectかつalias/cleanup未実行、refresh/alias ACK失敗、existsAlias例外・不正応答とexists=true後cat.aliases例外・空/不正応答はrejectしてupdateAliases/cleanupゼロ・旧alias保持、正常falseだけ初回alias作成可、再試行成功', () => {
  const OLD_INDEX = 'crowi-20250101000000000-abcd';
  const docsOf = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      streamDoc(i.toString(16).padStart(24, '0'), {
        effectiveAccessPolicyId: POLICY,
        accessGeneration: i,
        accessPolicyTransition: i === 0 ? { operationId: 'op' } : null,
      }),
    );

  /** One rebuild over `docs` with the alias already on `OLD_INDEX`; `arrange` adjusts the fakes before it runs. */
  const rebuild = async (docs: PageStreamDoc[], arrange: (client: FakeClient) => void = () => undefined) => {
    const { driver } = makeDriver({
      log: makeLog(),
      iteratePages: async (handler) => {
        for (const doc of docs) await handler(doc);
      },
      countAllPages: async () => docs.length,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 0])),
    });
    const client = installFakes(driver.client);
    client.indices.existsAlias.mockResolvedValue(ok(true));
    client.cat.aliases.mockResolvedValue(ok([{ alias: 'crowi', index: OLD_INDEX }]));
    client.cat.indices.mockResolvedValue(ok([{ index: OLD_INDEX }]));
    arrange(client);
    const outcome = await driver.rebuild?.().then(
      () => 'ok' as const,
      (err: unknown) => err as Error & { reason?: string },
    );
    return { driver, client, outcome };
  };

  const untouchedAlias = (client: FakeClient) => {
    expect(client.indices.updateAliases).not.toHaveBeenCalled();
    expect(client.indices.delete).not.toHaveBeenCalled();
  };

  it('indexes the policy id, generation and marker of every Page, switches the acknowledged alias off the old index and cleans it up', async () => {
    const { client, outcome } = await rebuild(docsOf(3));
    expect(outcome).toBe('ok');
    const ops = client.bulk.mock.calls.flatMap((call) => bulkOpsOf(call[0]));
    expect(ops[1]).toMatchObject({ effective_policy_id: POLICY, access_generation: 0, access_claim_key: `${'0'.repeat(24)}:${POLICY}` });
    expect(client.indices.refresh).toHaveBeenCalledTimes(1);
    const actions = (client.indices.updateAliases.mock.calls[0][0] as { actions: Record<string, { index: string }>[] }).actions;
    expect(actions).toEqual(expect.arrayContaining([expect.objectContaining({ remove: expect.objectContaining({ index: OLD_INDEX }) })]));
    expect(client.indices.delete).toHaveBeenCalledWith({ index: [OLD_INDEX] });
  });

  it('filters by the authority it is given and answers its hits and exact total, with no administrator bypass', async () => {
    const { driver } = makeDriver();
    const client = installFakes(driver.client);
    client.search.mockResolvedValue(
      ok({
        hits: {
          total: { value: 2, relation: 'eq' },
          hits: [
            { _id: 'a', _source: { path: '/a' } },
            { _id: 'b', _source: { path: '/b' } },
          ],
        },
      }),
    );
    const bodies: string[] = [];
    for (const authority of ['legacy', 'model'] as const) {
      const result = await driver.query({
        q: 'x',
        viewer: { id: 'u', username: 'alice', admin: true } as never,
        authorization: { level: 'read', authority, allowedPolicyIds: [POLICY], allowedClaims: [], modelState: 'ready' },
      });
      expect({ authority, ids: result.hits.map((hit) => hit.id), total: result.total }).toEqual({ authority, ids: ['a', 'b'], total: 2 });
      bodies.push(JSON.stringify(searchBodyOf(client.search.mock.calls[client.search.mock.calls.length - 1]?.[0]).query));
    }
    expect(bodies[1]).toContain('effective_policy_id');
    expect(bodies[0]).not.toEqual(bodies[1]);
    for (const body of bodies) expect(body).not.toMatch(/admin/i);
  });

  it.each([
    ['the first', 0],
    ['a middle', 1],
    ['the last', 2],
  ])('rejects when %s bulk request throws, and never moves or cleans the alias', async (_label, failing) => {
    const { client, outcome } = await rebuild(docsOf(4001), (fake) => {
      let call = 0;
      fake.bulk.mockImplementation(async ({ operations }: { operations: unknown[] }) => {
        if (call++ === failing) throw new Error('connect ECONNRESET search.internal:9200');
        return ok({ errors: false, items: ackItems(operations) });
      });
    });
    expect(outcome).toMatchObject({ reason: 'bulk-request-failed' });
    expect(String((outcome as Error).message)).not.toContain('ECONNRESET');
    untouchedAlias(client);
  });

  it('rejects an item error, an answer without items and an unreadable answer, and never moves the alias', async () => {
    const answers: Array<[unknown, string]> = [
      [{ errors: true, items: [{ index: { status: 400, error: { type: 'mapper_parsing_exception' } } }] }, 'bulk-item-failed'],
      [{ errors: false, items: [{ index: { status: 500 } }] }, 'bulk-item-failed'],
      [{ errors: false }, 'bulk-response-unreadable'],
      [{ errors: false, items: [] }, 'bulk-response-unreadable'],
      [null, 'bulk-response-unreadable'],
    ];
    for (const [answer, reason] of answers) {
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.bulk.mockResolvedValue(ok(answer)));
      expect({ reason: (outcome as { reason?: string }).reason }).toEqual({ reason });
      untouchedAlias(client);
    }
  });

  it('rejects a failed or partial refresh before the switch, and an unacknowledged switch before the cleanup', async () => {
    for (const refresh of [Promise.reject(new Error('refresh failed')), Promise.resolve({ _shards: { total: 2, successful: 1, failed: 1 } })]) {
      refresh.catch(() => undefined);
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.indices.refresh.mockReturnValue(refresh));
      expect(outcome).toMatchObject({ reason: 'refresh-failed' });
      untouchedAlias(client);
    }
    for (const answer of [{ acknowledged: false }, {}]) {
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.indices.updateAliases.mockResolvedValue(ok(answer)));
      expect(outcome).toMatchObject({ reason: 'alias-switch-failed' });
      expect(client.indices.delete).not.toHaveBeenCalled();
    }
  });

  it('switches the alias when every active shard refreshed and only unassigned replicas are missing (a single-node cluster)', async () => {
    const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.indices.refresh.mockResolvedValue({ _shards: { total: 2, successful: 1, failed: 0 } }));
    expect(outcome).toBe('ok');
    expect(client.indices.updateAliases).toHaveBeenCalledTimes(1);
  });

  it('refuses to read an alias it cannot read as absent, keeping the old alias, and creates the first alias only on a plain false', async () => {
    const reads: Array<(fake: FakeClient) => void> = [
      (fake) => fake.indices.existsAlias.mockRejectedValue(new Error('timeout')),
      (fake) => fake.indices.existsAlias.mockResolvedValue(ok({ body: false })),
      (fake) => fake.cat.aliases.mockRejectedValue(new Error('cat failed')),
      (fake) => fake.cat.aliases.mockResolvedValue(ok([])),
      (fake) => fake.cat.aliases.mockResolvedValue(ok([{ alias: 'crowi' }])),
      (fake) => fake.cat.aliases.mockResolvedValue(ok('not-a-list')),
    ];
    for (const arrange of reads) {
      const { client, outcome } = await rebuild(docsOf(1), arrange);
      expect(outcome).toMatchObject({ reason: 'alias-read-failed' });
      untouchedAlias(client);
    }
    const first = await rebuild(docsOf(1), (fake) => fake.indices.existsAlias.mockResolvedValue(ok(false)));
    expect(first.outcome).toBe('ok');
    expect((first.client.indices.updateAliases.mock.calls[0][0] as { actions: unknown[] }).actions).toHaveLength(1);
  });

  it('succeeds on a retry after a failed rebuild', async () => {
    const failed = await rebuild(docsOf(2), (fake) => fake.bulk.mockRejectedValueOnce(new Error('boom')));
    expect(failed.outcome).toMatchObject({ reason: 'bulk-request-failed' });
    const retried = await rebuild(docsOf(2));
    expect(retried.outcome).toBe('ok');
    expect(retried.client.indices.updateAliases).toHaveBeenCalledTimes(1);
  });
});

describe('newest-first search and time-sort capability', () => {
  const ID_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const ID_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const T1 = Date.parse('2026-05-01T00:00:00.000Z');
  const T0 = Date.parse('2026-04-01T00:00:00.000Z');
  const hit = (id: string, time: number, path = `/${id}`) => ({ _id: id, _source: { path }, sort: [time, id] });
  const answered = (hits: unknown[], extra: Record<string, unknown> = {}) => ok({ timed_out: false, _shards: { failed: 0 }, hits: { hits }, ...extra });
  const setup = () => {
    const { driver } = makeDriver();
    const client = installFakes(driver.client);
    return { driver, client };
  };
  const run = { q: 'x', sort: 'updatedAtDesc' as const, limit: 2, viewer: { id: 'u', username: 'alice' } };

  it('sends the keyset request without totals, highlight or scoring and reads positions from the sort values', async () => {
    const { driver, client } = setup();
    client.search.mockResolvedValueOnce(answered([hit(ID_B, T1), hit(ID_A, T1)]));
    const after = { updatedAt: '2026-06-01T00:00:00.000Z', id: ID_A };

    const result = await driver.query({ ...run, after, updatedAtMax: '2026-06-02T00:00:00.000Z' });

    expect(result).toEqual({
      total: 0,
      hits: [
        { id: ID_B, path: `/${ID_B}`, updatedAt: '2026-05-01T00:00:00.000Z' },
        { id: ID_A, path: `/${ID_A}`, updatedAt: '2026-05-01T00:00:00.000Z' },
      ],
      next: { updatedAt: '2026-05-01T00:00:00.000Z', id: ID_A },
    });
    const call = client.search.mock.calls[0][0] as { allow_partial_search_results?: boolean; index?: string };
    expect(call.index).toBe('crowi-current');
    expect(call.allow_partial_search_results).toBe(false);
    const body = call as unknown as Record<string, unknown>;
    expect(body.size).toBe(2);
    expect(body.sort).toEqual([{ updated_at: 'desc' }, { page_id: 'desc' }]);
    expect(body.search_after).toEqual([Date.parse(after.updatedAt), ID_A]);
    expect(body.track_total_hits).toBe(false);
    expect(body._source).toEqual(['path']);
    expect(body.from).toBeUndefined();
    expect(body.highlight).toBeUndefined();
  });

  it('asks for at least one hit when the limit is below one', async () => {
    const { driver, client } = setup();
    client.search.mockResolvedValueOnce(answered([hit(ID_B, T1)]));
    await driver.query({ ...run, limit: 0.5 });
    expect((client.search.mock.calls[0][0] as unknown as { size: number }).size).toBe(1);
  });

  it('has no continuation when fewer than the requested hits come back', async () => {
    const { driver, client } = setup();
    client.search.mockResolvedValueOnce(answered([hit(ID_B, T1)]));
    const result = await driver.query(run);
    expect(result.next).toBeUndefined();
  });

  it('answers a query with no positive term without searching, after checking the authorization', async () => {
    const { driver, client } = setup();
    await expect(driver.query({ ...run, q: '-gone' })).resolves.toEqual({ total: 0, hits: [] });
    await expect(driver.query({ ...run, q: '   ' })).resolves.toEqual({ total: 0, hits: [] });
    expect(client.search).not.toHaveBeenCalled();
    const unavailable = { level: 'read' as const, authority: 'model' as const, allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' as const };
    await expect(driver.query({ ...run, q: '-gone', authorization: unavailable })).rejects.toThrow(/unavailable/);
  });

  it.each([
    ['timed out', answered([], { timed_out: true })],
    ['a failed shard', answered([], { _shards: { failed: 1 } })],
    ['no completion status', ok({ hits: { hits: [] } })],
    ['a hit without sort values', answered([{ _id: ID_A, _source: { path: '/a' } }])],
    ['a sort id that is not the document id', answered([{ _id: ID_B, _source: { path: '/a' }, sort: [T1, ID_A] }])],
    ['a non-numeric time', answered([{ _id: ID_A, _source: { path: '/a' }, sort: ['2026', ID_A] }])],
    ['ascending hits', answered([hit(ID_A, T0), hit(ID_B, T1)])],
    ['a repeated position', answered([hit(ID_A, T1), hit(ID_A, T1)])],
    ['more hits than asked for', answered([hit(ID_B, T1), hit(ID_A, T1), hit(ID_A, T0)])],
  ])('rejects %s', async (_label, response) => {
    const { driver, client } = setup();
    client.search.mockResolvedValueOnce(response);
    await expect(driver.query(run)).rejects.toThrow();
  });

  it('rejects a hit that is not older than the requested position', async () => {
    const { driver, client } = setup();
    client.search.mockResolvedValueOnce(answered([hit(ID_B, T1)]));
    await expect(driver.query({ ...run, after: { updatedAt: new Date(T0).toISOString(), id: ID_A } })).rejects.toThrow(/out of order/);
  });

  const currentMapping = {
    _meta: { crowi_feed_time_sort: 1 },
    properties: { page_id: { type: 'keyword' }, feed_time_eligible: { type: 'boolean' } },
  };
  const capabilitiesOf = async (mappings: unknown) => {
    const { driver, client } = setup();
    (client.indices as unknown as Record<string, jest.Mock>).getMapping = jest.fn().mockResolvedValue(ok(mappings));
    return driver.capabilities?.();
  };

  it('reports the time sort for an index built from the current mapping', async () => {
    await expect(capabilitiesOf({ 'crowi-1': { mappings: currentMapping } })).resolves.toEqual({ timeSort: true, indexLagMs: 10000 });
  });

  it.each([
    ['no index', {}],
    ['several indices', { a: { mappings: currentMapping }, b: { mappings: currentMapping } }],
    ['no marker', { a: { mappings: { properties: currentMapping.properties } } }],
    ['dynamically mapped fields', { a: { mappings: { ...currentMapping, properties: { ...currentMapping.properties, page_id: { type: 'text' } } } } }],
    [
      'doc values off',
      { a: { mappings: { ...currentMapping, properties: { ...currentMapping.properties, page_id: { type: 'keyword', doc_values: false } } } } },
    ],
    ['a missing eligibility field', { a: { mappings: { ...currentMapping, properties: { page_id: { type: 'keyword' } } } } }],
  ])('asks for a rebuild with %s', async (_label, mappings) => {
    await expect(capabilitiesOf(mappings)).resolves.toEqual({ timeSort: false, timeSortUnavailableReason: 'rebuild-required' });
  });

  it('asks for a rebuild when no alias exists, and rejects an unreadable answer or an alias conflict', async () => {
    const { driver, client } = setup();
    client.indices.existsAlias.mockResolvedValue(ok(false));
    await expect(driver.capabilities?.()).resolves.toEqual({ timeSort: false, timeSortUnavailableReason: 'rebuild-required' });
    client.indices.exists.mockResolvedValue(ok(true));
    await expect(driver.capabilities?.()).rejects.toMatchObject({ code: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    await expect(capabilitiesOf(null)).rejects.toThrow(/unreadable/);
  });

  it('reports not-configured without a client', async () => {
    const { driver } = makeDriver({}, { ...CONFIG, url: '' });
    await expect(driver.capabilities?.()).resolves.toEqual({ timeSort: false, timeSortUnavailableReason: 'not-configured' });
  });

  it('marks only documents with a stored date as eligible, on single writes and in the rebuild', async () => {
    const eligible = (meta: Record<string, unknown>) => docToEsSource({ id: ID_A, path: '/p', body: 'b', meta }).feed_time_eligible;
    const date = new Date(T1);
    expect(eligible({ updated_at: date })).toBe(true);
    expect(eligible({ updated_at: date, feed_time_eligible: true })).toBe(true);
    // A stored string is cast to a Date by hydration; the flag keeps what was stored.
    expect(eligible({ updated_at: date, feed_time_eligible: false })).toBe(false);
    expect(eligible({ updated_at: '2026-05-01T00:00:00.000Z' })).toBe(false);
    expect(eligible({ updated_at: null })).toBe(false);
    expect(eligible({})).toBe(false);

    const { sources } = await rebuildWith([
      streamDoc('dated', { updatedAt: date }),
      streamDoc('stringly', { updatedAt: '2026-05-01T00:00:00.000Z' as unknown as Date }),
      streamDoc('undated', { updatedAt: undefined }),
    ]);
    expect(sources.get('dated')).toMatchObject({ page_id: 'dated', feed_time_eligible: true });
    // Kept for the ranked search, with its value untouched.
    expect(sources.get('stringly')).toMatchObject({ feed_time_eligible: false, updated_at: '2026-05-01T00:00:00.000Z' });
    expect(sources.get('undated')).toMatchObject({ feed_time_eligible: false });
  });

  it.each(['default', 'kuromoji', 'sudachi'] as const)('creates the %s index with the time-sort mapping', async (analyzer) => {
    const { client } = await rebuildWith([], undefined, undefined, { ...CONFIG, analyzer });
    const { mappings } = createdMappingOf(client.indices.create.mock.calls[0][0]) as unknown as {
      mappings: { _meta?: unknown; properties: Record<string, unknown> };
    };
    expect(mappings._meta).toEqual({ crowi_feed_time_sort: 1 });
    expect(mappings.properties.page_id).toEqual({ type: 'keyword' });
    expect(mappings.properties.feed_time_eligible).toEqual({ type: 'boolean' });
  });
});
