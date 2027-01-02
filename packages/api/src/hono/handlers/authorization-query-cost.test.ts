import { Types } from 'mongoose';
import request from 'supertest';
import type { SearchDriver, SearchHits, SearchQuery } from '@crowi/plugin-api';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { binding, captureQueries, collectionOf, insertBulkPolicies, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { clearVerifiedBindingsForTests } from 'src/service/page-access/verified-bindings-cache';

/**
 * Under model authority, a list-style read must not cost one snapshot read per policy the viewer reaches: every
 * policy `everyone` can read is reached by every viewer, so a per-policy read multiplies with the size of the wiki.
 */
describe('model authority read cost does not grow with the number of reachable policies', () => {
  const SNAPSHOT_MODELS = new Set(['PageAccessSnapshotManifest', 'PageAccessGrant']);
  let token: string;
  let everyone: Types.ObjectId;

  beforeAll(async () => {
    token = (await createTestUser({ name: 'Query Cost', username: 'queryCostViewer', email: 'query-cost@example.com' })).accessToken;
    everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterAll(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetNonRootPolicies();
  });

  /** Snapshot reads (manifests + grant rows) one request issues. */
  const snapshotReads = async (send: () => Promise<request.Response>): Promise<number> => {
    const capture = captureQueries();
    try {
      const res = await send();
      expect(res.status).toBe(200);
      return capture.records.filter((r) => SNAPSHOT_MODELS.has(r.model)).length;
    } finally {
      capture.restore();
    }
  };

  const withSearchDriver = async <T>(fn: () => Promise<T>): Promise<T> => {
    const registries = crowi.pluginRegistries;
    if (!registries) throw new Error('pluginRegistries not initialized');
    // One hit, so the handler reaches its hydration re-check; the id needs no Page behind it.
    const result: SearchHits = { total: 1, hits: [{ id: new Types.ObjectId().toString(), path: '/query-cost/hit' }] };
    const driver: SearchDriver = {
      supportsAuthorizationFilter: true,
      async index() {},
      async remove() {},
      async query(_q: SearchQuery) {
        return result;
      },
    };
    const original = registries.active.search;
    registries.active.search = driver;
    try {
      return await fn();
    } finally {
      registries.active.search = original;
    }
  };

  const requests: [string, () => Promise<request.Response>][] = [
    ['children', () => request(app).get('/api/pages/children').set(authHeaders(token)).query({ path: '/query-cost' })],
    ['autocomplete', () => request(app).get('/api/pages/autocomplete').set(authHeaders(token)).query({ q: '/query-cost', anchor: 'prefix' })],
    ['list by path', () => request(app).get('/api/pages/list').set(authHeaders(token)).query({ path: '/query-cost/' })],
    ['search', () => withSearchDriver(() => request(app).get('/api/search').set(authHeaders(token)).query({ q: 'query-cost' }))],
  ];

  it('reads the snapshots of every reachable policy in a constant number of queries, and resolves the viewer once per request', async () => {
    const measure = async () => {
      const counts: Record<string, number> = {};
      for (const [label, send] of requests) {
        clearVerifiedBindingsForTests(crowi);
        counts[label] = await snapshotReads(send);
      }
      return counts;
    };
    await insertBulkPolicies(3, [binding('role', everyone, 'read')]);
    const few = await measure();
    await insertBulkPolicies(27, [binding('role', everyone, 'read')]);
    const many = await measure();

    expect(many).toEqual(few);
    // One resolution per request, each reading the manifests once and the grant rows once.
    expect(many).toEqual({ children: 2, autocomplete: 2, 'list by path': 2, search: 2 });
  });

  it('reads no snapshot again once the process has verified it', async () => {
    await insertBulkPolicies(3, [binding('role', everyone, 'read')]);
    const [, children] = requests[0];

    expect(await snapshotReads(children)).toBe(2);
    expect(await snapshotReads(children)).toBe(0);
  });
});
