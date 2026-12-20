import { binding, captureQueries, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { getPageWriteBoundaryMode, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { clearVerifiedBindingsForTests } from 'src/service/page-access/verified-bindings-cache';
import request from 'supertest';

/**
 * What opening a page costs the database, per authority mode: how many times the model snapshot is resolved and how
 * many authorization reads each resolution issues. Counts are logical reads (one Mongoose query each).
 */

const PATH = '/page-view-read-cost/doc';
const AUTHORIZATION_MODELS = ['User', 'Role', 'UserAuthorizationState', 'Page', 'PageAccessPolicy', 'PageAccessSnapshotManifest', 'PageAccessGrant'];

type Seeded = Awaited<ReturnType<typeof createTestUser>>;
type Query = { page_id?: string; path?: string; revision_id?: string };

describe('GET /api/pages: database reads per page view', () => {
  let creator: Seeded;
  let reader: Seeded;
  let pageId: string;
  let firstRevision: string;

  beforeAll(async () => {
    creator = await createTestUser({ name: 'RC Creator', username: 'readCostCreator', email: 'read-cost-creator@example.com' });
    reader = await createTestUser({ name: 'RC Reader', username: 'readCostReader', email: 'read-cost-reader@example.com' });
    // One active Role and one policy: the cost the model counts are stated for.
    const role = await makeRole(crowi);
    await joinRole(crowi, role, reader.user._id);
    const page = await hierarchy.readyPage(PATH, creator.user);
    const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
      kind: 'page',
      anchorPageId: page._id,
    });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
    pageId = String(page._id);
    firstRevision = String(page.revision);
    const update = await request(app).put('/api/pages').set(authHeaders(creator.accessToken)).send({ page_id: pageId, body: 'second' });
    expect(update.status).toBe(200);
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: '^/page-view-read-cost' } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
  });

  const queries = (): Query[] => [{ page_id: pageId }, { path: PATH }, { path: PATH, revision_id: firstRevision }];

  /** One real GET, with the logical authorization reads each model resolution issued and the total of every read. */
  async function measurePageRead(query: Query) {
    const capture = captureQueries();
    const resolutions: { reads: number }[] = [];
    const real = evaluator.resolveModelAccessContext;
    jest.spyOn(evaluator, 'resolveModelAccessContext').mockImplementation(async (...args) => {
      const from = capture.records.length;
      try {
        return await real(...args);
      } finally {
        resolutions.push({ reads: capture.records.slice(from).filter((r) => AUTHORIZATION_MODELS.includes(r.model)).length });
      }
    });
    try {
      const res = await request(app).get('/api/pages').query(query).set(authHeaders(reader.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.page.revision.body).toBe(query.revision_id ? 'body' : 'second');
      return { access: res.body.page.access, resolutions, total: capture.records.length };
    } finally {
      jest.restoreAllMocks();
      capture.restore();
    }
  }

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    return cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
  };

  // Total logical reads of one GET before the snapshot is reused: 36 cold, 34 warm (model); 8 (legacy, frozen); 23 (compare).
  it('model authority: the one resolution reads 15 rows cold and 13 once its bindings are verified', async () => {
    await asModel(async () => {
      for (const query of queries()) {
        clearVerifiedBindingsForTests(crowi);
        const cold = await measurePageRead(query);
        const warm = await measurePageRead(query);
        expect(cold.access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'read' });
        expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [15] });
        expect({ query, reads: warm.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [13] });
        expect(cold.total).toBeLessThanOrEqual(23);
        expect(warm.total).toBeLessThanOrEqual(21);
      }
    });
  });

  it('model authority with the Page model closed: an id, a path and an earlier version are still served, with the same reads', async () => {
    const before = getPageWriteBoundaryMode(crowi);
    try {
      await asModel(async () => {
        setPageWriteBoundaryMode(crowi, 'closed');
        for (const query of queries()) {
          clearVerifiedBindingsForTests(crowi);
          const cold = await measurePageRead(query);
          const warm = await measurePageRead(query);
          expect(cold.access).toMatchObject({ authorityMode: 'model', effectiveLevel: 'read' });
          expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [15] });
          expect({ query, reads: warm.resolutions.map((r) => r.reads) }).toEqual({ query, reads: [13] });
          expect(cold.total).toBeLessThanOrEqual(23);
          expect(warm.total).toBeLessThanOrEqual(21);
        }
      });
    } finally {
      setPageWriteBoundaryMode(crowi, before);
    }
  });

  it.each([
    ['legacy', 0, 8],
    ['frozen', 0, 8],
    ['compare', 1, 23],
  ] as const)('%s authority: %i model resolution(s), no caller access', async (mode, resolutions, total) => {
    await cutover.withCutoverSnapshot(crowi, { mode }, async () => {
      for (const query of queries()) {
        clearVerifiedBindingsForTests(crowi);
        const cold = await measurePageRead(query);
        expect(cold.access).toBeNull();
        expect({ query, reads: cold.resolutions.map((r) => r.reads) }).toEqual({ query, reads: resolutions ? [15] : [] });
        expect(cold.total).toBeLessThanOrEqual(total);
      }
    });
  });
});
