import fs from 'node:fs';
import path from 'node:path';
import { mongo, Types } from 'mongoose';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  claimPageFor,
  clearCollections,
  collectionOf,
  expectRedactedOperationalError,
  failQueriesOf,
  hexOf,
  insertBulkPolicies,
  insertRawPage,
  joinRole,
  makeRole,
  makeUser,
  newDriverFailure,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import * as listFilterModule from 'src/models/page-list-read-filter';
import { crowi } from 'src/test/setup';
import { loadLivePageEvidence } from './page-access/inherited-from';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { assessManagerLoss, compareAndSetRoleIds, readUserAuthorizationState } from 'src/models/user-authorization-state';
import { buildReadEvidenceClause } from 'src/models/page-read-evidence';
import { type Decision, AuthorizationUnstableError } from './page-authorization';
import * as evaluatorSpy from './page-authorization-evaluator';
import { describeModelPage, resolveModelAccessContext, setRequestAuthorityForTests } from './page-authorization-evaluator';
import {
  assertAuthorizationFragmentWithinBudget,
  authorizePageAccessView,
  authorizePageRead,
  authorizeCandidatePagesRead,
  authorizePagesRead,
  evaluatePageAccessLevel,
  AuthorizationQueryTooLargeError,
  MAX_AUTHORIZATION_QUERY_BSON_BYTES,
  projectViewerCallerAccess,
  readCallerAccessForPages,
  readPageListScope,
  readSearchViewer,
  readViewer,
} from './page-authorization-read';
import * as callerAccessModule from './page-caller-access';

// The suite runs with the logger floor at `error`, so warnings are captured at the logger factory instead. Boot has
// already loaded `src/util/logger` (and this adapter, through the request handlers) before this file runs, so a
// `jest.mock` of the module would come too late: the factory is replaced on the loaded module, per test.
const mockWarnings: { message: string; data?: Record<string, unknown> }[] = [];
const loadedLogger = jest.requireActual<typeof import('src/util/logger')>('src/util/logger');
const realCreateLogger = loadedLogger.createLogger;
const captureWarnings = () =>
  jest.spyOn(loadedLogger, 'createLogger').mockImplementation((namespace: string) => ({
    ...realCreateLogger(namespace),
    warn: (message: string, data?: Record<string, unknown>) => {
      mockWarnings.push({ message, data });
    },
  }));

const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
const rawRow = (id: Types.ObjectId) => collectionOf('pages').findOne({ _id: id }) as unknown as Promise<never>;
const idsOf = (rows: { _id: Types.ObjectId }[]): string[] => rows.map((r) => hexOf(r._id)).sort();

describe('page authorization read adapter', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
    captureWarnings();
    actor = await makeUser(crowi);
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships', 'pagelinkclaims');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  describe('legacy authority', () => {
    describe('R-4 のlegacy stub単独・query0、既存model pair・batch stub拒否', () => {
      describe('authorizePageRead preserves the locked signature and branches redirect handling between legacy stub-only and model paired decisions', () => {
        it('R-4 のlegacy stub単独・query0、既存model pair・batch stub拒否', async () => {
          // Signature: (crowi, page, actorId, level = 'read', opts?) — level and opts are optional.
          expect(authorizePageRead.length).toBeLessThanOrEqual(3);
          expect(authorizePagesRead.length).toBeLessThanOrEqual(3);
          expect(readViewer.length).toBeLessThanOrEqual(2);

          const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
          const stubOfHidden = await insertRawPage({ status: 'published', grant: 1, redirectTo: `/nowhere/${hexOf(newId())}` });
          const targetPath = `/paired/${hexOf(newId())}`;
          await pageUnder(head, { path: targetPath });
          const stub = await pageUnder(head, { redirectTo: targetPath });

          // Legacy: the stub decides for itself, and its (missing) target never enters into it.
          expect(await authorizePageRead(crowi, await rawRow(stubOfHidden), actor._id)).toBe('allow');
          // Model: the stub is revealed only through the pair; a stub with no target row is hidden.
          setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
          expect(await authorizePageRead(crowi, await rawRow(stubOfHidden), actor._id)).toBe('deny-hidden');
          expect(await authorizePageRead(crowi, await rawRow(stub), actor._id)).toBe('allow');
        });
      });

      describe('returns deny-hidden for authorizePagesRead of a redirect stub while point read keeps the authority-specific stub decision', () => {
        it('R-4 のlegacy stub単独・query0、既存model pair・batch stub拒否', async () => {
          const stub = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/somewhere' });
          const row = await rawRow(stub);
          expect((await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(stub))).toBe('deny-hidden');
          expect(await authorizePageRead(crowi, row, actor._id)).toBe('allow');
          setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
          expect((await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(stub))).toBe('deny-hidden');
          expect(await authorizePageRead(crowi, row, actor._id)).toBe('deny-hidden');
        });
      });

      describe('performs zero user Page role policy grant and authorization-state queries for legacy readViewer and stub-only point reads', () => {
        it('R-4 のlegacy stub単独・query0、既存model pair・batch stub拒否', async () => {
          const stub = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/stub-only' });
          const row = await rawRow(stub);
          const queries = captureQueries();
          const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments', 'updateOne']);
          await readViewer(crowi, actor._id);
          await readViewer(crowi, actor._id, 'edit', { lifecycle: 'any' });
          await authorizePageRead(crowi, row, actor._id);
          queries.restore();
          native.restore();
          expect(queries.records).toEqual([]);
          expect(native.calls).toEqual([]);
        });
      });

      describe('keeps legacy redirect reads target-free and zero-query while excluding stubs from every query surface in both authorities', () => {
        it('R-4 のlegacy stub単独・query0、既存model pair・batch stub拒否', async () => {
          const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
          const stub = await pageUnder(head, { redirectTo: '/somewhere' });
          const real = await pageUnder(head);

          const legacyQueries = captureQueries();
          const legacyPoint = await authorizePageRead(crowi, await rawRow(stub), actor._id);
          legacyQueries.restore();
          expect(legacyQueries.records).toEqual([]);
          expect(legacyPoint).toBe('allow');

          const Page = crowi.model('Page');
          const legacyViewer = await readViewer(crowi, actor._id);
          setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
          const modelViewer = await readViewer(crowi, actor._id);
          for (const viewer of [legacyViewer, modelViewer]) {
            const listed = idsOf(await Page.find(viewer.readFilter).select('_id').lean());
            expect(listed).not.toContain(hexOf(stub));
          }
          expect(idsOf(await Page.find(modelViewer.readFilter).select('_id').lean())).toContain(hexOf(real));
        });
      });
    });

    it('readViewer returns only id and one exact list-count filter', async () => {
      const viewer = await readViewer(crowi, actor._id);
      expect(Object.keys(viewer).sort()).toEqual(['authority', 'id', 'readFilter']);
      expect(viewer.authority).toBe('legacy');
      expect(viewer.id).toEqual(actor._id);
      const filter = viewer.readFilter as unknown as { $and: unknown[] };
      expect(Object.keys(filter)).toEqual(['$and']);
      // redirect, marker, grant, lifecycle, then the read-evidence clause a read-level viewer always ends with.
      expect(filter.$and).toHaveLength(5);
      expect(filter.$and[4]).toEqual(buildReadEvidenceClause());
      // Any other level keeps the four-clause filter it had.
      expect((await readViewer(crowi, actor._id, 'edit')).readFilter).toEqual({ $and: filter.$and.slice(0, 4) });
      const anyViewer = await readViewer(crowi, actor._id, 'read', { lifecycle: 'any' });
      expect(JSON.stringify((anyViewer.readFilter as unknown as { $and: unknown[] }).$and[3])).toContain('deleted');
      expect(JSON.stringify(filter.$and[3])).not.toContain('deleted');
      // `none` is not a level anyone can read at.
      expect((await readViewer(crowi, actor._id, 'none')).readFilter).toEqual({ _id: { $in: [] } });
    });

    it('composes real Page transition grant and lifecycle in one legacy readFilter across PUBLIC OWNER SPECIFIED RESTRICTED draft trash redirect and transition', async () => {
      const other = await makeUser(crowi);
      const marker = { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} };
      const fixtures: [string, Record<string, unknown>, boolean, boolean][] = [
        // label, fields, visible under live, visible under any
        ['PUBLIC', { grant: 1 }, true, true],
        ['OWNER own', { grant: 4, creator: actor._id, grantedUsers: [actor._id] }, true, true],
        ['OWNER foreign', { grant: 4, creator: other._id, grantedUsers: [other._id] }, false, false],
        ['SPECIFIED listed', { grant: 3, creator: other._id, grantedUsers: [actor._id] }, true, true],
        ['RESTRICTED creator not listed', { grant: 2, creator: actor._id, grantedUsers: [] }, true, true],
        ['RESTRICTED foreign', { grant: 2, creator: other._id, grantedUsers: [] }, false, false],
        ['own draft', { status: 'draft', creator: actor._id }, true, true],
        ['foreign draft', { status: 'draft', creator: other._id }, false, false],
        ['trash', { status: 'deleted' }, false, true],
        ['wip', { status: 'wip' }, false, true],
        ['deprecated', { status: 'deprecated' }, false, true],
        ['renaming', { status: 'renaming' }, false, false],
        ['unknown status', { status: 'archived' }, false, false],
        ['redirect stub', { redirectTo: '/elsewhere' }, false, false],
        ['transition marker', { accessPolicyTransition: marker }, false, false],
      ];
      const ids = new Map<string, string>();
      for (const [label, fields] of fixtures) ids.set(label, hexOf(await pageUnder(null, { creator: other._id, ...fields })));

      const Page = crowi.model('Page');
      for (const lifecycle of ['live', 'any'] as const) {
        const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle });
        const listed = new Set(idsOf(await Page.find(viewer.readFilter).select('_id').lean()));
        for (const [label, , live, any] of fixtures) {
          const expected = lifecycle === 'live' ? live : any;
          expect({ lifecycle, label, listed: listed.has(ids.get(label) as string) }).toEqual({ lifecycle, label, listed: expected });
        }
      }
    });

    it('keeps legacy real Page point list and count equal while testing redirect stubs only as stub decisions without a target fixture', async () => {
      const other = await makeUser(crowi);
      const rows: Record<string, unknown>[] = [
        { grant: 1 },
        { grant: 2, creator: other._id, grantedUsers: [] },
        { grant: 2, creator: actor._id, grantedUsers: [] },
        { grant: 3, creator: other._id, grantedUsers: [actor._id] },
        { grant: 4, creator: other._id, grantedUsers: [other._id] },
        { status: 'draft', creator: actor._id },
        { status: 'draft', creator: other._id },
        { status: 'deleted' },
        { status: 'wip' },
        { status: 'archived' },
        { status: 'renaming' },
        { redirectTo: '/only-a-stub' },
      ];
      const ids: Types.ObjectId[] = [];
      for (const fields of rows) ids.push(await pageUnder(null, { creator: other._id, ...fields }));

      const Page = crowi.model('Page');
      for (const lifecycle of ['live', 'any'] as const) {
        const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle });
        const listed = idsOf(await Page.find(viewer.readFilter).select('_id').lean());
        expect(await Page.countDocuments(viewer.readFilter)).toBe(listed.length);
        const allowed: string[] = [];
        for (const id of ids) {
          const row = (await rawRow(id)) as unknown as { redirectTo?: string };
          if (row.redirectTo) {
            // A stub is judged as itself by a point read and hidden from every list: no target fixture exists.
            expect(await authorizePageRead(crowi, row as never, actor._id, 'read', { lifecycle })).toBe('allow');
            expect(listed).not.toContain(hexOf(id));
            continue;
          }
          if ((await authorizePageRead(crowi, row as never, actor._id, 'read', { lifecycle })) === 'allow') allowed.push(hexOf(id));
        }
        expect({ lifecycle, allowed: allowed.sort() }).toEqual({ lifecycle, allowed: listed });
      }
    });
  });

  describe('search viewer', () => {
    it('readSearchViewer scans policy heads by actor principals to EOF and emits viewer and canonical complete policy and claim sets from one context', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const policies = [
        await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]),
        await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', manager._id, 'manage')]),
        await publishPolicy(crowi, [binding('user', actor._id, 'read'), binding('user', manager._id, 'manage')]),
        await publishPolicy(crowi, [binding('user', manager._id, 'manage')]),
      ];
      const claimPolicy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(claimPolicy);
      await claimPageFor(crowi, actor._id, claimed);

      const queries = captureQueries();
      const search = await readSearchViewer(crowi, actor._id);
      queries.restore();
      expect(search.authorization.modelState).toBe('ready');
      const root = hexOf((await readPolicyByScope(crowi, { kind: 'root' }))?._id as Types.ObjectId);
      const expected = [root, hexOf(policies[0]._id), hexOf(policies[1]._id), hexOf(policies[2]._id)].sort();
      expect(search.authorization.allowedPolicyIds).toEqual(expected);
      expect(search.authorization.allowedClaims).toEqual([{ pageId: hexOf(claimed), policyId: hexOf(claimPolicy._id) }]);
      // Every id is lowercase hex and both arrays are sorted and duplicate-free.
      for (const id of search.authorization.allowedPolicyIds) expect(id).toMatch(/^[0-9a-f]{24}$/);
      // One principal-cursor scan of the policy collection, pinned to the primary and ended at the last page.
      const scans = queries.records.filter((r) => r.model === 'PageAccessPolicy' && JSON.stringify(r.filter).includes('headPrincipals'));
      expect(scans.length).toBeGreaterThanOrEqual(1);
      // The viewer is the exact legacy one under legacy authority.
      expect(Object.keys(search.viewer).sort()).toEqual(['authority', 'id', 'readFilter']);
      expect(search.authority).toBe('legacy');
      expect((search.viewer.readFilter as unknown as { $and: unknown[] }).$and).toHaveLength(4);
    });

    it('keeps claim-only policies out of allowedPolicyIds and emits only exact allowedClaims', async () => {
      const claimOnly = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(claimOnly);
      const sibling = await pageUnder(claimOnly);
      await claimPageFor(crowi, actor._id, claimed);
      const search = await readSearchViewer(crowi, actor._id);
      expect(search.authorization.allowedPolicyIds).not.toContain(hexOf(claimOnly._id));
      expect(search.authorization.allowedClaims).toEqual([{ pageId: hexOf(claimed), policyId: hexOf(claimOnly._id) }]);
      expect(JSON.stringify(search.authorization)).not.toContain(hexOf(sibling));

      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const modelSearch = await readSearchViewer(crowi, actor._id);
      expect(modelSearch.authorization).toEqual(search.authorization);
      const ids = idsOf(await crowi.model('Page').find(modelSearch.viewer.readFilter).select('_id').lean());
      expect(ids).toContain(hexOf(claimed));
      expect(ids).not.toContain(hexOf(sibling));
    });

    it('search materialization includes every in-budget policy and claim chunk without a blanking sentinel', async () => {
      const claimPolicy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const claimedPages: string[] = [];
      for (let i = 0; i < 30; i++) {
        const id = await pageUnder(claimPolicy);
        await claimPageFor(crowi, actor._id, id);
        claimedPages.push(hexOf(id));
      }
      const search = await readSearchViewer(crowi, actor._id);
      expect(search.authorization.allowedClaims.map((c) => c.pageId)).toEqual([...claimedPages].sort());
      expect(search.authorization.allowedClaims.map((c) => c.pageId)).toEqual([...search.authorization.allowedClaims.map((c) => c.pageId)].sort());
      // Nothing was replaced by a match-all / match-none sentinel: the viewer filter is the real legacy one.
      expect(JSON.stringify(search.viewer.readFilter)).not.toContain('$in":[]');
      expect(search.authorization.modelState).toBe('ready');
    });

    it('returns a legacy viewer with unavailable empty model authorization and a redacted warning for a corrupt root', async () => {
      // A head whose snapshot rows are gone, while its principal summary still names `everyone`.
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      await collectionOf('pageaccessgrants').deleteMany({ policyId: root?._id });
      mockWarnings.length = 0;
      const search = await readSearchViewer(crowi, actor._id);
      // The exact legacy viewer, unchanged, and an empty model side that says why it is empty.
      expect(search.authorization).toEqual({ allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' });
      expect((search.viewer.readFilter as unknown as { $and: unknown[] }).$and).toHaveLength(4);
      const record = mockWarnings.find((w) => w.message.includes('model authorization unavailable'));
      expect(record).toBeDefined();
      // Only opaque ids and a health code: no Role name, path, principal or driver text.
      expect(JSON.stringify(record)).not.toMatch(/everyone|E11000|path/i);
      expect(record?.data).toMatchObject({ codes: ['count-mismatch'], policyIds: [hexOf(root?._id as Types.ObjectId)] });
    });

    it('returns a legacy viewer with unavailable model authorization when a User or Page read fails at the driver and a controlled error under model authority', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await claimPageFor(crowi, actor._id, await pageUnder(head));
      // The search viewer never carries the read-evidence clause of a read-level entry point.
      const readLevel = (await readViewer(crowi, actor._id)).readFilter as unknown as { $and: unknown[] };
      const expectedFilter = { $and: readLevel.$and.slice(0, 4) };
      const readsThatFail: [string, (error: Error) => { restore: () => void }][] = [
        ['User', (error) => failQueriesOf('User', error)],
        ['Page', (error) => failQueriesOf('Page', error)],
      ];

      for (const [label, inject] of readsThatFail) {
        // Legacy authority: the exact legacy viewer survives, and the model side says it is unavailable.
        mockWarnings.length = 0;
        const injected = newDriverFailure();
        const failure = inject(injected);
        const search = await readSearchViewer(crowi, actor._id);
        failure.restore();
        expect({ label, authorization: search.authorization }).toEqual({
          label,
          authorization: { allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' },
        });
        expect(search.viewer.readFilter).toEqual(expectedFilter);
        const warning = mockWarnings.find((w) => w.message.includes('model authorization unavailable'));
        expect({ label, code: warning?.data?.code }).toEqual({ label, code: 'operation-failed' });
        expect(JSON.stringify(warning)).not.toMatch(/not authorized|crowi_test|0123456789abcdef|MongoServerError/);

        // Model authority: the same failure is a controlled error, never a viewer.
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const modelInjected = newDriverFailure();
        const modelFailure = inject(modelInjected);
        const thrown = await readSearchViewer(crowi, actor._id).catch((e: unknown) => e);
        modelFailure.restore();
        setRequestAuthorityForTests(crowi, null);
        expectRedactedOperationalError(thrown, modelInjected);
      }
    });

    it('returns a controlled prequery error for the same corrupt root under model authority', async () => {
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { headRevision: null, headPrincipals: [] } });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      // The root's principals are `everyone`, so a null head still shows up under the query's principal keys only
      // when they match; corrupt it while keeping the principal summary so discovery finds it.
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { headPrincipals: [`role:${hexOf(await everyoneId())}`] } });
      const queries = captureQueries();
      const error = await readSearchViewer(crowi, actor._id).catch((e: unknown) => e);
      const viewerError = await readViewer(crowi, actor._id).catch((e: unknown) => e);
      queries.restore();
      for (const outcome of [error, viewerError]) {
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as { code?: string }).code).toBe('authority-unavailable');
        expect((outcome as Error).message).not.toMatch(/[0-9a-f]{24}/);
      }
      // No Page query was ever issued with a partial or blank authorization clause.
      expect(queries.records.filter((r) => r.model === 'Page' && r.op !== 'find')).toEqual([]);
    });
  });

  describe('chunks and budgets', () => {
    it('authorizePagesRead evaluates more than one policy chunk and merges in first-page order', async () => {
      const everyone = await everyoneId();
      const policyIds = await insertBulkPolicies(2100, [binding('role', everyone, 'read')]);
      const pageIds: Types.ObjectId[] = [];
      for (let start = 0; start < policyIds.length; start += 500) {
        const docs = policyIds.slice(start, start + 500).map((policyId) => ({
          _id: newId(),
          path: `/chunk/${hexOf(policyId)}`,
          status: 'published',
          grant: 1,
          redirectTo: null,
          effectiveAccessPolicyId: policyId,
          accessGeneration: 1,
        }));
        await collectionOf('pages').insertMany(docs);
        pageIds.push(...docs.map((d) => d._id));
      }
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      // Ask in a scrambled order with a duplicate: the Map follows the first appearance of each Page.
      const ordered = [pageIds[2099], pageIds[0], pageIds[1500], pageIds[0], ...pageIds.slice(1, 2099)];
      const rows = (await collectionOf('pages')
        .find({ _id: { $in: ordered } })
        .toArray()) as unknown as { _id: Types.ObjectId }[];
      const byId = new Map(rows.map((r) => [hexOf(r._id), r]));
      const decisions = await authorizePagesRead(
        crowi,
        ordered.map((id) => byId.get(hexOf(id)) as never),
        actor._id,
      );
      expect(decisions.size).toBe(2100);
      expect([...decisions.keys()].slice(0, 3)).toEqual([hexOf(pageIds[2099]), hexOf(pageIds[0]), hexOf(pageIds[1500])]);
      expect([...decisions.values()].every((d: Decision) => d === 'allow')).toBe(true);
    }, 180000);

    it('scans the sanctioned principal head cursor to EOF and materializes 2049 policies just below the fragment budget', async () => {
      const everyone = await everyoneId();
      await collectionOf('pageaccesspolicies').deleteMany({ scopeKey: 'root' });
      const ids = await insertBulkPolicies(2049, [binding('role', everyone, 'read')]);
      const queries = captureQueries();
      const search = await readSearchViewer(crowi, actor._id);
      queries.restore();
      expect(search.authorization.modelState).toBe('ready');
      expect(search.authorization.allowedPolicyIds).toEqual(ids.map(hexOf).sort());
      // The head cursor ran twice — a 2048 page and the remainder — in `_id` order on the primary.
      const scans = queries.records.filter((r) => r.model === 'PageAccessPolicy' && JSON.stringify(r.filter).includes('headPrincipals') && r.op === 'find');
      expect(scans.length).toBeGreaterThanOrEqual(2);
      expect(scans[0].options).toMatchObject({ limit: 2049, sort: { _id: 1 } });

      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const viewer = await readViewer(crowi, actor._id);
      const fragment = JSON.stringify(viewer.readFilter);
      expect(fragment.length).toBeLessThan(MAX_AUTHORIZATION_QUERY_BSON_BYTES);
      expect(() => assertAuthorizationFragmentWithinBudget(viewer.readFilter)).not.toThrow();
    }, 180000);

    it('returns a typed fragment overflow without truncation or blank fallback', async () => {
      const oversized = { $and: [{ $or: [{ effectiveAccessPolicyId: { $in: [] }, note: 'x'.repeat(MAX_AUTHORIZATION_QUERY_BSON_BYTES + 1) }] }] };
      let thrown: unknown;
      try {
        assertAuthorizationFragmentWithinBudget(oversized);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AuthorizationQueryTooLargeError);
      expect((thrown as Error).message).not.toMatch(/[0-9a-f]{24}/);
      // The fragment itself is untouched: nothing was cut off or replaced.
      expect(JSON.stringify(oversized)).toContain('x'.repeat(1000));
    });
  });

  describe('the search adapter input the search handler forwards', () => {
    it('D-1の既存legacy fallback・model例外・sanitized driver error・2049 policy回帰をそのまま実行', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await claimPageFor(crowi, actor._id, await pageUnder(head));

      // legacy fallback: a model read that fails at the driver degrades to the legacy viewer and empty unavailable sets.
      const legacyFailure = failQueriesOf('User', newDriverFailure());
      const legacy = await readSearchViewer(crowi, actor._id, 'read', { lifecycle: 'any' });
      legacyFailure.restore();
      expect(legacy.authorization).toEqual({ allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' });
      expect((legacy.viewer.readFilter as unknown as { $and: unknown[] }).$and).toHaveLength(4);

      // model exception with a sanitized driver error: the same failure under model authority is a redacted error.
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const injected = newDriverFailure();
      const modelFailure = failQueriesOf('User', injected);
      const thrown = await readSearchViewer(crowi, actor._id, 'read', { lifecycle: 'any' }).catch((e: unknown) => e);
      modelFailure.restore();
      expectRedactedOperationalError(thrown, injected);
      setRequestAuthorityForTests(crowi, null);

      // 2049 policies, just below the fragment budget, are materialized in full (the only policies left).
      await resetNonRootPolicies();
      await collectionOf('pageaccesspolicies').deleteMany({ scopeKey: 'root' });
      const ids = await insertBulkPolicies(2049, [binding('role', await everyoneId(), 'read')]);
      const many = await readSearchViewer(crowi, actor._id, 'read', { lifecycle: 'any' });
      expect(many.authorization.modelState).toBe('ready');
      expect(many.authorization.allowedPolicyIds).toEqual(ids.map(hexOf).sort());
    }, 180000);
  });

  describe('read-level entry and options (R-7 / R-8)', () => {
    // A private Page naming no creator while listing the actor: the read-level entry hides it, every other level
    // keeps the legacy grant rule that the listing satisfies.
    const creatorless = () => insertRawPage({ status: 'published', grant: 2, grantedUsers: [actor._id] });

    describe('R-7の3/4引数live・第5引数any、R-8の既定/明示readだけflagあり・comment/edit/manage/noneはflagなし、readSearchViewer非適用、Mapとbudget/error/fallback', () => {
      describe('keeps the 3/4-argument batch at live and lets the trailing options widen it to any', () => {
        it('R-7の3/4引数live・第5引数any、R-8の既定/明示readだけflagあり・comment/edit/manage/noneはflagなし、readSearchViewer非適用、Mapとbudget/error/fallback', async () => {
          const trash = await rawRow(await insertRawPage({ status: 'deleted', grant: 1 }));
          const live = await rawRow(await insertRawPage({ status: 'published', grant: 1 }));
          const three = await authorizePagesRead(crowi, [trash, live], actor._id);
          const four = await authorizePagesRead(crowi, [trash, live], actor._id, 'read');
          const five = await authorizePagesRead(crowi, [trash, live], actor._id, 'read', { lifecycle: 'any' });
          for (const decisions of [three, four]) {
            expect([...decisions.values()]).toEqual(['deny-hidden', 'allow']);
          }
          expect([...five.values()]).toEqual(['allow', 'allow']);
          // The Map is keyed by lowercase hex in first-occurrence order, duplicates collapsed.
          const again = await authorizePagesRead(crowi, [live, trash, live], actor._id, 'read', { lifecycle: 'any' });
          expect([...again.keys()]).toEqual([hexOf((live as { _id: Types.ObjectId })._id), hexOf((trash as { _id: Types.ObjectId })._id)]);
        });
      });

      describe('applies the read-evidence conditions to the read level only, by default or explicitly, at point batch and query', () => {
        it('R-7の3/4引数live・第5引数any、R-8の既定/明示readだけflagあり・comment/edit/manage/noneはflagなし、readSearchViewer非適用、Mapとbudget/error/fallback', async () => {
          const id = await creatorless();
          const row = await rawRow(id);
          const Page = crowi.model('Page');
          const listedUnder = async (level: 'read' | 'comment' | 'edit' | 'manage' | 'none') =>
            idsOf(
              await Page.find((await readViewer(crowi, actor._id, level)).readFilter)
                .select('_id')
                .lean(),
            ).includes(hexOf(id));

          expect(await authorizePageRead(crowi, row, actor._id)).toBe('deny-hidden');
          expect(await authorizePageRead(crowi, row, actor._id, 'read')).toBe('deny-hidden');
          expect((await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(id))).toBe('deny-hidden');
          expect(await listedUnder('read')).toBe(false);

          for (const level of ['comment', 'edit', 'manage'] as const) {
            expect({ level, point: await authorizePageRead(crowi, row, actor._id, level) }).toEqual({ level, point: 'allow' });
            expect({ level, batch: (await authorizePagesRead(crowi, [row], actor._id, level)).get(hexOf(id)) }).toEqual({ level, batch: 'allow' });
            expect({ level, listed: await listedUnder(level) }).toEqual({ level, listed: true });
          }
          expect(await authorizePageRead(crowi, row, actor._id, 'none')).toBe('deny-forbidden');
          expect(await listedUnder('none')).toBe(false);

          // The search viewer keeps its own contract: no read-evidence clause, so the row is still a search candidate.
          const search = await readSearchViewer(crowi, actor._id);
          expect(idsOf(await Page.find(search.viewer.readFilter).select('_id').lean())).toContain(hexOf(id));
        });
      });
    });

    describe('shows a Role usage anchored on a private creator-less Page without its path, keeping the policy and anchor', () => {
      it('D-4(5)のleaf 2 Role usageの4引数read batchで非公開creator欠損・admin granted→deny、consumer契約どおりpolicy/anchorPageIdを保持しpath:null、正常Pageはpath保持', async () => {
        const { readAdminRoleUsage } = await import('src/service/page-access/admin-role-reads');
        const role = await makeRole(crowi);
        const hidden = await insertRawPage({ status: 'published', grant: 2, grantedUsers: [manager._id], path: '/usage/hidden' });
        const shown = await insertRawPage({ status: 'published', grant: 1, path: '/usage/shown' });
        const hiddenHead = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', manager._id, 'manage')], {
          kind: 'page',
          anchorPageId: hidden,
        });
        const shownHead = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', manager._id, 'manage')], {
          kind: 'page',
          anchorPageId: shown,
        });

        const usage = await readAdminRoleUsage(crowi, { roleId: role, actorId: manager._id });
        if (usage.kind !== 'ok') throw new Error(`unexpected usage ${usage.kind}`);
        const scopeOf = (policyId: Types.ObjectId) => usage.items.find((item) => item.policyId.equals(policyId))?.scope;
        expect(scopeOf(hiddenHead._id)).toEqual({ anchorPageId: hidden, path: null });
        expect(scopeOf(shownHead._id)).toEqual({ anchorPageId: shown, path: '/usage/shown' });
      });
    });
  });

  describe('authorizeCandidatePagesRead', () => {
    it('judges at read level and lifecycle any: a trashed Page stays readable where the live batch hides it, and a stub never is', async () => {
      const trash = await rawRow(await insertRawPage({ status: 'deleted', grant: 1 }));
      const live = await rawRow(await insertRawPage({ status: 'published', grant: 1 }));
      const decisions = await authorizeCandidatePagesRead(crowi, [trash, live], actor._id);
      expect([...decisions.values()]).toEqual(['allow', 'allow']);
      expect([...(await authorizePagesRead(crowi, [trash, live], actor._id)).values()]).toEqual(['deny-hidden', 'allow']);
      // The read-evidence conditions of the read level apply: a private Page naming no creator is hidden.
      const creatorless = await rawRow(await insertRawPage({ status: 'published', grant: 2, grantedUsers: [actor._id] }));
      expect((await authorizeCandidatePagesRead(crowi, [creatorless], actor._id)).get(hexOf((creatorless as { _id: Types.ObjectId })._id))).toBe('deny-hidden');
    });

    it('resolves nothing for no Pages', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const resolve = jest.spyOn(evaluatorSpy, 'resolveModelAccessContext');
      expect((await authorizeCandidatePagesRead(crowi, [], actor._id)).size).toBe(0);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('hides every Page for an explicit denial, where an unstable resolution throws and the older batch still hides them', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const live = await rawRow(await insertRawPage({ status: 'published', grant: 1 }));
      const id = hexOf((live as { _id: Types.ObjectId })._id);
      const resolve = jest.spyOn(evaluatorSpy, 'resolveModelAccessContext');

      resolve.mockResolvedValue({ kind: 'denied' } as never);
      expect((await authorizeCandidatePagesRead(crowi, [live], actor._id)).get(id)).toBe('deny-hidden');

      resolve.mockResolvedValue({ kind: 'unstable' } as never);
      await expect(authorizeCandidatePagesRead(crowi, [live], actor._id)).rejects.toBeInstanceOf(AuthorizationUnstableError);
      expect((await authorizePagesRead(crowi, [live], actor._id)).get(id)).toBe('deny-hidden');
      expect((await authorizePagesRead(crowi, [live], actor._id, 'read', { lifecycle: 'any' })).get(id)).toBe('deny-hidden');
    });
  });

  describe('read evidence normalization (N-1 .. N-6)', () => {
    const { Int32, Double, Long, Decimal128 } = mongo;
    const UNSET = Symbol('unset');
    type Fixture = [label: string, fields: Record<string, unknown>, visible: boolean];

    /** Insert each fixture as a raw row under a policy everyone may read, so the same rows serve both authorities. */
    async function insertFixtures(fixtures: Fixture[]): Promise<Map<string, Types.ObjectId>> {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const ids = new Map<string, Types.ObjectId>();
      for (const [label, fields] of fixtures) {
        const doc: Record<string, unknown> = {
          status: 'published',
          grant: 1,
          creator: actor._id,
          redirectTo: null,
          effectiveAccessPolicyId: head._id,
          accessGeneration: 1,
          ...fields,
        };
        for (const key of Object.keys(doc)) if (doc[key] === UNSET) delete doc[key];
        ids.set(label, await insertRawPage(doc));
      }
      return ids;
    }

    /** Every read-level surface of one authority for every fixture: raw and hydrated point, batch, find, count. */
    async function expectEverySurface(fixtures: Fixture[], ids: Map<string, Types.ObjectId>, lifecycle: 'live' | 'any'): Promise<void> {
      const Page = crowi.model('Page');
      for (const authority of ['legacy', 'model'] as const) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle });
        const listed = new Set(idsOf(await Page.find(viewer.readFilter).select('_id').lean()));
        expect({ authority, count: await Page.countDocuments(viewer.readFilter) }).toEqual({ authority, count: listed.size });
        const raws = await Promise.all([...ids.values()].map((id) => rawRow(id)));
        const batch = await authorizePagesRead(crowi, raws, actor._id, 'read', { lifecycle });
        for (const [label, , visible] of fixtures) {
          const id = ids.get(label) as Types.ObjectId;
          const raw = await rawRow(id);
          const hydrated = await Page.findById(id).exec();
          const answers = {
            rawPoint: (await authorizePageRead(crowi, raw, actor._id, 'read', { lifecycle })) === 'allow',
            hydratedPoint: hydrated !== null && (await authorizePageRead(crowi, hydrated, actor._id, 'read', { lifecycle })) === 'allow',
            batch: batch.get(hexOf(id)) === 'allow',
            listed: listed.has(hexOf(id)),
          };
          expect({ authority, lifecycle, label, ...answers }).toEqual({
            authority,
            lifecycle,
            label,
            rawPoint: visible,
            hydratedPoint: visible,
            batch: visible,
            listed: visible,
          });
        }
      }
      setRequestAuthorityForTests(crowi, null);
    }

    const run = async (fixtures: Fixture[], lifecycle: 'live' | 'any' = 'live') => expectEverySurface(fixtures, await insertFixtures(fixtures), lifecycle);

    describe('N-1: hides a private Page with no creator even when the actor is listed on it, and keeps a public one', () => {
      it('N-1 のgrant=2/3/4×creator未設定/null/不正×actor登録有無、両authorityのpoint/batch/query拒否・非throw、public nullish creator対照', async () => {
        const fixtures: Fixture[] = [];
        for (const grant of [2, 3, 4]) {
          for (const [creatorLabel, creator] of [
            ['unset', UNSET],
            ['null', null],
            ['malformed', 'not-an-object-id'],
          ] as const) {
            fixtures.push([`grant ${grant} creator ${creatorLabel} listed`, { grant, creator, grantedUsers: [actor._id] }, false]);
            fixtures.push([`grant ${grant} creator ${creatorLabel} not listed`, { grant, creator, grantedUsers: [] }, false]);
          }
        }
        fixtures.push(['public creator unset', { grant: 1, creator: UNSET }, true]);
        fixtures.push(['public creator null', { grant: 1, creator: null }, true]);
        fixtures.push(['unset grant creator unset', { grant: UNSET, creator: UNSET }, true]);
        fixtures.push(['private own', { grant: 2, creator: actor._id, grantedUsers: [] }, true]);
        await run(fixtures);
      });
    });

    describe('N-2: hides an unknown or malformed status in both lifecycles and keeps the known ones', () => {
      it('N-2 の未知文字列/数値/配列/object、live/any、point/batch/find/count一致、nullishと既知status対照', async () => {
        const malformed: Fixture[] = [
          ['unknown string', { status: 'archived' }, false],
          ['number', { status: 7 }, false],
          ['array holding published', { status: ['published'] }, false],
          ['object', { status: { s: 'published' } }, false],
        ];
        await run(
          [
            ...malformed,
            ['published', { status: 'published' }, true],
            ['null', { status: null }, true],
            ['unset', { status: UNSET }, true],
            ['deleted', { status: 'deleted' }, false],
          ],
          'live',
        );
        await clearCollections('pages');
        await run(
          [...malformed, ['deleted', { status: 'deleted' }, true], ['wip', { status: 'wip' }, true], ['deprecated', { status: 'deprecated' }, true]],
          'any',
        );
      });
    });

    describe('N-3: refuses a grant of 0, out of range or of a non-numeric type, even for the creator', () => {
      it('N-3 の0/範囲外/文字列/boolean/配列/object、creator一致のOR迂回不可、両authorityのpoint/batch/find/count一致', async () => {
        const fixtures: Fixture[] = [];
        for (const [label, grant] of [
          ['zero', 0],
          ['out of range', 5],
          ['fraction', new Double(2.5)],
          ['string', '2'],
          ['boolean', true],
          ['array', [2]],
          ['object', { g: 2 }],
        ] as const) {
          fixtures.push([label, { grant }, false]);
        }
        await run([...fixtures, ['number 1', { grant: 1 }, true]]);
      });
    });

    describe('N-3: accepts a grant of 1-4 stored as Int32, Double or Int64 and refuses the same values stored as Decimal128', () => {
      it('N-3/N-6のnative BSON fixture: Int32/Double/Int64でgrant=1/2/3/4を各格納、同値のDecimal128も各格納し拒否、他fieldとactor条件を揃えて両authorityのraw/hydrated point・batch・実DB find/countを比較し有効値を失わない', async () => {
        const fixtures: Fixture[] = [];
        for (const value of [1, 2, 3, 4]) {
          fixtures.push([`Int32 ${value}`, { grant: new Int32(value) }, true]);
          fixtures.push([`Double ${value}`, { grant: new Double(value) }, true]);
          fixtures.push([`Int64 ${value}`, { grant: Long.fromNumber(value) }, true]);
          fixtures.push([`Decimal128 ${value}`, { grant: Decimal128.fromString(String(value)) }, false]);
        }
        await run(fixtures);
      });
    });

    describe('N-4 のnative不正reference、public creator不正、grantedUsers混合配列と非配列、redirect不正、正常populate対照、非throw', () => {
      describe('N-4: refuses a malformed creator, a mixed or non-array grantedUsers and a non-string redirect, without throwing', () => {
        it('N-4 のnative不正reference、public creator不正、grantedUsers混合配列と非配列、redirect不正、正常populate対照、非throw', async () => {
          await run([
            ['public malformed creator', { grant: 1, creator: 'not-an-object-id' }, false],
            ['public numeric creator', { grant: 1, creator: 42 }, false],
            ['grantedUsers mixed', { grant: 2, creator: actor._id, grantedUsers: [actor._id, 'x'] }, false],
            ['grantedUsers single id', { grant: 1, grantedUsers: actor._id }, false],
            ['grantedUsers string', { grant: 1, grantedUsers: 'x' }, false],
            ['redirect number', { redirectTo: 5 }, false],
            ['grantedUsers null', { grant: 1, grantedUsers: null }, true],
            ['grantedUsers ids', { grant: 2, creator: actor._id, grantedUsers: [actor._id, manager._id] }, true],
          ]);

          // A populated creator is the same reference, not a malformed one.
          const id = await insertRawPage({ status: 'published', grant: 2, creator: actor._id, grantedUsers: [] });
          const populated = { ...(await rawRow(id)), creator: { _id: actor._id, username: 'x' } } as never;
          expect(await authorizePageRead(crowi, populated, actor._id)).toBe('allow');

          // A row whose own id is not an ObjectId never enters a read query.
          await collectionOf('pages').insertOne({ _id: 'not-an-object-id' as never, path: '/n4/bad-id', status: 'published', grant: 1 });
          const Page = crowi.model('Page');
          const rows = await Page.find((await readViewer(crowi, actor._id)).readFilter)
            .select('_id path')
            .lean();
          expect(rows.map((r) => r.path)).not.toContain('/n4/bad-id');
        });
      });

      describe('N-4: refuses a stored reference shaped like a populated one at every read-level surface, and only there', () => {
        it('N-4 のnative不正reference、public creator不正、grantedUsers混合配列と非配列、redirect不正、正常populate対照、非throw', async () => {
          const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
          const base = {
            status: 'published',
            grant: 1,
            creator: actor._id,
            grantedUsers: [],
            redirectTo: null,
            effectiveAccessPolicyId: head._id,
            accessGeneration: 1,
          };
          const wrapped = new Map<string, Types.ObjectId>([
            ['creator', await insertRawPage({ ...base, creator: { _id: actor._id } })],
            ['grantedUsers', await insertRawPage({ ...base, grant: 2, creator: manager._id, grantedUsers: [{ _id: actor._id }] })],
            ['effectiveAccessPolicyId', await insertRawPage({ ...base, effectiveAccessPolicyId: { _id: head._id } })],
          ]);
          const bare = await insertRawPage({ ...base, grant: 2, grantedUsers: [actor._id] });
          const Page = crowi.model('Page');

          for (const authority of ['legacy', 'model'] as const) {
            setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
            const viewer = await readViewer(crowi, actor._id);
            const listed = new Set(idsOf(await Page.find(viewer.readFilter).select('_id').lean()));
            const hydrated = await Promise.all([...wrapped.values(), bare].map((id) => Page.findById(id).exec()));
            const batch = await authorizePagesRead(crowi, hydrated as never, actor._id);
            for (const [label, id] of wrapped) {
              const doc = hydrated.find((d) => d?._id.equals(id)) as never;
              expect({
                authority,
                label,
                point: await authorizePageRead(crowi, doc, actor._id),
                batch: batch.get(hexOf(id)),
                listed: listed.has(hexOf(id)),
                count: await Page.countDocuments({ $and: [{ _id: id }, viewer.readFilter] }),
              }).toEqual({ authority, label, point: 'deny-hidden', batch: 'deny-hidden', listed: false, count: 0 });
            }
            expect({ authority, bare: batch.get(hexOf(bare)), listed: listed.has(hexOf(bare)) }).toEqual({ authority, bare: 'allow', listed: true });

            // Below the read level the stored shape is not examined: the decision is the one it always was.
            const creatorDoc = hydrated.find((d) => d?._id.equals(wrapped.get('creator') as Types.ObjectId)) as never;
            expect({ authority, edit: await authorizePageRead(crowi, creatorDoc, actor._id, 'edit') }).toEqual({
              authority,
              edit: authority === 'legacy' ? 'allow' : 'deny-forbidden',
            });
          }
          setRequestAuthorityForTests(crowi, null);

          // A fetched snapshot whose creator was populated afterwards is still the same reference.
          const populated = await Page.findById(bare).populate('creator').exec();
          expect(await authorizePageRead(crowi, populated as never, actor._id)).toBe('allow');
        });
      });
    });

    describe('N-5: refuses a malformed generation, policy reference or marker, and keeps an unset or null generation', () => {
      it('N-5/N-6 のpolicy reference不正・generation各不正型/負/小数/NaN/Infinity・marker各不正型、両authorityのpoint/batch/find/count一致、型不正query非throw', async () => {
        const fixtures: Fixture[] = [];
        fixtures.push(['unset generation', { accessGeneration: UNSET }, true]);
        fixtures.push(['null generation', { accessGeneration: null }, true]);
        for (const [label, accessGeneration] of [
          ['negative', -1],
          ['fraction', 1.5],
          ['string', '1'],
          ['NaN', Number.NaN],
          ['Infinity', Number.POSITIVE_INFINITY],
          ['boolean', true],
        ] as const) {
          fixtures.push([`generation ${label}`, { accessGeneration }, false]);
        }
        fixtures.push(['policy reference string', { effectiveAccessPolicyId: 'not-an-object-id' }, false]);
        fixtures.push(['marker string', { accessPolicyTransition: 'x' }, false]);
        fixtures.push(['marker array', { accessPolicyTransition: [] }, false]);
        await run(fixtures);
      });
    });

    describe('N-5: accepts a generation of 0 or 2 stored as Int32, Double or Int64 and refuses the same values stored as Decimal128', () => {
      it('N-5/N-6のnative BSON fixture: Int32/Double/Int64でaccessGeneration=0/2を各格納、同値のDecimal128も各格納し拒否、modelの正常policy bindingも世代を揃えて両authorityのraw/hydrated point・batch・実DB find/count一致とquery非throwを検証', async () => {
        const fixtures: Fixture[] = [];
        for (const value of [0, 2]) {
          fixtures.push([`Int32 ${value}`, { accessGeneration: new Int32(value) }, true]);
          fixtures.push([`Double ${value}`, { accessGeneration: new Double(value) }, true]);
          fixtures.push([`Int64 ${value}`, { accessGeneration: Long.fromNumber(value) }, true]);
          fixtures.push([`Decimal128 ${value}`, { accessGeneration: Decimal128.fromString(String(value)) }, false]);
        }
        await run(fixtures);
      });
    });

    describe('N-5: accepts Number.MAX_SAFE_INTEGER stored as Int64', () => {
      it("N-5/N-6のnative BSON境界fixture: `accessGeneration=NumberLong('9007199254740991')`（`Number.MAX_SAFE_INTEGER`）を受理する。他fieldとactor条件、modelの正常policy bindingの世代を揃え、両authorityのraw/hydrated point・batch・実DB find/count一致を検証", async () => {
        await run([['max safe', { accessGeneration: Long.fromString('9007199254740991') }, true]]);
      });
    });

    describe('N-5: refuses Number.MAX_SAFE_INTEGER + 2, which the driver hands back as a Long', () => {
      it("N-5/N-6のnative BSON境界fixture: `accessGeneration=NumberLong('9007199254740993')`（`Number.MAX_SAFE_INTEGER + 2`）を拒否する。他fieldとactor条件を有効に保ち、両authorityのraw/hydrated point・batch・実DB find/count一致とquery非throwを検証", async () => {
        await run([['max safe + 2', { accessGeneration: Long.fromString('9007199254740993') }, false]]);
      });
    });

    describe('N-5: refuses Number.MAX_SAFE_INTEGER + 1, which the driver widens to an unsafe number', () => {
      it("N-5/N-6のnative BSON境界fixture: `accessGeneration=NumberLong('9007199254740992')`（`Number.MAX_SAFE_INTEGER + 1`、driverがJS numberへ展開する値）を拒否する。他fieldとactor条件を有効に保ち、両authorityのraw/hydrated point・batch・実DB find/count一致とquery非throwを検証", async () => {
        await run([['max safe + 1', { accessGeneration: Long.fromString('9007199254740992') }, false]]);
      });
    });
  });

  describe('source gates', () => {
    const SRC = path.resolve(__dirname, '..');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'test') walk(full, out);
        } else if (entry.name.endsWith('.ts') && !/\.(test|test-d|d)\.ts$/.test(entry.name)) out.push(full);
      }
      return out;
    };

    it('rejects production model materializer callers outside search collab probe and protected-write revalidation', () => {
      const allowed = new Set(['service/page-authorization.ts', 'service/page-authorization-read.ts', 'service/page-authorization-evaluator.ts']);
      const callers = walk(SRC)
        .map((file) => path.relative(SRC, file))
        .filter((relative) => {
          const source = fs.readFileSync(path.join(SRC, relative), 'utf8');
          return /\b(resolveModelAccessContext|buildModelReadPredicate|collectModelAuthorizationSets|collectModelReadFilterInputs|describeModelPage)\b/.test(
            source,
          );
        })
        .sort();
      expect(callers.filter((relative) => !allowed.has(relative))).toEqual([]);
      // The boundaries that ARE registered are exactly the facade (probe, recipients, context) and the search/viewer adapter.
      expect(callers).toEqual(['service/page-authorization-evaluator.ts', 'service/page-authorization-read.ts', 'service/page-authorization.ts']);
    });

    it('uses only the sanctioned principal head cursor for query scope discovery and scans it to EOF', () => {
      const evaluator = fs.readFileSync(path.join(SRC, 'service/page-authorization-evaluator.ts'), 'utf8');
      // Discovery goes through the policy module's exported cursor read, never a Model handle or a `find` of its own.
      expect(evaluator).toContain('readPolicyHeadsByPrincipals(');
      expect(evaluator).not.toMatch(/mongoose\.model\(|connection\.models|\.collection\(['"]pageaccesspolic/);
      expect(evaluator).toMatch(/do \{[\s\S]*readPolicyHeadsByPrincipals[\s\S]*after = page\.next \?\? undefined;[\s\S]*\} while \(after\)/);
      const read = fs.readFileSync(path.join(SRC, 'service/page-authorization-read.ts'), 'utf8');
      expect(read).not.toContain('readPolicyHeadsByPrincipals');
    });
  });
});

describe('readViewer/readSearchViewerのlegacy/model/compareとmodel deniedの全branchでauthorityとfilter一致、shadow viewerと応答viewerを混同しない', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const compareModule = require('./page-access/cutover-compare') as typeof import('./page-access/cutover-compare');
  const evaluatorModule = require('./page-authorization-evaluator') as typeof import('./page-authorization-evaluator');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const pages = () => collectionOf('pages');

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await pages().deleteMany({ path: { $regex: '^/ac12-viewer' } });
    await resetNonRootPolicies();
  });

  it('issues every viewer with the authority of the filter it carries, in legacy, compare, model and a denied model', async () => {
    const actor = await makeUser(crowi);
    const legacyIds = await Promise.all([1, 4].map((grant) => insertRawPage({ path: `/ac12-viewer-${grant}-${hexOf(newId())}`, grant, creator: actor._id })));
    const count = (filter: object) => pages().countDocuments({ $and: [filter, { _id: { $in: legacyIds } }] });

    const legacyViewer = await cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, () => readViewer(crowi, actor._id));
    expect(legacyViewer.authority).toBe('legacy');
    const legacySearch = await cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, () => readSearchViewer(crowi, actor._id));
    expect({ viewer: legacySearch.viewer.authority, request: legacySearch.authority, shadow: legacySearch.shadow }).toEqual({
      viewer: 'legacy',
      request: 'legacy',
      shadow: undefined,
    });

    // Compare: the request keeps the legacy viewer and filter; the shadow carries the model one, never swapped in.
    const reports = jest.spyOn(compareModule.COMPARE_REPORTER, 'report').mockImplementation(() => undefined);
    const compared = await cutover.withCutoverSnapshot(crowi, { mode: 'compare' }, () => readViewer(crowi, actor._id));
    expect(compared).toEqual(legacyViewer);
    const comparedSearch = await cutover.withCutoverSnapshot(crowi, { mode: 'compare' }, () => readSearchViewer(crowi, actor._id));
    expect(comparedSearch.authority).toBe('legacy');
    expect(comparedSearch.viewer).toEqual(legacySearch.viewer);
    expect(comparedSearch.shadow?.viewer.authority).toBe('model');
    expect(comparedSearch.shadow?.viewer.readFilter).not.toEqual(comparedSearch.viewer.readFilter);
    expect(await count(comparedSearch.viewer.readFilter)).toBe(await count(legacyViewer.readFilter));
    reports.mockRestore();

    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const model = await readViewer(crowi, actor._id);
    const modelSearch = await readSearchViewer(crowi, actor._id);
    expect({ viewer: model.authority, search: modelSearch.viewer.authority, request: modelSearch.authority }).toEqual({
      viewer: 'model',
      search: 'model',
      request: 'model',
    });

    // A denied model context still issues a model viewer, matching nothing.
    jest.spyOn(evaluatorModule, 'resolveModelAccessContext').mockResolvedValue({ kind: 'denied' } as never);
    const denied = await readViewer(crowi, actor._id);
    const deniedSearch = await readSearchViewer(crowi, actor._id);
    expect({ viewer: denied.authority, search: deniedSearch.viewer.authority, request: deniedSearch.authority }).toEqual({
      viewer: 'model',
      search: 'model',
      request: 'model',
    });
    expect(await count(denied.readFilter)).toBe(0);
    expect(await count(deniedSearch.viewer.readFilter)).toBe(0);
  });

  describe('the list scope a read-level resolution issues', () => {
    it('issues a legacy scope that builds the very viewer readViewer returns, per lifecycle', async () => {
      const actor = await makeUser(crowi);
      for (const lifecycle of ['live', 'any'] as const) {
        const scope = await cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, () => readPageListScope(crowi, actor._id, lifecycle));
        expect(scope).toEqual({ kind: 'legacy', authority: 'legacy', actorId: actor._id.toHexString(), lifecycle });
        const viewer = await cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, () => readViewer(crowi, actor._id, 'read', { lifecycle }));
        expect(listFilterModule.pageListScopeToViewer(scope)).toEqual(viewer);
      }
    });

    it('keeps the legacy answer, and reports through the comparison as before, while the cutover compares', async () => {
      const actor = await makeUser(crowi);
      const reports = jest.spyOn(compareModule.COMPARE_REPORTER, 'report').mockImplementation(() => undefined);
      const scope = await cutover.withCutoverSnapshot(crowi, { mode: 'compare' }, () => readPageListScope(crowi, actor._id, 'live'));
      expect(scope).toMatchObject({ kind: 'legacy', authority: 'legacy' });
      reports.mockRestore();
    });

    it('issues a model scope carrying the authorization sets the search adapter reports for the same actor', async () => {
      const actor = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', actor._id, 'manage')]);
      await claimPageFor(crowi, actor._id, await pageUnder(head));
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const scope = await readPageListScope(crowi, actor._id, 'live');
      const search = await readSearchViewer(crowi, actor._id, 'read', { lifecycle: 'live' });
      if (scope.kind !== 'model') throw new Error(`expected a model scope, got ${scope.kind}`);
      expect({ actorId: scope.actorId, lifecycle: scope.lifecycle, authority: scope.authority }).toEqual({
        actorId: actor._id.toHexString(),
        lifecycle: 'live',
        authority: 'model',
      });
      expect(scope.allowedPolicyIds).toEqual(search.authorization.allowedPolicyIds);
      expect(scope.allowedClaims).toEqual(search.authorization.allowedClaims);
      expect(listFilterModule.buildPageListReadFilter(scope)).toEqual((await readViewer(crowi, actor._id, 'read', { lifecycle: 'live' })).readFilter);
    });

    it('issues a denied scope for an explicit denial, matching nothing and registering no snapshot', async () => {
      const actor = await makeUser(crowi);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      jest.spyOn(evaluatorModule, 'resolveModelAccessContext').mockResolvedValue({ kind: 'denied' } as never);
      const scope = await readPageListScope(crowi, actor._id, 'any');
      expect(scope).toEqual({ kind: 'denied', authority: 'model', actorId: actor._id.toHexString(), lifecycle: 'any' });
      expect(await pages().countDocuments(listFilterModule.buildPageListReadFilter(scope))).toBe(0);
    });

    it('rejects, rather than issuing a scope, when the authorization cannot be resolved', async () => {
      const actor = await makeUser(crowi);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      jest.spyOn(evaluatorModule, 'resolveModelAccessContext').mockResolvedValue({ kind: 'unstable' } as never);
      await expect(readPageListScope(crowi, actor._id, 'live')).rejects.toThrow();
    });

    it('rejects an oversized authorization fragment before any Page is read', async () => {
      const actor = await makeUser(crowi);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const oversized = { $and: [{ note: 'x'.repeat(MAX_AUTHORIZATION_QUERY_BSON_BYTES + 1) }] };
      jest.spyOn(listFilterModule, 'pageListScopeToViewer').mockReturnValue({ id: actor._id, readFilter: oversized as never, authority: 'model' });
      const reads = captureNativeCalls(['find', 'countDocuments', 'aggregate']);
      try {
        await expect(readPageListScope(crowi, actor._id, 'live')).rejects.toBeInstanceOf(AuthorizationQueryTooLargeError);
        expect(reads.calls.filter((call) => call.collection === 'pages')).toEqual([]);
      } finally {
        reads.restore();
      }
    });

    it('accepts a fragment exactly at the budget and keeps the old module exporting the leaf definitions', () => {
      const room = MAX_AUTHORIZATION_QUERY_BSON_BYTES - listFilterModule.measureAuthorizationFragmentBytes({ note: '' });
      const atBudget = { note: 'x'.repeat(room - 1) };
      expect(listFilterModule.measureAuthorizationFragmentBytes(atBudget)).toBeLessThanOrEqual(MAX_AUTHORIZATION_QUERY_BSON_BYTES);
      expect(() => assertAuthorizationFragmentWithinBudget(atBudget)).not.toThrow();
      expect(() => assertAuthorizationFragmentWithinBudget({ note: 'x'.repeat(room + 1) })).toThrow(AuthorizationQueryTooLargeError);
      expect(AuthorizationQueryTooLargeError).toBe(listFilterModule.AuthorizationQueryTooLargeError);
      expect(MAX_AUTHORIZATION_QUERY_BSON_BYTES).toBe(listFilterModule.MAX_AUTHORIZATION_QUERY_BSON_BYTES);
    });
  });
});

describe('evaluatePageAccessLevel', () => {
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  const viewOf = async (pageId: Types.ObjectId, caller: Types.ObjectId) => {
    const evidence = await loadLivePageEvidence(crowi, pageId);
    if (!evidence) throw new Error('page missing');
    const view = await authorizePageAccessView(crowi, evidence, caller);
    if (view.kind !== 'allowed') throw new Error('caller cannot read');
    return view;
  };

  beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

  it('answers none for an exact-user none and for a draft of someone else, and the Role level for a Role member', async () => {
    const denied = await makeUser(crowi);
    const member = await makeUser(crowi);
    const role = await makeRole(crowi, 'eval-editors');
    await joinRole(crowi, role, member._id);
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage'), binding('user', denied._id, 'none'), binding('role', role, 'edit')]);
    const page = await pageUnder(head, { path: `/eval-${hexOf(newId())}` });
    const view = await viewOf(page, manager._id);

    expect(await evaluatePageAccessLevel(crowi, view, denied._id)).toEqual({ kind: 'ok', effectiveLevel: 'none', canManage: false });
    expect(await evaluatePageAccessLevel(crowi, view, member._id)).toEqual({ kind: 'ok', effectiveLevel: 'edit', canManage: false });
    expect(await evaluatePageAccessLevel(crowi, view, manager._id)).toEqual({ kind: 'ok', effectiveLevel: 'manage', canManage: true });

    // A draft is visible to its creator only; the creator's own snapshot supplies the head and evidence to pin to.
    const draft = await pageUnder(head, { path: `/eval-draft-${hexOf(newId())}`, status: 'draft', creator: manager._id });
    const resolved = await resolveModelAccessContext(crowi, manager._id, { kind: 'page', pageIds: [draft] });
    if (resolved.kind !== 'ok') throw new Error('unresolved');
    const description = describeModelPage(resolved.handle, draft);
    if (description.kind !== 'ok') throw new Error('undescribed');
    expect(await evaluatePageAccessLevel(crowi, description, member._id)).toEqual({ kind: 'ok', effectiveLevel: 'none', canManage: false });
    expect(await evaluatePageAccessLevel(crowi, description, manager._id)).toMatchObject({ kind: 'ok', effectiveLevel: expect.any(String) });
  });

  it('is actor-unavailable for a non-active target and moved when the Page or head differs from the caller view', async () => {
    const gone = await makeUser(crowi, { status: 3 });
    const other = await makeUser(crowi);
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage'), binding('user', other._id, 'read')]);
    const page = await pageUnder(head, { path: `/eval-${hexOf(newId())}` });
    const view = await viewOf(page, manager._id);
    expect(await evaluatePageAccessLevel(crowi, view, gone._id)).toEqual({ kind: 'actor-unavailable' });

    const otherHead = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    expect(await evaluatePageAccessLevel(crowi, { ...view, head: otherHead }, other._id)).toEqual({ kind: 'moved' });
    await collectionOf('pages').updateOne({ _id: page }, { $inc: { accessGeneration: 1 } });
    expect(await evaluatePageAccessLevel(crowi, view, other._id)).toEqual({ kind: 'moved' });
  });
});

describe('caller access of read results', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };
  const web = { kind: 'web', scopes: new Set(['read', 'write']) } as const;

  const rowsOf = (ids: Types.ObjectId[]) =>
    collectionOf('pages')
      .find({ _id: { $in: ids } })
      .toArray() as unknown as Promise<Record<string, unknown>[]>;
  const viewerOf = async (user: { _id: Types.ObjectId }, lifecycle: 'live' | 'any' = 'live') => readViewer(crowi, user._id, 'read', { lifecycle });

  beforeEach(async () => {
    captureWarnings();
    mockWarnings.length = 0;
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    actor = await makeUser(crowi);
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships', 'pagelinkclaims');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  describe('projectViewerCallerAccess', () => {
    it('reports each principal source: everyone, an active Role, an exact user override and an exact claim', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const everyoneHead = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const roleHead = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', manager._id, 'manage')]);
      const overrideHead = await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', actor._id, 'comment')]);
      const claimHead = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('linkClaimant', '*', 'comment')]);
      const everyonePage = await pageUnder(everyoneHead);
      const rolePage = await pageUnder(roleHead);
      const overridePage = await pageUnder(overrideHead);
      const claimed = await pageUnder(claimHead);
      const sibling = await pageUnder(claimHead);
      await claimPageFor(crowi, actor._id, claimed);

      const viewer = await viewerOf(actor);
      const rows = await rowsOf([everyonePage, rolePage, overridePage, claimed, sibling]);
      const access = await projectViewerCallerAccess(crowi, viewer, rows, web);
      const level = (id: Types.ObjectId) => access.get(hexOf(id))?.accountLevel;
      expect(level(everyonePage)).toBe('read');
      expect(level(rolePage)).toBe('edit');
      expect(level(overridePage)).toBe('comment');
      expect(level(claimed)).toBe('comment');
      expect(level(sibling)).toBe('read');

      const managerAccess = await projectViewerCallerAccess(crowi, await viewerOf(manager), await rowsOf([everyonePage]), web);
      expect(managerAccess.get(hexOf(everyonePage))).toMatchObject({ authorityMode: 'model', accountLevel: 'manage', effectiveLevel: 'manage' });
    });

    it('follows Role membership: the Role grants nothing before the actor joins and its level after', async () => {
      const role = await makeRole(crowi);
      const head = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const before = await projectViewerCallerAccess(crowi, await viewerOf(actor), await rowsOf([id]), web);
      expect(before.get(hexOf(id))?.accountLevel).toBe('read');
      await joinRole(crowi, role, actor._id);
      const after = await projectViewerCallerAccess(crowi, await viewerOf(actor), await rowsOf([id]), web);
      expect(after.get(hexOf(id))?.accountLevel).toBe('edit');
    });

    it('drops the Role level once the actor leaves the Role, and once the Role is no longer active', async () => {
      const role = await makeRole(crowi);
      const head = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const levelNow = async () => (await projectViewerCallerAccess(crowi, await viewerOf(actor), await rowsOf([id]), web)).get(hexOf(id))?.accountLevel;

      await joinRole(crowi, role, actor._id);
      expect(await levelNow()).toBe('edit');
      const state = await readUserAuthorizationState(crowi, actor._id);
      const assessed = await assessManagerLoss(crowi, { roleId: role, userId: actor._id, expectedGeneration: state.generation });
      if (assessed.kind !== 'none') throw new Error('expected no manager loss');
      const left = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: actor._id,
        expectedGeneration: state.generation,
        roleId: role,
        assessment: assessed.assessment,
      });
      expect(left.kind).toBe('accepted');
      expect(await levelNow()).toBe('read');

      const inactive = await makeRole(crowi, 'fixture-role-inactive');
      const inactiveHead = await publishPolicy(crowi, [binding('role', inactive, 'edit'), binding('role', await everyoneId(), 'read')]);
      const other = await pageUnder(inactiveHead);
      await joinRole(crowi, inactive, actor._id);
      const levelOf = async () => (await projectViewerCallerAccess(crowi, await viewerOf(actor), await rowsOf([other]), web)).get(hexOf(other))?.accountLevel;
      expect(await levelOf()).toBe('edit');
      await collectionOf('roles').updateOne({ _id: inactive }, { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(inactive)}` } });
      expect(await levelOf()).toBe('read');
    });

    it('nulls every row, without rejecting, when a version owner moved after the viewer was built', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const ids = [await pageUnder(head), await pageUnder(head)];
      const viewer = await viewerOf(actor);
      await joinRole(crowi, await makeRole(crowi), actor._id);
      const access = await projectViewerCallerAccess(crowi, viewer, await rowsOf(ids), web);
      expect([...access.values()]).toEqual([null, null]);
      expect(access.size).toBe(2);
      expect(mockWarnings.map((w) => w.data?.code)).toEqual(['snapshot-moved']);
    });

    it('nulls every row when the actor stops being active, the authority moves, or the re-read fails', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const rows = await rowsOf([id]);

      const inactiveViewer = await viewerOf(actor);
      await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: 9 } });
      expect((await projectViewerCallerAccess(crowi, inactiveViewer, rows, web)).get(hexOf(id))).toBeNull();
      await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: crowi.model('User').STATUS_ACTIVE } });

      const authorityViewer = await viewerOf(actor);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
      expect((await projectViewerCallerAccess(crowi, authorityViewer, rows, web)).get(hexOf(id))).toBeNull();
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });

      const failingViewer = await viewerOf(actor);
      const failure = failQueriesOf('User');
      try {
        expect((await projectViewerCallerAccess(crowi, failingViewer, rows, web)).get(hexOf(id))).toBeNull();
      } finally {
        failure.restore();
      }
      expect(mockWarnings.map((w) => w.data?.code)).toEqual(expect.arrayContaining(['revalidate-failed']));
      expect(JSON.stringify(mockWarnings)).not.toMatch(/not authorized|crowi_test|MongoServerError/);
    });

    it('nulls every row for a viewer that carries no model context, and for a legacy viewer', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const rows = await rowsOf([id]);
      const forged = { id: actor._id, readFilter: { _id: id }, authority: 'model' } as never;
      expect((await projectViewerCallerAccess(crowi, forged, rows, web)).get(hexOf(id))).toBeNull();

      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
      const legacy = await viewerOf(actor);
      expect((await projectViewerCallerAccess(crowi, legacy, rows, web)).get(hexOf(id))).toBeNull();
    });

    it('nulls only the row that is not valid read evidence and keeps the other rows', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const good = await pageUnder(head);
      const trashed = await pageUnder(head, { status: 'deleted' });
      const populatedShape = await pageUnder(head, { creator: manager._id, grant: 2 });
      const [goodRow, trashedRow, shapeRow] = await rowsOf([good, trashed, populatedShape]).then((rows) =>
        [good, trashed, populatedShape].map((id) => rows.find((r) => hexOf(r._id as Types.ObjectId) === hexOf(id)) as Record<string, unknown>),
      );
      const populated = { ...shapeRow, creator: { _id: manager._id } };
      const access = await projectViewerCallerAccess(crowi, await viewerOf(actor), [goodRow, trashedRow, populated], web);
      expect(access.get(hexOf(good))).not.toBeNull();
      expect(access.get(hexOf(trashed))).toBeNull();
      expect(access.get(hexOf(populatedShape))).toBeNull();
      expect(access.size).toBe(3);
    });

    it('nulls only the row whose projection throws', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const ids = [await pageUnder(head), await pageUnder(head), await pageUnder(head)];
      const real = callerAccessModule.projectCallerAccess;
      let calls = 0;
      jest.spyOn(callerAccessModule, 'projectCallerAccess').mockImplementation((input) => {
        calls += 1;
        if (calls === 2) throw new Error('boom at /secret/path');
        return real(input);
      });
      const access = await projectViewerCallerAccess(crowi, await viewerOf(actor), await rowsOf(ids), web);
      expect([...access.values()].filter((v) => v === null)).toHaveLength(1);
      expect([...access.values()].filter((v) => v !== null)).toHaveLength(2);
      expect(JSON.stringify(mockWarnings)).not.toMatch(/secret/);
    });

    it('uses the evidence captured when a document was hydrated, so a populated reference afterwards does not change the answer', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head, { creator: manager._id });
      const Page = crowi.model('Page');
      const doc = await Page.findById(id);
      await doc?.populate('creator');
      const access = await projectViewerCallerAccess(crowi, await viewerOf(actor), [doc as never], web);
      expect(access.get(hexOf(id))).toMatchObject({ accountLevel: 'read' });
    });

    it('issues the same number of queries for 1 and for 100 rows, and none while projecting', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const many: Types.ObjectId[] = [];
      for (let i = 0; i < 100; i++) many.push(await pageUnder(head));
      const countCalls = async (ids: Types.ObjectId[]) => {
        const rows = await rowsOf(ids);
        const viewer = await viewerOf(actor);
        const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments']);
        const queries = captureQueries();
        try {
          await projectViewerCallerAccess(crowi, viewer, rows, web);
          return native.calls.length + queries.records.length;
        } finally {
          native.restore();
          queries.restore();
        }
      };
      const one = await countCalls(many.slice(0, 1));
      const hundred = await countCalls(many);
      expect(hundred).toBe(one);
      expect(one).toBeGreaterThan(0);
    });

    it('returns an empty Map for empty input without reading anything', async () => {
      const viewer = await viewerOf(actor);
      const queries = captureQueries();
      try {
        expect((await projectViewerCallerAccess(crowi, viewer, [], web)).size).toBe(0);
        expect(queries.records).toHaveLength(0);
      } finally {
        queries.restore();
      }
    });
  });

  describe('readCallerAccessForPages', () => {
    const docOf = async (id: Types.ObjectId) => (await crowi.model('Page').findById(id)) as never;

    it('decides a fetched Page on a page-scoped snapshot, including trash and a past revision of the current Page', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const live = await pageUnder(head, { path: '/p/live' });
      const trashed = await pageUnder(head, { path: '/p/trash', status: 'deleted' });
      const asActor = await readCallerAccessForPages(crowi, [await docOf(live), await docOf(trashed)], actor._id, web);
      expect(asActor.get(hexOf(live))).toMatchObject({ accountLevel: 'read', effectiveLevel: 'read' });
      expect(asActor.get(hexOf(trashed))?.operations.readContent).toBe(true);

      const asManager = await readCallerAccessForPages(crowi, [await docOf(live), await docOf(trashed)], manager._id, web);
      expect(asManager.get(hexOf(live))?.operations).toMatchObject({ editContent: true, changePolicy: true });
      expect(asManager.get(hexOf(trashed))?.operations).toMatchObject({ addComment: true, editContent: false, revertRevision: false, changePolicy: false });
    });

    it('is null for a redirect stub without evaluating it, and null under legacy authority with no query at all', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const stub = await pageUnder(head, { redirectTo: '/elsewhere' });
      const stubDoc = await docOf(stub);
      const queries = captureQueries();
      const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments']);
      try {
        expect((await readCallerAccessForPages(crowi, [stubDoc], actor._id, web)).get(hexOf(stub))).toBeNull();
        expect(native.calls.length + queries.records.length).toBe(0);
        setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
        const live = await pageUnder(head);
        const liveDoc = await docOf(live);
        queries.records.length = 0;
        native.calls.length = 0;
        expect((await readCallerAccessForPages(crowi, [liveDoc], actor._id, web)).get(hexOf(live))).toBeNull();
        expect(native.calls.length + queries.records.length).toBe(0);
      } finally {
        queries.restore();
        native.restore();
      }
    });

    it('is null when the Page changed after it was read, and when the actor is unavailable', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const moved = await pageUnder(head);
      const movedDoc = await docOf(moved);
      await collectionOf('pages').updateOne({ _id: moved }, { $set: { accessGeneration: 2 } });
      expect((await readCallerAccessForPages(crowi, [movedDoc], actor._id, web)).get(hexOf(moved))).toBeNull();

      const stable = await pageUnder(head);
      await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: 9 } });
      expect((await readCallerAccessForPages(crowi, [await docOf(stable)], actor._id, web)).get(hexOf(stable))).toBeNull();
    });

    it('is null for a Page a transition marker holds, and applies the credential scopes', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'manage')]);
      const marked = await pageUnder(head, { accessPolicyTransition: { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
      expect((await readCallerAccessForPages(crowi, [await docOf(marked)], actor._id, web)).get(hexOf(marked))).toBeNull();

      const plain = await pageUnder(head);
      const pat = { kind: 'pat', scopes: new Set(['pages:read']) } as const;
      expect((await readCallerAccessForPages(crowi, [await docOf(plain)], actor._id, pat)).get(hexOf(plain))).toMatchObject({
        accountLevel: 'manage',
        effectiveLevel: 'read',
      });
    });

    it('never rejects when the context cannot be resolved', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const doc = await docOf(id);
      const failure = failQueriesOf('User');
      try {
        expect((await readCallerAccessForPages(crowi, [doc], actor._id, web)).get(hexOf(id))).toBeNull();
      } finally {
        failure.restore();
      }
    });
  });
});
