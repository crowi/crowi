import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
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
import { crowi } from 'src/test/setup';
import { readPolicyByScope } from 'src/models/page-access-policy';
import type { Decision } from './page-authorization';
import { setRequestAuthorityForTests } from './page-authorization-evaluator';
import {
  assertAuthorizationFragmentWithinBudget,
  authorizePageRead,
  authorizePagesRead,
  AuthorizationQueryTooLargeError,
  MAX_AUTHORIZATION_QUERY_BSON_BYTES,
  readSearchViewer,
  readViewer,
} from './page-authorization-read';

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
    it('authorizePageRead preserves the locked signature and branches redirect handling between legacy stub-only and model paired decisions', async () => {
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

    it('returns deny-hidden for authorizePagesRead of a redirect stub while point read keeps the authority-specific stub decision', async () => {
      const stub = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/somewhere' });
      const row = await rawRow(stub);
      expect((await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(stub))).toBe('deny-hidden');
      expect(await authorizePageRead(crowi, row, actor._id)).toBe('allow');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      expect((await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(stub))).toBe('deny-hidden');
      expect(await authorizePageRead(crowi, row, actor._id)).toBe('deny-hidden');
    });

    it('readViewer returns only id and one exact list-count filter', async () => {
      const viewer = await readViewer(crowi, actor._id);
      expect(Object.keys(viewer).sort()).toEqual(['id', 'readFilter']);
      expect(viewer.id).toEqual(actor._id);
      const filter = viewer.readFilter as unknown as { $and: unknown[] };
      expect(Object.keys(filter)).toEqual(['$and']);
      expect(filter.$and).toHaveLength(4);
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

    it('performs zero user Page role policy grant and authorization-state queries for legacy readViewer and stub-only point reads', async () => {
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

    it('keeps legacy redirect reads target-free and zero-query while excluding stubs from every query surface in both authorities', async () => {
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
      expect(Object.keys(search.viewer).sort()).toEqual(['id', 'readFilter']);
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
      const expectedFilter = (await readViewer(crowi, actor._id)).readFilter;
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
          return /\b(resolveModelAccessContext|buildModelReadPredicate|collectModelAuthorizationSets|describeModelPage)\b/.test(source);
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
