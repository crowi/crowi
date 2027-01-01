import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { accessMetaOf, applyConfig, applyConfigInPlace, createOpenSearchDriver, docToEsSource, parseUri, shouldIndex } from '../driver';
import type { OpenSearchDriverConfig, OpenSearchDriverDeps, PageStreamDoc } from '../driver';
import type { SearchableDoc } from '@crowi/plugin-api';

const CONFIG: OpenSearchDriverConfig = { url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' };

/** One acknowledged bulk item per document of an `[op, source, op, source, ...]` body. */
const ackItems = (operations: readonly unknown[]) => operations.filter((_, i) => i % 2 === 0).map(() => ({ index: { status: 201 } }));
/** A refresh every shard answered, in the SDK's response envelope. */
const SHARDS_OK = { body: { _shards: { total: 1, successful: 1, failed: 0 } }, statusCode: 200 };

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
    expect(parseUri('http://opensearch:9200/')).toEqual({ node: 'http://opensearch:9200', indexName: 'crowi' });
  });

  it('throws when scheme is missing', () => {
    expect(() => parseUri('opensearch:9200/')).toThrow(/should starts with http/);
  });
});

describe('docToEsSource', () => {
  it('expands meta fields into search doc fields', () => {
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

describe('createOpenSearchDriver query()', () => {
  // OpenSearch 3.x SDK returns `{ body, statusCode, ... }` — every
  // mocked response wraps the payload to match.
  const installFakeClient = (responseBody: unknown) => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG), { countUsers: async () => 5 });
    const fakeSearch = jest.fn().mockResolvedValue({ body: responseBody, statusCode: 200 });
    (driver.client as unknown as { search: typeof fakeSearch }).search = fakeSearch;
    return { driver, fakeSearch };
  };

  it('translates hits into SearchHits + maps highlight to snippet', async () => {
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
    // OpenSearch 3.x SDK takes the body under `body`, not inlined.
    expect(call.body.from).toBe(0);
    expect(call.body.size).toBe(50);
    expect(JSON.stringify(call)).not.toContain('"_type"');
  });

  it('handles plain-number total (track_total_hits=false)', async () => {
    const { driver } = installFakeClient({ hits: { total: 7, hits: [] } });
    const result = await driver.query({ q: 'x' });
    expect(result.total).toBe(7);
  });

  it('clamps oversized limit and computes from from page', async () => {
    const { driver, fakeSearch } = installFakeClient({ hits: { total: 0, hits: [] } });
    await driver.query({ q: 'x', page: 3, limit: 999 });
    const call = fakeSearch.mock.calls[0][0];
    expect(call.body.size).toBe(200);
    expect(call.body.from).toBe(2 * 200); // (page-1) * size
  });
});

describe('createOpenSearchDriver index/remove()', () => {
  it('index() sends a single index request (passes body under `body`)', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG));
    installFakes(driver.client);
    const fakeIndex = jest.fn().mockResolvedValue({ body: { result: 'created' }, statusCode: 201 });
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
      body: { page_id: 'p1', feed_time_eligible: false, path: '/p', body: 'b', username: 'alice', grant: 1 },
      require_alias: true,
    });
    expect(JSON.stringify(call)).not.toContain('"_type"');
  });

  it('remove() sends a single delete request', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG));
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockResolvedValue({ body: { result: 'deleted' }, statusCode: 200 });
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await driver.remove('pX');

    expect(fakeDelete).toHaveBeenCalledTimes(1);
    expect(fakeDelete.mock.calls[0][0]).toEqual({ index: 'crowi-current', id: 'pX' });
  });

  it('remove() swallows 404 (idempotent)', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG));
    const notFound = Object.assign(new Error('not found'), { statusCode: 404 });
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockRejectedValue(notFound);
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await expect(driver.remove('missing')).resolves.toBeUndefined();
  });

  it('remove() rethrows non-404 errors', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG));
    const serverErr = Object.assign(new Error('boom'), { statusCode: 500 });
    installFakes(driver.client);
    const fakeDelete = jest.fn().mockRejectedValue(serverErr);
    (driver.client as unknown as { delete: typeof fakeDelete }).delete = fakeDelete;

    await expect(driver.remove('pX')).rejects.toThrow('boom');
  });
});

describe('createOpenSearchDriver query() user-count caching', () => {
  it('caches countUsers() across query calls', async () => {
    const countUsers = jest.fn(async () => 42);
    const driver = createOpenSearchDriver(applyConfig(CONFIG), { countUsers });
    const fakeSearch = jest.fn().mockResolvedValue({ body: { hits: { total: 0, hits: [] } }, statusCode: 200 });
    (driver.client as unknown as { search: typeof fakeSearch }).search = fakeSearch;

    await driver.query({ q: 'a' });
    await driver.query({ q: 'b' });
    await driver.query({ q: 'c' });

    expect(countUsers).toHaveBeenCalledTimes(1);
  });
});

describe('createOpenSearchDriver rebuild()', () => {
  // Minimal end-to-end check of the rebuild plumbing against a mock
  // client. We're not exercising every SDK quirk — the unit tests
  // above cover query/index/remove individually — just confirming the
  // bulk shape and alias swap respect the SDK 3.x conventions.
  //
  // The SDK exposes `client.indices`, `client.cat`, `client.bulk` etc.
  // through readonly getters, so we patch the methods on the namespace
  // objects rather than replacing the namespaces wholesale.
  it('uses `body` (not `operations`) for the bulk call', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG), {
      iteratePages: async (handler) => {
        await handler({
          _id: 'p1',
          path: '/p1',
          redirectTo: null,
          status: 'published',
          grant: 1,
          creator: { username: 'alice' },
          revision: { body: 'hello world' },
        });
      },
      countAllPages: async () => 1,
      getBookmarkCountsBulk: async () => new Map([['p1', 3]]),
      getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 9])),
    });

    const fakeCreate = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    const fakeBulk = jest.fn(async ({ body }: { body: unknown[]; operations?: unknown }) => ({
      body: { errors: false, took: 1, items: ackItems(body) },
      statusCode: 200,
    }));
    const fakeExistsAlias = jest.fn().mockResolvedValue({ body: false, statusCode: 404 });
    const fakeCatAliases = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    const fakeCatIndices = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    const fakeUpdateAliases = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    const fakeIndicesDelete = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });

    // The SDK lazily creates `indices` / `cat` namespaces via getters,
    // so reading them once materialises a real object we can mutate.
    const client = driver.client as unknown as {
      indices: Record<string, jest.Mock>;
      cat: Record<string, jest.Mock>;
      bulk: jest.Mock;
    };
    client.indices.create = fakeCreate;
    client.indices.existsAlias = fakeExistsAlias;
    client.indices.updateAliases = fakeUpdateAliases;
    client.indices.delete = fakeIndicesDelete;
    client.cat.aliases = fakeCatAliases;
    client.cat.indices = fakeCatIndices;
    client.indices.refresh = jest.fn().mockResolvedValue(SHARDS_OK);
    client.bulk = fakeBulk;

    await driver.rebuild?.();

    // bulk() receives `body: [<op>, <doc>, ...]` — the SDK 3.x form.
    expect(fakeBulk).toHaveBeenCalledTimes(1);
    const bulkCall = fakeBulk.mock.calls[0][0];
    expect(Array.isArray(bulkCall.body)).toBe(true);
    expect(bulkCall.body.length).toBe(2); // 1 index op + 1 doc
    expect(bulkCall.body[0]).toMatchObject({ index: { _id: 'p1' } });
    expect(bulkCall.body[1]).toMatchObject({ path: '/p1', body: 'hello world', username: 'alice', bookmark_count: 3, like_count: 9 });
    // Negative check: we are NOT using ES 9's `operations` key.
    expect(bulkCall.operations).toBeUndefined();

    // create() also takes body wrapper for index settings/mappings.
    expect(fakeCreate).toHaveBeenCalledTimes(1);
    expect(fakeCreate.mock.calls[0][0].body).toBeDefined();

    // alias swap wraps actions under body.
    expect(fakeUpdateAliases).toHaveBeenCalledTimes(1);
    const updateCall = fakeUpdateAliases.mock.calls[0][0];
    expect(updateCall.body?.actions).toBeDefined();
  });

  // feature-page-relations-collections AC-9 — Like counts are fetched per
  // 2000-doc flush batch (scoped to that batch's page ids), never as one
  // upfront snapshot of the whole rebuild the way bookmark counts are.
  it('buffers docs to the 2000-doc flush boundary and calls getLikeCountsBulk once per batch', async () => {
    const TOTAL_DOCS = 2500;
    const docs: PageStreamDoc[] = Array.from({ length: TOTAL_DOCS }, (_, i) => ({
      _id: `p${i}`,
      path: `/p${i}`,
      redirectTo: null,
      status: 'published',
      grant: 1,
      creator: { username: 'alice' },
      revision: { body: 'body' },
    }));

    const getLikeCountsBulkCalls: string[][] = [];
    const getLikeCountsBulk = jest.fn(async (pageIds: string[]) => {
      getLikeCountsBulkCalls.push([...pageIds]);
      return new Map(pageIds.map((id) => [id, 7]));
    });

    const driver = createOpenSearchDriver(applyConfig(CONFIG), {
      iteratePages: async (handler) => {
        for (const doc of docs) await handler(doc);
      },
      countAllPages: async () => TOTAL_DOCS,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk,
    });

    const client = driver.client as unknown as {
      indices: Record<string, jest.Mock>;
      cat: Record<string, jest.Mock>;
      bulk: jest.Mock;
    };
    client.indices.create = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    client.indices.existsAlias = jest.fn().mockResolvedValue({ body: false, statusCode: 404 });
    client.indices.updateAliases = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    (client.indices as unknown as Record<string, jest.Mock>).refresh = jest.fn().mockResolvedValue(SHARDS_OK);
    client.indices.delete = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    client.cat.aliases = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    client.cat.indices = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    const bulkCalls: Array<Array<Record<string, unknown>>> = [];
    client.bulk = jest.fn(async ({ body }: { body: Array<Record<string, unknown>> }) => {
      bulkCalls.push(body);
      return { body: { errors: false, took: 1, items: ackItems(body) }, statusCode: 200 };
    });

    await driver.rebuild?.();

    // 2500 docs at a 2000-doc flush boundary -> exactly 2 batches (2000 + 500).
    expect(getLikeCountsBulkCalls).toHaveLength(2);
    expect(getLikeCountsBulkCalls[0]).toHaveLength(2000);
    expect(getLikeCountsBulkCalls[1]).toHaveLength(500);
    const allRequestedIds = new Set([...getLikeCountsBulkCalls[0], ...getLikeCountsBulkCalls[1]]);
    expect(allRequestedIds.size).toBe(TOTAL_DOCS);

    expect(bulkCalls[0]).toHaveLength(4000);
    expect(bulkCalls[1]).toHaveLength(1000);
    const firstSource = bulkCalls[0][1] as { like_count?: number };
    expect(firstSource.like_count).toBe(7);
  });

  it('throws when getLikeCountsBulk is not provided (dependency is required, not optional-with-fallback)', async () => {
    const driver = createOpenSearchDriver(applyConfig(CONFIG), {
      iteratePages: async () => {},
      countAllPages: async () => 0,
      getBookmarkCountsBulk: async () => new Map(),
    });

    await expect(driver.rebuild?.()).rejects.toThrow(/getLikeCountsBulk/);
  });

  // RFC-0020 (AC-CH-8) — mirrors the Elasticsearch driver's own case:
  // the two drivers must agree on this after a rebuild.
  it('empties body for an artifact page while keeping its path, and keeps body for a Markdown page', async () => {
    const docs: PageStreamDoc[] = [
      {
        _id: 'artifact-1',
        path: '/artifact-1',
        redirectTo: null,
        status: 'published',
        grant: 1,
        creator: { username: 'alice' },
        revision: { body: 'body text' },
        contentType: 'artifact',
      },
      {
        _id: 'markdown-1',
        path: '/markdown-1',
        redirectTo: null,
        status: 'published',
        grant: 1,
        creator: { username: 'alice' },
        revision: { body: 'body text' },
      },
    ];

    const driver = createOpenSearchDriver(applyConfig(CONFIG), {
      iteratePages: async (handler) => {
        for (const doc of docs) await handler(doc);
      },
      countAllPages: async () => docs.length,
      getBookmarkCountsBulk: async () => new Map(),
      getLikeCountsBulk: async (pageIds) => new Map(pageIds.map((id) => [id, 0])),
    });

    const client = driver.client as unknown as {
      indices: Record<string, jest.Mock>;
      cat: Record<string, jest.Mock>;
      bulk: jest.Mock;
    };
    client.indices.create = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    client.indices.existsAlias = jest.fn().mockResolvedValue({ body: false, statusCode: 404 });
    client.indices.updateAliases = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    (client.indices as unknown as Record<string, jest.Mock>).refresh = jest.fn().mockResolvedValue(SHARDS_OK);
    client.indices.delete = jest.fn().mockResolvedValue({ body: { acknowledged: true }, statusCode: 200 });
    client.cat.aliases = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    client.cat.indices = jest.fn().mockResolvedValue({ body: [], statusCode: 200 });
    const body: Array<Record<string, unknown>> = [];
    client.bulk = jest.fn(async (call: { body: Array<Record<string, unknown>> }) => {
      body.push(...call.body);
      return { body: { errors: false, took: 1, items: ackItems(call.body) }, statusCode: 200 };
    });

    await driver.rebuild?.();

    const sources = body.filter((op) => 'path' in op) as Array<{ path: string; body: string }>;
    const artifactSource = sources.find((s) => s.path === '/artifact-1');
    const markdownSource = sources.find((s) => s.path === '/markdown-1');
    expect(artifactSource?.body).toBe('');
    expect(markdownSource?.body).toBe('body text');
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

describe('reconfigure: applyConfigInPlace + driver state ref', () => {
  it('swaps state.client and returns the previous client for closing', () => {
    const state = applyConfig(CONFIG);
    const firstClient = state.client;
    const { oldClient } = applyConfigInPlace(state, { ...CONFIG, url: 'http://other:9200/other' });
    expect(oldClient).toBe(firstClient);
    expect(state.client).not.toBe(firstClient);
    expect(state.client).not.toBeNull();
  });

  it('updates baseIndexName / aliasName / analyzer / requestTimeout in place', () => {
    const state = applyConfig(CONFIG);
    applyConfigInPlace(state, { url: 'http://os:9200/wiki', indexName: 'wiki', requestTimeout: 12000, analyzer: 'kuromoji' });
    expect(state.baseIndexName).toBe('wiki');
    expect(state.aliasName).toBe('wiki-current');
    expect(state.analyzer).toBe('kuromoji');
    expect(state.requestTimeout).toBe(12000);
    expect(state.node).toBe('http://os:9200');
  });

  it('a driver bound to the state ref sees the new alias on the next query', async () => {
    const state = applyConfig(CONFIG);
    const driver = createOpenSearchDriver(state);

    const firstSearch = jest.fn().mockResolvedValue({ body: { hits: { total: 0, hits: [] } }, statusCode: 200 });
    (state.client as unknown as { search: typeof firstSearch }).search = firstSearch;
    await driver.query({ q: 'before' });
    expect(firstSearch.mock.calls[0][0].index).toBe('crowi-current');

    applyConfigInPlace(state, { ...CONFIG, url: 'http://os:9200/wiki', indexName: 'wiki' });
    const secondSearch = jest.fn().mockResolvedValue({ body: { hits: { total: 0, hits: [] } }, statusCode: 200 });
    (state.client as unknown as { search: typeof secondSearch }).search = secondSearch;
    await driver.query({ q: 'after' });
    expect(secondSearch.mock.calls[0][0].index).toBe('wiki-current');
  });

  it('an inflight query() completes on the snapshotted old client despite a mid-flight reconfigure', async () => {
    const state = applyConfig(CONFIG);
    const driver = createOpenSearchDriver(state);
    const oldClient = state.client;

    // Old client's search resolves only after we trigger it explicitly.
    let releaseOldSearch: (() => void) | undefined;
    const oldSearch = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseOldSearch = () => resolve({ body: { hits: { total: 1, hits: [{ _id: 'p1', _source: { path: '/old' } }] } }, statusCode: 200 });
        }),
    );
    (oldClient as unknown as { search: typeof oldSearch }).search = oldSearch;

    // Start the query; it snapshots the old client.
    const inflight = driver.query({ q: 'inflight' });
    await Promise.resolve(); // let query() reach the snapshot + await

    // Reconfigure mid-flight: swaps in a brand-new client.
    applyConfigInPlace(state, { ...CONFIG, url: 'http://os:9200/wiki', indexName: 'wiki' });
    expect(state.client).not.toBe(oldClient);

    // The inflight query must still resolve via the OLD client.
    releaseOldSearch?.();
    const result = await inflight;
    expect(oldSearch).toHaveBeenCalledTimes(1);
    expect(result.hits[0].path).toBe('/old');
  });

  it('throws "Search not configured" from query / rebuild once url is reconfigured to empty', async () => {
    const state = applyConfig(CONFIG);
    const driver = createOpenSearchDriver(state);
    applyConfigInPlace(state, { ...CONFIG, url: '' });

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
    };
  };

  it('exposes reconfigure (so PluginInfo.supportsHotReload is derived true)', () => {
    expect(typeof plugin.reconfigure).toBe('function');
  });

  it('swaps the live client and closes the previous one fire-and-forget', async () => {
    const { registerSearch, reconfigure } = plugin;
    if (!registerSearch || !reconfigure) throw new Error('plugin must expose registerSearch + reconfigure');

    const registry = { register: jest.fn() };
    const bootCtx = makeCtx({ url: 'http://localhost:9200/crowi', indexName: 'crowi', requestTimeout: 5000, analyzer: 'default' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    registerSearch(registry as any, bootCtx as any);

    const driver = registry.register.mock.calls[0][1] as import('../driver').OpenSearchDriver;
    const firstClient = driver.client;
    const close = jest.fn().mockResolvedValue(undefined);
    (firstClient as unknown as { close: typeof close }).close = close;

    const reCtx = makeCtx({ url: 'http://os:9200/wiki', indexName: 'wiki', requestTimeout: 9000, analyzer: 'kuromoji' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await reconfigure(reCtx as any);

    expect(driver.baseIndexName).toBe('wiki');
    expect(driver.aliasName).toBe('wiki-current');
    expect(driver.client).not.toBe(firstClient);
    // close() is fire-and-forget but must have been invoked.
    expect(close).toHaveBeenCalledTimes(1);
  });
});

const ok = <T>(value: T) => ({ body: value, statusCode: 200 });
const MODULE = '@crowi/plugin-search-opensearch';
const makeDriver = (deps: OpenSearchDriverDeps = {}, config: OpenSearchDriverConfig = CONFIG) => {
  const state = applyConfig(config);
  const driver = createOpenSearchDriver(state, deps);
  return { driver, reconfigure: (next: OpenSearchDriverConfig) => applyConfigInPlace(state, next) };
};
const indexDocOf = (call: unknown) => (call as { body: unknown }).body;
const bulkOpsOf = (call: unknown) => (call as { body: unknown[] }).body;
const searchBodyOf = (call: unknown) => (call as { body: { track_total_hits?: boolean; query?: unknown } }).body;
const createdMappingOf = (call: unknown) => (call as { body: { mappings: { properties: Record<string, unknown> } } }).body;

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
  fake.bulk = jest.fn(async ({ body }: { body: unknown[] }) => ok({ errors: false, took: 1, items: ackItems(body) }));
  fake.indices.refresh = jest.fn().mockResolvedValue(SHARDS_OK);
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

const rebuildWith = async (docs: PageStreamDoc[], log = makeLog(), options?: { legacyAcl?: boolean }, config?: OpenSearchDriverConfig) => {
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

  const createdFields = async (analyzer: OpenSearchDriverConfig['analyzer']) => {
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

describe('mappings shared with the Elasticsearch plugin', () => {
  // Read from disk: importing the sibling package's JSON would leave this package's `rootDir`.
  const readMapping = (path: string): unknown => JSON.parse(readFileSync(resolve(__dirname, path), 'utf8'));

  it.each(['default.json', 'kuromoji.json', 'sudachi.json'])('%s is identical in both plugins', (file) => {
    expect(readMapping(`../mappings/${file}`)).toEqual(readMapping(`../../../plugin-search-elasticsearch/src/mappings/${file}`));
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
  it('D-2の同じ射影matrixをOSでも検証', async () => {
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
  it('S-1 / S-2 の ES と同じ matrix を response.body 形式で検証', async () => {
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

  it('D-3のOS response.body、track_total_hitsと失敗matrix', async () => {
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
  it('N-1 / M-2 の ES と同じ未準備・確認失敗・mapping順序・再試行・接続snapshotを response.body 形式で検証', async () => {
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

  it('N-1 alias-name-conflict の同じmatrixを OS の response.body 形式で検証', async () => {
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

  it('N-1 の同じ初回rebuildと準備後の通常indexをOSでも検証', async () => {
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

describe('同一fixtureでESと同じrebuild metadata/ACK/hits/total、先頭/中間/末尾bulk例外・item error・応答欠落でrejectかつalias/cleanup未実行、refresh/alias ACK失敗、existsAlias例外・不正応答とexists=true後cat.aliases例外・空/不正応答はrejectしてupdateAliases/cleanupゼロ・旧alias保持、正常falseだけ初回alias作成可、再試行成功', () => {
  const OLD_INDEX = `${CONFIG.indexName}-20250101000000000-abcd`;
  const docsOf = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      streamDoc(i.toString(16).padStart(24, '0'), {
        effectiveAccessPolicyId: POLICY,
        accessGeneration: i,
        accessPolicyTransition: i === 0 ? { operationId: 'op' } : null,
      }),
    );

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
    client.cat.aliases.mockResolvedValue(ok([{ alias: CONFIG.indexName, index: OLD_INDEX }]));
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

  it('indexes the same policy id, generation and marker as the ES driver, switches the acknowledged alias and cleans the old index', async () => {
    const { client, outcome } = await rebuild(docsOf(3));
    expect(outcome).toBe('ok');
    const ops = client.bulk.mock.calls.flatMap((call) => bulkOpsOf(call[0]));
    expect(ops[1]).toMatchObject({ effective_policy_id: POLICY, access_generation: 0, access_claim_key: `${'0'.repeat(24)}:${POLICY}` });
    const actions = (client.indices.updateAliases.mock.calls[0][0] as { body: { actions: Record<string, { index: string }>[] } }).body.actions;
    expect(actions).toEqual(expect.arrayContaining([expect.objectContaining({ remove: expect.objectContaining({ index: OLD_INDEX }) })]));
    expect(client.indices.delete).toHaveBeenCalledWith({ index: [OLD_INDEX] });
  });

  it('answers the hits and exact total of the authority it is given, with no administrator bypass', async () => {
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
    for (const body of bodies) expect(body).not.toMatch(/admin/i);
  });

  it.each([
    ['the first', 0],
    ['a middle', 1],
    ['the last', 2],
  ])('rejects when %s bulk request throws, and never moves or cleans the alias', async (_label, failing) => {
    const { client, outcome } = await rebuild(docsOf(4001), (fake) => {
      let call = 0;
      fake.bulk.mockImplementation(async ({ body }: { body: unknown[] }) => {
        if (call++ === failing) throw new Error('connect ECONNRESET search.internal:9200');
        return ok({ errors: false, items: ackItems(body) });
      });
    });
    expect(outcome).toMatchObject({ reason: 'bulk-request-failed' });
    expect(String((outcome as Error).message)).not.toContain('ECONNRESET');
    untouchedAlias(client);
  });

  it('rejects an item error, an answer without items and an unreadable answer, and never moves the alias', async () => {
    const answers: Array<[unknown, string]> = [
      [ok({ errors: true, items: [{ index: { status: 400, error: { type: 'mapper_parsing_exception' } } }] }), 'bulk-item-failed'],
      [ok({ errors: false, items: [{ index: { status: 500 } }] }), 'bulk-item-failed'],
      [ok({ errors: false }), 'bulk-response-unreadable'],
      [ok({ errors: false, items: [] }), 'bulk-response-unreadable'],
      [{ statusCode: 200 }, 'bulk-response-unreadable'],
    ];
    for (const [answer, reason] of answers) {
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.bulk.mockResolvedValue(answer));
      expect({ reason: (outcome as { reason?: string }).reason }).toEqual({ reason });
      untouchedAlias(client);
    }
  });

  it('rejects a failed or partial refresh before the switch, and an unacknowledged switch before the cleanup', async () => {
    for (const refresh of [Promise.reject(new Error('refresh failed')), Promise.resolve(ok({ _shards: { total: 2, successful: 1, failed: 1 } }))]) {
      refresh.catch(() => undefined);
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.indices.refresh.mockReturnValue(refresh));
      expect(outcome).toMatchObject({ reason: 'refresh-failed' });
      untouchedAlias(client);
    }
    for (const answer of [ok({ acknowledged: false }), ok({}), { statusCode: 200 }]) {
      const { client, outcome } = await rebuild(docsOf(1), (fake) => fake.indices.updateAliases.mockResolvedValue(answer));
      expect(outcome).toMatchObject({ reason: 'alias-switch-failed' });
      expect(client.indices.delete).not.toHaveBeenCalled();
    }
  });

  it('switches the alias when every active shard refreshed and only unassigned replicas are missing (a single-node cluster)', async () => {
    const { client, outcome } = await rebuild(docsOf(1), (fake) =>
      fake.indices.refresh.mockResolvedValue(ok({ _shards: { total: 2, successful: 1, failed: 0 } })),
    );
    expect(outcome).toBe('ok');
    expect(client.indices.updateAliases).toHaveBeenCalledTimes(1);
  });

  it('refuses to read an alias it cannot read as absent, keeping the old alias, and creates the first alias only on a plain false body', async () => {
    const reads: Array<(fake: FakeClient) => void> = [
      (fake) => fake.indices.existsAlias.mockRejectedValue(new Error('timeout')),
      (fake) => fake.indices.existsAlias.mockResolvedValue({ statusCode: 200 }),
      (fake) => fake.indices.existsAlias.mockResolvedValue(ok('false')),
      (fake) => fake.cat.aliases.mockRejectedValue(new Error('cat failed')),
      (fake) => fake.cat.aliases.mockResolvedValue(ok([])),
      (fake) => fake.cat.aliases.mockResolvedValue(ok([{ alias: CONFIG.indexName }])),
      (fake) => fake.cat.aliases.mockResolvedValue(ok('not-a-list')),
    ];
    for (const arrange of reads) {
      const { client, outcome } = await rebuild(docsOf(1), arrange);
      expect(outcome).toMatchObject({ reason: 'alias-read-failed' });
      untouchedAlias(client);
    }
    const first = await rebuild(docsOf(1), (fake) => fake.indices.existsAlias.mockResolvedValue(ok(false)));
    expect(first.outcome).toBe('ok');
    expect((first.client.indices.updateAliases.mock.calls[0][0] as { body: { actions: unknown[] } }).body.actions).toHaveLength(1);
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
    const body = (call as unknown as { body: Record<string, unknown> }).body;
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
    expect((client.search.mock.calls[0][0] as unknown as { body: { size: number } }).body.size).toBe(1);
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
