import mongoose, { type Types } from 'mongoose';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import * as grantModule from 'src/models/page-access-grant';
import * as policyModule from 'src/models/page-access-policy';
import { readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { deactivateRole, preflightRoleDeactivation, reserveRoleAdminWrite } from 'src/models/role';
import * as stateModule from 'src/models/user-authorization-state';
import { compareAndSetClaims, readUserAuthorizationState } from 'src/models/user-authorization-state';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  claimPageFor,
  clearCollections,
  collectionOf,
  expectRedactedOperationalError,
  failNativeCalls,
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
  publishRawPolicy,
  readPreferenceMode,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { buildModelReadFilterFromSets, MATCH_NOTHING } from 'src/models/page-list-read-filter';
import { normalizeDecisionPageEvidence } from 'src/models/page-read-evidence';
import { crowi } from 'src/test/setup';
import { createSnapshot, validatePageAccessBindings } from './page-access/policy-bindings';
import { clearVerifiedBindingsForTests } from './page-access/verified-bindings-cache';
import { type Decision, getPageAuthorizationService } from './page-authorization';
import {
  AuthorizationUnavailableError,
  buildModelReadPredicate,
  collectModelAuthorizationSets,
  collectModelReadFilterInputs,
  decideByModel,
  describeModelHandle,
  describeModelPage,
  describeModelQueryPageAccess,
  loadRawPageVersionEvidence,
  type ModelAccessHandle,
  resolveModelAccessContext,
  revalidateModelQueryHandle,
  setRequestAuthorityForTests,
} from './page-authorization-evaluator';
import { authorizePageRead, authorizePagesRead, readViewer } from './page-authorization-read';

const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
const idsOf = (rows: { _id: Types.ObjectId }[]): string[] => rows.map((r) => hexOf(r._id)).sort();
const rawRow = (id: Types.ObjectId) => collectionOf('pages').findOne({ _id: id });

const point = async (
  id: Types.ObjectId,
  actor: { _id: Types.ObjectId },
  level: 'read' | 'comment' | 'edit' | 'manage' = 'read',
  opts?: { lifecycle?: 'live' | 'any'; reentry?: boolean },
): Promise<Decision> => authorizePageRead(crowi, (await rawRow(id)) as never, actor._id, level, opts);

const rootPolicyHex = async (): Promise<string> => hexOf((await readPolicyByScope(crowi, { kind: 'root' }))?._id as Types.ObjectId);

const handleFor = async (actor: { _id: Types.ObjectId }, ids: Types.ObjectId[]): Promise<ModelAccessHandle> => {
  const resolved = await resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: ids });
  if (resolved.kind !== 'ok') throw new Error(`context ${resolved.kind}`);
  return resolved.handle;
};

const queryHandle = async (actor: { _id: Types.ObjectId }): Promise<ModelAccessHandle> => {
  const resolved = await resolveModelAccessContext(crowi, actor._id, { kind: 'query' });
  if (resolved.kind !== 'ok') throw new Error(`context ${resolved.kind}`);
  return resolved.handle;
};

/** A spread of Pages across policies, statuses, drafts, claims, a marker and a stub: what the parity tests compare over. */
async function parityFixtureFor(actor: { _id: Types.ObjectId }, manager: { _id: Types.ObjectId }) {
  const role = await makeRole(crowi);
  await joinRole(crowi, role, actor._id);
  const other = await makeUser(crowi);
  const policies = {
    everyoneRead: await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]),
    roleEdit: await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', manager._id, 'manage')]),
    roleManageOverridden: await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', actor._id, 'read')]),
    hidden: await publishPolicy(crowi, [binding('user', other._id, 'manage')]),
    claimOnly: await publishPolicy(crowi, [binding('linkClaimant', '*', 'edit'), binding('user', manager._id, 'manage')]),
    claimAndRole: await publishRawPolicy(crowi, [
      binding('role', role, 'read'),
      binding('linkClaimant', '*', 'manage'),
      binding('user', manager._id, 'manage'),
    ]),
  };
  const statuses: (string | null)[] = ['published', null, 'draft:own', 'draft:foreign', 'deleted', 'wip', 'deprecated', 'renaming', 'archived'];
  const ids: Types.ObjectId[] = [];
  for (const [name, head] of Object.entries(policies)) {
    for (const status of statuses) {
      const fields: Record<string, unknown> = { creator: other._id };
      if (status === 'draft:own') Object.assign(fields, { status: 'draft', creator: actor._id });
      else if (status === 'draft:foreign') Object.assign(fields, { status: 'draft', creator: other._id });
      else fields.status = status;
      const id = await pageUnder(head, fields);
      ids.push(id);
      if (name.startsWith('claim') && status === 'published') await claimPageFor(crowi, actor._id, id);
    }
  }
  ids.push(await pageUnder(policies.everyoneRead, { accessPolicyTransition: { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } }));
  ids.push(await pageUnder(policies.everyoneRead, { redirectTo: '/stub/elsewhere' }));
  ids.push(await pageUnder(null));
  return { ids, policies };
}

describe('model evaluator', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };

  const parityFixture = () => parityFixtureFor(actor, manager);

  /** For every lifecycle and level: the real Pages a point read allows are exactly the Pages the list filter returns. */
  const assertRealPageParity = async (
    ids: Types.ObjectId[],
    options: { levels: readonly ('read' | 'comment' | 'edit' | 'manage')[]; lifecycles: readonly ('live' | 'any')[] },
  ) => {
    const Page = crowi.model('Page');
    const service = getPageAuthorizationService(crowi);
    // A point read is authorizePageRead's resolve-then-decide. The resolved context depends only on the actor and
    // the Page, so it is resolved once per Page and decided for every level and lifecycle: the resolution is the
    // costly step, and repeating it per combination multiplied it by up to eight.
    const points = [];
    for (const id of ids) {
      const row = await rawRow(id);
      points.push({ id, row, resolved: await service.resolveAccessContext(actor._id, { kind: 'page', pageIds: [id] }) });
    }
    for (const lifecycle of options.lifecycles) {
      for (const level of options.levels) {
        const viewer = await readViewer(crowi, actor._id, level, { lifecycle });
        const listed = new Set((await Page.find(viewer.readFilter).select('_id').lean()).map((r: { _id: Types.ObjectId }) => hexOf(r._id)));
        expect(await Page.countDocuments(viewer.readFilter)).toBe(listed.size);
        const allowed = new Set<string>();
        for (const { id, row, resolved } of points) {
          if (row?.redirectTo) continue; // a stub is a point-only concept: the pair rule is covered separately
          if (resolved.kind !== 'ok') continue;
          // The read-level entry flag authorizePageRead adds for `read` (page-authorization-read.ts readEntryFor).
          const decision = await service.decide(row as never, resolved.context, level, {
            lifecycle,
            ...(level === 'read' ? { readEntry: true as const } : {}),
          });
          if (decision === 'allow') allowed.add(hexOf(id));
        }
        expect({ lifecycle, level, only: [...listed].filter((id) => !allowed.has(id)) }).toEqual({ lifecycle, level, only: [] });
        expect({ lifecycle, level, missing: [...allowed].filter((id) => !listed.has(id)) }).toEqual({ lifecycle, level, missing: [] });
        // The unknown `archived` status, a foreign draft and a renaming Page are hidden in every combination.
        for (const { id, row } of points) {
          if (
            row?.status === 'archived' ||
            row?.status === 'renaming' ||
            (row?.status === 'draft' && hexOf(row.creator as Types.ObjectId) !== hexOf(actor._id))
          ) {
            expect(listed.has(hexOf(id))).toBe(false);
          }
        }
      }
    }
  };

  beforeEach(async () => {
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

  describe('permission precedence', () => {
    it('keeps role edit with claim read at edit and role read with claim manage at manage', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);

      const editPolicy = await publishPolicy(crowi, [
        binding('role', role, 'edit'),
        binding('linkClaimant', '*', 'read'),
        binding('user', manager._id, 'manage'),
      ]);
      const x = await pageUnder(editPolicy);
      await claimPageFor(crowi, actor._id, x);
      expect(await point(x, actor, 'edit')).toBe('allow');
      // The claim only reads; it never lowers what the Role already gives.
      expect(await point(x, actor, 'manage')).toBe('deny-forbidden');

      const claimPolicy = await publishRawPolicy(crowi, [
        binding('role', role, 'read'),
        binding('linkClaimant', '*', 'manage'),
        binding('user', manager._id, 'manage'),
      ]);
      const claimed = await pageUnder(claimPolicy);
      const unclaimed = await pageUnder(claimPolicy);
      await claimPageFor(crowi, actor._id, claimed);
      expect(await point(claimed, actor, 'manage')).toBe('allow');
      // A sibling under the same policy that the actor did not claim keeps only the Role's read.
      expect(await point(unclaimed, actor, 'read')).toBe('allow');
      expect(await point(unclaimed, actor, 'edit')).toBe('deny-forbidden');
    });

    it('lets exact user read or none replace the role and system maximum', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const readOverride = await pageUnder(await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', actor._id, 'read')]));
      expect(await point(readOverride, actor, 'read')).toBe('allow');
      expect(await point(readOverride, actor, 'edit')).toBe('deny-forbidden');

      const noneOverride = await pageUnder(
        await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', manager._id, 'manage'), binding('user', actor._id, 'none')]),
      );
      expect(await point(noneOverride, actor, 'read')).toBe('deny-hidden');
      expect(await point(noneOverride, manager, 'manage')).toBe('allow');
    });

    it('gives everyone bindings only to active users', async () => {
      const page = await pageUnder(await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]));
      expect(await point(page, actor, 'read')).toBe('allow');
      expect(await point(page, actor, 'edit')).toBe('deny-forbidden');

      const suspended = await makeUser(crowi, { status: 3 });
      expect(await resolveModelAccessContext(crowi, suspended._id, { kind: 'page', pageIds: [page] })).toEqual({ kind: 'denied', reason: 'actor-unavailable' });
      expect(await point(page, suspended, 'read')).toBe('deny-hidden');
      const missing = { _id: newId() };
      expect(await resolveModelAccessContext(crowi, missing._id, { kind: 'query' })).toEqual({ kind: 'denied', reason: 'actor-unavailable' });
      const deleted = await makeUser(crowi, { status: 4 });
      expect((await resolveModelAccessContext(crowi, deleted._id, { kind: 'query' })).kind).toBe('denied');
    });

    it('allows an active user with no authorization state row through the root everyone manage binding', async () => {
      const root = await readPolicyByScope(crowi, { kind: 'root' });
      const page = await pageUnder(root);
      expect(await collectionOf('userauthorizationstates').countDocuments({ userId: actor._id })).toBe(0);
      expect(await point(page, actor, 'manage')).toBe('allow');
      // Reading never creates the state row.
      expect(await collectionOf('userauthorizationstates').countDocuments({ userId: actor._id })).toBe(0);
    });

    it('finds everyone through the sanctioned identity read when three hundred smaller role ids exist', async () => {
      const everyone = await everyoneId();
      // ObjectIds stamped in 1970 sort before `everyone`'s, so a scan that stops at "the first match" or a
      // sorted-prefix guess would look at the wrong Role.
      await collectionOf('roles').insertMany(
        Array.from({ length: 300 }, (_, i) => ({
          _id: new mongoose.Types.ObjectId(`00000001${i.toString(16).padStart(16, '0')}`),
          normalizedName: `smaller-${i}`,
          displayName: `smaller-${i}`,
          description: '',
          color: null,
          order: i,
          membership: 'explicit',
          protected: false,
          status: 'active',
        })),
      );
      const smaller = await collectionOf('roles').countDocuments({ _id: { $lt: everyone } });
      expect(smaller).toBeGreaterThanOrEqual(300);

      const root = await readPolicyByScope(crowi, { kind: 'root' });
      expect(await point(await pageUnder(root), actor, 'manage')).toBe('allow');
    });

    it('fails closed when the sanctioned everyone identity read returns null', async () => {
      const page = await pageUnder(await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]));
      const original = await collectionOf('roles').findOne({ normalizedName: 'everyone' });
      await collectionOf('roles').deleteOne({ normalizedName: 'everyone' });
      try {
        // Page scope: no decision is possible, so nothing is allowed and no vector exists.
        const handle = await handleFor(actor, [page]);
        expect(decideByModel(page, handle, 'read')).toBe('deny-hidden');
        expect(describeModelPage(handle, page)).toEqual({ kind: 'unversioned', code: 'unresolved-policy' });
        // Query scope: refuses before any query could run, rather than dropping the `everyone` arm.
        await expect(resolveModelAccessContext(crowi, actor._id, { kind: 'query' })).rejects.toBeInstanceOf(AuthorizationUnavailableError);
      } finally {
        await collectionOf('roles').insertOne(original as never);
      }
    });
  });

  describe('policy resolution and vectors', () => {
    it('returns no vector for missing dangling null incomplete and malformed policy epochs', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const healthy = await pageUnder(head);
      expect(describeModelPage(await handleFor(actor, [healthy]), healthy)).toMatchObject({ kind: 'ok', policyAuthorizationEpoch: 1, pageAccessGeneration: 1 });

      const noPointer = await pageUnder(null);
      const dangling = await pageUnder(null, { effectiveAccessPolicyId: newId(), accessGeneration: 1 });
      const nullHeadPolicy = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await collectionOf('pageaccesspolicies').updateOne({ _id: nullHeadPolicy._id }, { $set: { headRevision: null, headPrincipals: [] } });
      const nullHead = await pageUnder(nullHeadPolicy);
      const incompletePolicy = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await collectionOf('pageaccesssnapshotmanifests').updateOne({ policyId: incompletePolicy._id }, { $set: { state: 'writing' } });
      const incomplete = await pageUnder(incompletePolicy);

      const epochPages: Types.ObjectId[] = [];
      for (const epoch of [0, -1, 1.5, undefined]) {
        const policy = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
        if (epoch === undefined) await collectionOf('pageaccesspolicies').updateOne({ _id: policy._id }, { $unset: { authorizationEpoch: '' } });
        else await collectionOf('pageaccesspolicies').updateOne({ _id: policy._id }, { $set: { authorizationEpoch: epoch } });
        epochPages.push(await pageUnder(policy));
      }

      const all = [noPointer, dangling, nullHead, incomplete, ...epochPages];
      const handle = await handleFor(actor, all);
      for (const id of all) {
        expect({ id: hexOf(id), description: describeModelPage(handle, id) }).toEqual({
          id: hexOf(id),
          description: { kind: 'unversioned', code: 'unresolved-policy' },
        });
        expect(decideByModel(id, handle, 'read')).toBe('deny-hidden');
      }
      // The healthy Page in the same batch is unaffected by its neighbors' corruption.
      const mixed = await handleFor(actor, [healthy, dangling]);
      expect(decideByModel(healthy, mixed, 'read')).toBe('allow');
      expect(decideByModel(dangling, mixed, 'read')).toBe('deny-hidden');
    });

    it('returns no vector for absent pointer while preserving legacy PUBLIC RESTRICTED SPECIFIED and OWNER decisions', async () => {
      const other = await makeUser(crowi);
      const rows: [string, Record<string, unknown>][] = [
        ['public', { grant: 1 }],
        ['restricted listed', { grant: 2, creator: other._id, grantedUsers: [actor._id] }],
        ['specified foreign', { grant: 3, creator: other._id, grantedUsers: [] }],
        ['owner foreign', { grant: 4, creator: other._id, grantedUsers: [other._id] }],
      ];
      for (const [label, fields] of rows) {
        const id = await pageUnder(null, fields);
        // Under model authority an unmigrated Page has no pointer, so it is hidden and versionless...
        expect({ label, model: describeModelPage(await handleFor(actor, [id]), id).kind }).toEqual({ label, model: 'unversioned' });
        expect({ label, decision: await point(id, actor, 'read') }).toEqual({ label, decision: 'deny-hidden' });
      }
      // ...while the same rows under the (still authoritative) legacy rule keep today's answers.
      setRequestAuthorityForTests(crowi, null);
      const expected: Record<string, Decision> = {
        public: 'allow',
        'restricted listed': 'allow',
        'specified foreign': 'deny-forbidden',
        'owner foreign': 'deny-forbidden',
      };
      for (const [label, fields] of rows) {
        const id = await pageUnder(null, fields);
        expect({ label, decision: await point(id, actor, 'read') }).toEqual({ label, decision: expected[label] });
      }
    });
  });

  describe('redirect stubs', () => {
    const stubbed = async (
      stubPolicy: Awaited<ReturnType<typeof publishPolicy>> | null,
      targetPolicy: Awaited<ReturnType<typeof publishPolicy>> | null,
      over: { stub?: Record<string, unknown>; target?: Record<string, unknown> } = {},
    ) => {
      const targetPath = `/redirect-target/${hexOf(newId())}`;
      const target = targetPolicy ? await pageUnder(targetPolicy, { path: targetPath, ...over.target }) : null;
      const stub = await pageUnder(stubPolicy, { redirectTo: targetPath, ...over.stub });
      return { stub, target, targetPath };
    };

    it('in model authority reveals a point redirect only when stub and target both allow and hides either-side denial pending missing and self redirect', async () => {
      const readable = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const private_ = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);

      const both = await stubbed(readable, readable);
      expect(await point(both.stub, actor)).toBe('allow');
      expect(await point(both.stub, manager)).toBe('allow');

      const stubDenied = await stubbed(private_, readable);
      expect(await point(stubDenied.stub, actor)).toBe('deny-hidden');
      const targetDenied = await stubbed(readable, private_);
      expect(await point(targetDenied.stub, actor)).toBe('deny-hidden');

      // A missing target, a self redirect and a pending side hide the relationship itself.
      const missing = await stubbed(readable, null);
      expect(await point(missing.stub, actor)).toBe('deny-hidden');
      const selfPath = `/self-redirect/${hexOf(newId())}`;
      const self = await pageUnder(readable, { path: selfPath, redirectTo: selfPath });
      expect(await point(self, actor)).toBe('deny-hidden');
      const marker = { operationId: newId(), kind: 'test', fence: 'f', sourceDigestInputs: {} };
      const stubPending = await stubbed(readable, readable, { stub: { accessPolicyTransition: marker } });
      expect(await point(stubPending.stub, actor)).toBe('deny-hidden');
      const targetPending = await stubbed(readable, readable, { target: { accessPolicyTransition: marker } });
      expect(await point(targetPending.stub, actor)).toBe('deny-hidden');

      // A target that is itself a stub is authorized as the Page it is, one hop only.
      const inner = await stubbed(readable, readable);
      const outerPath = `/outer/${hexOf(newId())}`;
      await collectionOf('pages').updateOne({ _id: inner.stub }, { $set: { path: outerPath } });
      const outer = await pageUnder(readable, { redirectTo: outerPath });
      expect(await point(outer, actor)).toBe('allow');

      // Batch and predicate surfaces never reveal a stub, in either authority.
      expect((await authorizePagesRead(crowi, [(await rawRow(both.stub)) as never], actor._id)).get(hexOf(both.stub))).toBe('deny-hidden');
    });
  });

  describe('query predicate and point parity', () => {
    it('keeps model predicate and point decisions equal for both lifecycles and all levels', async () => {
      const { ids } = await parityFixture();
      await assertRealPageParity(ids, { levels: ['read', 'comment', 'edit', 'manage'], lifecycles: ['live', 'any'] });
    });

    it('keeps model real Page parity and tests the model-only redirect pair matrix separately', async () => {
      // Real Pages: the claim, override and `none` combinations must agree between the point decision and the predicate.
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const claimRead = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const claimEdit = await publishPolicy(crowi, [
        binding('linkClaimant', '*', 'edit'),
        binding('role', role, 'read'),
        binding('user', manager._id, 'manage'),
      ]);
      const lowered = await publishPolicy(crowi, [
        binding('linkClaimant', '*', 'edit'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'read'),
      ]);
      const none = await publishRawPolicy(crowi, [
        binding('linkClaimant', '*', 'manage'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'none'),
      ]);
      const ids: Types.ObjectId[] = [];
      for (const head of [claimRead, claimEdit, lowered, none]) {
        const claimed = await pageUnder(head);
        await claimPageFor(crowi, actor._id, claimed);
        ids.push(claimed, await pageUnder(head));
      }
      await assertRealPageParity(ids, { levels: ['read', 'comment', 'edit', 'manage'], lifecycles: ['live'] });

      // The model-only pair rule is a separate matrix: it changes point reads of a stub and nothing else.
      const readable = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const hidden = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
      const pairs: [string, Awaited<ReturnType<typeof publishPolicy>>, Awaited<ReturnType<typeof publishPolicy>>, Decision][] = [
        ['both readable', readable, readable, 'allow'],
        ['target hidden', readable, hidden, 'deny-hidden'],
        ['stub hidden', hidden, readable, 'deny-hidden'],
      ];
      for (const [label, stubPolicy, targetPolicy, expected] of pairs) {
        const targetPath = `/pair-matrix/${hexOf(newId())}`;
        await pageUnder(targetPolicy, { path: targetPath });
        const stub = await pageUnder(stubPolicy, { redirectTo: targetPath });
        expect({ label, point: await point(stub, actor) }).toEqual({ label, point: expected });
        const viewer = await readViewer(crowi, actor._id);
        expect(idsOf(await crowi.model('Page').find(viewer.readFilter).select('_id').lean())).not.toContain(hexOf(stub));
      }
    });

    it('keeps model real Page predicate and point sets equal and covers the model-only pair exception', async () => {
      const { ids } = await parityFixture();
      const Page = crowi.model('Page');
      for (const lifecycle of ['live', 'any'] as const) {
        const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle });
        const listed = idsOf(await Page.find(viewer.readFilter).select('_id').lean());
        // The count is the list's length under the very same filter.
        expect(await Page.countDocuments(viewer.readFilter)).toBe(listed.length);
      }
      await assertRealPageParity(ids, { levels: ['read', 'edit'], lifecycles: ['live', 'any'] });

      // The exception: a stub whose stub and target both allow is revealed by a point read, yet is never listed or counted.
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const targetPath = `/parity-exception/${hexOf(newId())}`;
      const target = await pageUnder(head, { path: targetPath });
      const stub = await pageUnder(head, { redirectTo: targetPath });
      expect(await point(stub, actor)).toBe('allow');
      const viewer = await readViewer(crowi, actor._id);
      const listed = idsOf(await Page.find(viewer.readFilter).select('_id').lean());
      expect(listed).toContain(hexOf(target));
      expect(listed).not.toContain(hexOf(stub));
      expect(await Page.countDocuments(viewer.readFilter)).toBe(listed.length);
    });

    it('does not match redirect stubs in predicates and permits paired redirect authorization only in model authority', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const targetPath = `/authority-pair/${hexOf(newId())}`;
      await pageUnder(head, { path: targetPath });
      const pairedStub = await pageUnder(head, { redirectTo: targetPath });
      const orphanStub = await pageUnder(head, { redirectTo: `/authority-pair/missing-${hexOf(newId())}` });
      const Page = crowi.model('Page');

      for (const authority of ['legacy', 'model'] as const) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        // Neither authority's list or count filter ever matches a stub.
        for (const lifecycle of ['live', 'any'] as const) {
          const viewer = await readViewer(crowi, actor._id, 'read', { lifecycle });
          const listed = idsOf(await Page.find(viewer.readFilter).select('_id').lean());
          expect({ authority, lifecycle, stubs: listed.filter((id) => [hexOf(pairedStub), hexOf(orphanStub)].includes(id)) }).toEqual({
            authority,
            lifecycle,
            stubs: [],
          });
          expect(await Page.countDocuments(viewer.readFilter)).toBe(listed.length);
        }
        // A batch read hides both.
        const batch = await authorizePagesRead(crowi, [(await rawRow(pairedStub)) as never, (await rawRow(orphanStub)) as never], actor._id);
        expect({ authority, decisions: [...batch.values()] }).toEqual({ authority, decisions: ['deny-hidden', 'deny-hidden'] });
        // A point read differs by authority: legacy judges the stub as itself, model needs the pair.
        expect({ authority, paired: await point(pairedStub, actor), orphan: await point(orphanStub, actor) }).toEqual({
          authority,
          paired: 'allow',
          orphan: authority === 'legacy' ? 'allow' : 'deny-hidden',
        });
      }
    });

    it('excludes claim pairs below the requested level and after exact-user none or lower overrides', async () => {
      const readClaim = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const noneOverride = await publishRawPolicy(crowi, [
        binding('linkClaimant', '*', 'manage'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'none'),
      ]);
      const lowerOverride = await publishRawPolicy(crowi, [
        binding('linkClaimant', '*', 'manage'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'read'),
      ]);
      const strongClaim = await publishPolicy(crowi, [binding('linkClaimant', '*', 'edit'), binding('user', manager._id, 'manage')]);
      const pages = {
        readClaim: await pageUnder(readClaim),
        none: await pageUnder(noneOverride),
        lower: await pageUnder(lowerOverride),
        strong: await pageUnder(strongClaim),
      };
      for (const id of Object.values(pages)) await claimPageFor(crowi, actor._id, id);

      const handle = await queryHandle(actor);
      const claims = (level: 'read' | 'edit') =>
        collectModelAuthorizationSets(handle, level)
          .allowedClaims.map((c) => c.pageId)
          .sort();
      // At `edit`: the read-only claim, the `none` override and the lowered override are all excluded.
      expect(claims('edit')).toEqual([hexOf(pages.strong)]);
      // At `read` the read claim and the strong claim qualify by exact pair. The lowered override is a direct
      // exact-user binding, so its whole policy is already an arm and its pair is redundant; `none` removes it.
      expect(claims('read')).toEqual([hexOf(pages.readClaim), hexOf(pages.strong)].sort());
      const readSets = collectModelAuthorizationSets(handle, 'read');
      expect(readSets.allowedPolicyIds).toContain(hexOf(lowerOverride._id));
      expect(readSets.allowedPolicyIds).not.toContain(hexOf(noneOverride._id));
      // The predicate and the point decisions agree, override included.
      const Page = crowi.model('Page');
      const viewer = await readViewer(crowi, actor._id, 'edit');
      expect((await Page.find(viewer.readFilter).select('_id').lean()).map((r: { _id: Types.ObjectId }) => hexOf(r._id))).toEqual([hexOf(pages.strong)]);
      expect(await point(pages.none, actor, 'read')).toBe('deny-hidden');
    });

    it('promotes a policy arm only when direct discovery itself meets the requested level', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const policy = await publishPolicy(crowi, [binding('role', role, 'read'), binding('linkClaimant', '*', 'edit'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(policy);
      const sibling = await pageUnder(policy);
      await claimPageFor(crowi, actor._id, claimed);

      const handle = await queryHandle(actor);
      // At edit the Role's read is insufficient: the policy earns no whole-policy arm, only the claimed Page's exact pair.
      // (The boot root, granting `everyone: manage`, is a whole-policy arm at every level and is set aside here.)
      const root = await rootPolicyHex();
      const at = (level: 'read' | 'edit') => {
        const sets = collectModelAuthorizationSets(handle, level);
        return { ...sets, allowedPolicyIds: sets.allowedPolicyIds.filter((id) => id !== root) };
      };
      expect(at('edit')).toEqual({ allowedPolicyIds: [], allowedClaims: [{ pageId: hexOf(claimed), policyId: hexOf(policy._id) }] });
      // At read the direct arm covers both Pages, so the exact pair is redundant and omitted.
      expect(at('read')).toEqual({ allowedPolicyIds: [hexOf(policy._id)], allowedClaims: [] });

      expect(await point(claimed, actor, 'edit')).toBe('allow');
      expect(await point(sibling, actor, 'edit')).toBe('deny-forbidden');
      const viewer = await readViewer(crowi, actor._id, 'edit');
      const listed = (await crowi.model('Page').find(viewer.readFilter).select('_id').lean()).map((r: { _id: Types.ObjectId }) => hexOf(r._id));
      expect(listed).toEqual([hexOf(claimed)]);
    });

    it('allows only the claimed page when a sibling shares its claim-only policy', async () => {
      const policy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(policy);
      const sibling = await pageUnder(policy);
      await claimPageFor(crowi, actor._id, claimed);

      expect(await point(claimed, actor)).toBe('allow');
      expect(await point(sibling, actor)).toBe('deny-hidden');
      const handle = await queryHandle(actor);
      const sets = collectModelAuthorizationSets(handle, 'read');
      // The claim-only policy is never an arm of its own: it is reached through the exact pair alone.
      expect(sets.allowedPolicyIds).not.toContain(hexOf(policy._id));
      expect(sets.allowedClaims).toEqual([{ pageId: hexOf(claimed), policyId: hexOf(policy._id) }]);
      const viewer = await readViewer(crowi, actor._id);
      const listed = (await crowi.model('Page').find(viewer.readFilter).select('_id').lean()).map((r: { _id: Types.ObjectId }) => hexOf(r._id));
      expect(listed).toContain(hexOf(claimed));
      expect(listed).not.toContain(hexOf(sibling));
    });

    it('keeps an unclaimed sibling denied when a claim reaches the same policy as an insufficient direct grant', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const policy = await publishPolicy(crowi, [binding('role', role, 'read'), binding('linkClaimant', '*', 'edit'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(policy);
      const sibling = await pageUnder(policy);
      await claimPageFor(crowi, actor._id, claimed);
      expect(await point(claimed, actor, 'edit')).toBe('allow');
      expect(await point(sibling, actor, 'edit')).toBe('deny-forbidden');
    });

    it('resolves a linkClaimant-only policy and applies an exact user none override last', async () => {
      const claimOnly = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(claimOnly);
      await claimPageFor(crowi, actor._id, page);
      // The policy's principal summary has no key for the actor, yet the claim path still reaches it.
      expect(claimOnly.headPrincipals).not.toContain(`user:${hexOf(actor._id)}`);
      expect(await point(page, actor)).toBe('allow');

      const overridden = await publishRawPolicy(crowi, [
        binding('linkClaimant', '*', 'manage'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'none'),
      ]);
      const overriddenPage = await pageUnder(overridden);
      await claimPageFor(crowi, actor._id, overriddenPage);
      expect(await point(overriddenPage, actor)).toBe('deny-hidden');
      const viewer = await readViewer(crowi, actor._id, 'read');
      const listed = (await crowi.model('Page').find(viewer.readFilter).select('_id').lean()).map((r: { _id: Types.ObjectId }) => hexOf(r._id));
      expect(listed).toEqual([hexOf(page)]);
    });
  });

  describe('evidence and restarts', () => {
    it('distinguishes missing explicit undefined null and explicit default values from one native BSON row', async () => {
      const bare = await insertRawPage({ path: '/evidence/bare' });
      const explicit = await insertRawPage({
        path: '/evidence/explicit',
        redirectTo: null,
        status: 'published',
        grant: 1,
        currentRevision: null,
        revision: null,
        collabLifecycleVersion: 0,
        effectiveAccessPolicyId: null,
        accessGeneration: null,
        creator: null,
        grantedUsers: [],
        historyTransition: null,
        accessPolicyTransition: null,
      });

      const bareEvidence = await loadRawPageVersionEvidence(crowi, bare);
      const explicitEvidence = await loadRawPageVersionEvidence(crowi, explicit);
      // Absent properties stay absent: the row was never hydrated, so no schema default filled them.
      for (const field of [
        'redirectTo',
        'status',
        'grant',
        'currentRevision',
        'revision',
        'collabLifecycleVersion',
        'effectiveAccessPolicyId',
        'accessGeneration',
        'creator',
        'grantedUsers',
        'historyTransition',
        'accessPolicyTransition',
      ] as const) {
        expect({ field, present: bareEvidence?.raw[field].present }).toEqual({ field, present: false });
        expect({ field, present: explicitEvidence?.raw[field].present }).toEqual({ field, present: true });
      }
      expect(bareEvidence?.raw.path).toEqual({ present: true, value: '/evidence/bare' });
      // Absent and null fold together for the read decision but not for raw evidence.
      expect(bareEvidence).toMatchObject({
        redirectTo: null,
        status: null,
        grant: null,
        accessGeneration: 0,
        grantedUsers: [],
        collabLifecycleVersion: 0,
        currentRevision: null,
      });
      expect(explicitEvidence).toMatchObject({ redirectTo: null, status: 'published', grant: 1, accessGeneration: 0 });
      expect(await loadRawPageVersionEvidence(crowi, newId())).toBeNull();
      // An unknown status or a malformed creator is refused rather than defaulted.
      const archived = await insertRawPage({ status: 'archived' });
      await expect(loadRawPageVersionEvidence(crowi, archived)).rejects.toMatchObject({ code: 'malformed-page-evidence' });
    });

    it('pins native raw reads and final security rereads to primary without secondary fallback', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      await claimPageFor(crowi, actor._id, page);

      const native = captureNativeCalls(['findOne']);
      await loadRawPageVersionEvidence(crowi, page);
      native.restore();
      const rawRead = native.calls.find((c) => c.collection === 'pages');
      expect((rawRead?.args[1] as { readPreference?: string }).readPreference).toBe('primary');

      const recorded = captureQueries();
      await handleFor(actor, [page]);
      await queryHandle(actor);
      recorded.restore();
      const models = new Set(recorded.records.map((r) => r.model));
      expect([...models].sort()).toEqual([
        'Page',
        'PageAccessGrant',
        'PageAccessPolicy',
        'PageAccessSnapshotManifest',
        'Role',
        'User',
        'UserAuthorizationState',
      ]);
      for (const record of recorded.records)
        expect({ model: record.model, mode: readPreferenceMode(record) }).toEqual({ model: record.model, mode: 'primary' });
    });

    it('restarts the whole batch on each version owner or decision evidence change and never mixes snapshots', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);

      // Decision evidence: the Page is trashed during the first gather; the settled handle reflects the new state only.
      let mutated = false;
      const realRead = policyModule.readCurrentPolicy;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        if (!mutated) {
          mutated = true;
          await collectionOf('pages').updateOne({ _id: page }, { $set: { status: 'deleted' } });
        }
        return result;
      });
      const handle = await handleFor(actor, [page]);
      expect(decideByModel(page, handle, 'read', { lifecycle: 'live' })).toBe('deny-hidden');
      expect(decideByModel(page, handle, 'read', { lifecycle: 'any' })).toBe('allow');
      jest.restoreAllMocks();

      // A version owner that never settles exhausts the three attempts and reports unstable, with no handle.
      let generation = 0;
      jest
        .spyOn(stateModule, 'readUserAuthorizationState')
        .mockImplementation(async (_c, userId) => Object.freeze({ userId, generation: generation++, roleIds: Object.freeze([]), claims: Object.freeze([]) }));
      expect(await resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [page] })).toEqual({ kind: 'unstable', attempts: 3 });
      jest.restoreAllMocks();

      // The request authority is a version owner too: a version bump landing during the verification pass discards
      // the attempt, and the settled handle carries the new version rather than the one the attempt started under.
      let policyReads = 0;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        if (++policyReads === 2) setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
        return result;
      });
      const bumped = await handleFor(actor, [page]);
      expect(policyReads).toBeGreaterThanOrEqual(3);
      expect(describeModelHandle(bumped).authorityVersion).toBe(2);
      jest.restoreAllMocks();

      // An authority that keeps moving never settles.
      let version = 2;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        setRequestAuthorityForTests(crowi, { mode: 'model', version: ++version });
        return result;
      });
      expect(await resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [page] })).toEqual({ kind: 'unstable', attempts: 3 });
    });

    it('reads the Pages after the final policy re-read and restarts when a Page changes during it', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      const other = await makeUser(crowi);

      // The Page becomes someone else's draft while the second (verification) pass is re-reading the policy head.
      let reads = 0;
      const realRead = policyModule.readCurrentPolicy;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        if (++reads === 2) await collectionOf('pages').updateOne({ _id: page }, { $set: { status: 'draft', creator: other._id } });
        return result;
      });
      const handle = await handleFor(actor, [page]);
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(decideByModel(page, handle, 'read', { lifecycle: 'live' })).toBe('deny-hidden');
      expect(decideByModel(page, handle, 'read', { lifecycle: 'any' })).toBe('deny-hidden');
      jest.restoreAllMocks();

      // The same holds for a claimed Page a query snapshot depends on: its pointer moves during the policy re-read.
      const oldPolicy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const newPolicy = await publishRawPolicy(crowi, [binding('linkClaimant', '*', 'manage'), binding('user', manager._id, 'manage')]);
      const claimed = await pageUnder(oldPolicy);
      await claimPageFor(crowi, actor._id, claimed);
      let claimReads = 0;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        if (id.equals(oldPolicy._id) && ++claimReads === 2) {
          await collectionOf('pages').updateOne({ _id: claimed }, { $set: { effectiveAccessPolicyId: newPolicy._id, accessGeneration: 2 } });
        }
        return result;
      });
      const query = await queryHandle(actor);
      expect(collectModelAuthorizationSets(query, 'manage').allowedClaims).toEqual([{ pageId: hexOf(claimed), policyId: hexOf(newPolicy._id) }]);
    });

    it('restarts on full policy head tuple or decision field changes but not when only revision and currentRevision change', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);

      // Only the content pointers move during the gather: no restart, the read still allows.
      let grantReads = 0;
      const realGrants = grantModule.readCurrentPolicyGrants;
      jest.spyOn(grantModule, 'readCurrentPolicyGrants').mockImplementation(async (c, h) => {
        grantReads++;
        await collectionOf('pages').updateOne({ _id: page }, { $set: { revision: newId(), currentRevision: newId() } });
        return realGrants(c, h);
      });
      expect(decideByModel(page, await handleFor(actor, [page]), 'read')).toBe('allow');
      expect(grantReads).toBe(1);
      jest.restoreAllMocks();
      // The swap below is injected into the grant read, which a verified snapshot would skip.
      clearVerifiedBindingsForTests(crowi);

      // A policy head swap during the gather changes the tuple: the attempt restarts against the new head.
      grantReads = 0;
      let swapped = false;
      jest.spyOn(grantModule, 'readCurrentPolicyGrants').mockImplementation(async (c, h) => {
        grantReads++;
        if (!swapped) {
          swapped = true;
          const validation = await validatePageAccessBindings(crowi, [binding('user', manager._id, 'manage')]);
          if (validation.kind !== 'ok') throw new Error('bindings');
          const ref = await createSnapshot(crowi, {
            policyId: head._id,
            policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
            ownerOperationId: newId(),
            expectedHeadRevision: head.headRevision,
            bindings: validation.bindings,
            scope: { kind: 'page', anchorPageId: head.anchorPageId as Types.ObjectId, publisher: 'system' },
            confirmation: { destructive: false },
          });
          if (ref.kind !== 'complete') throw new Error('snapshot');
          expect(await swapHead(crowi, head._id, head.headRevision, ref.ref)).toBe('ok');
        }
        return realGrants(c, h);
      });
      const revoked = await handleFor(actor, [page]);
      expect(decideByModel(page, revoked, 'read')).toBe('deny-hidden');
      expect(grantReads).toBe(2);
    });

    it('denies instead of forming an allow when a head swap revokes access during the captured grant read', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      const realGrants = grantModule.readCurrentPolicyGrants;
      let swapped = false;
      jest.spyOn(grantModule, 'readCurrentPolicyGrants').mockImplementation(async (c, h) => {
        // The grants of the captured (old) head are read AFTER the head already moved on to a revoking snapshot.
        const old = await realGrants(c, h);
        if (!swapped) {
          swapped = true;
          const validation = await validatePageAccessBindings(crowi, [binding('user', manager._id, 'manage')]);
          if (validation.kind !== 'ok') throw new Error('bindings');
          const snapshot = await createSnapshot(crowi, {
            policyId: head._id,
            policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
            ownerOperationId: newId(),
            expectedHeadRevision: head.headRevision,
            bindings: validation.bindings,
            scope: { kind: 'page', anchorPageId: head.anchorPageId as Types.ObjectId, publisher: 'system' },
            confirmation: { destructive: false },
          });
          if (snapshot.kind !== 'complete') throw new Error('snapshot');
          await swapHead(crowi, head._id, head.headRevision, snapshot.ref);
        }
        return old;
      });
      // The stale allow from the old head's grants is never returned: the tuple check discards the attempt and the
      // retry converges on the revoked head.
      expect(await point(page, actor, 'read')).toBe('deny-hidden');
    });

    it('retries after a claimed Page pointer change and adopts only the new policy pair', async () => {
      const oldPolicy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const newPolicy = await publishRawPolicy(crowi, [binding('linkClaimant', '*', 'manage'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(oldPolicy);
      await claimPageFor(crowi, actor._id, page);

      let moved = false;
      const realRead = policyModule.readCurrentPolicy;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation(async (c, id) => {
        const result = await realRead(c, id);
        if (!moved && id.equals(oldPolicy._id)) {
          moved = true;
          await collectionOf('pages').updateOne({ _id: page }, { $set: { effectiveAccessPolicyId: newPolicy._id, accessGeneration: 2 } });
        }
        return result;
      });
      const handle = await queryHandle(actor);
      // Only the pair under the page's CURRENT pointer is adopted; the old pair does not follow.
      expect(collectModelAuthorizationSets(handle, 'manage').allowedClaims).toEqual([{ pageId: hexOf(page), policyId: hexOf(newPolicy._id) }]);
      expect(collectModelAuthorizationSets(handle, 'read').allowedClaims).toEqual([{ pageId: hexOf(page), policyId: hexOf(newPolicy._id) }]);
    });

    it('denies a removed exact claim after accepted state CAS even when relation tombstone materialization fails and leaves a stale present row', async () => {
      const policy = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(policy);
      await claimPageFor(crowi, actor._id, page);
      // Materialize the present relation row, as a healthy relation write would have.
      await collectionOf('pagelinkclaims').insertOne({ pageId: page, userId: actor._id, present: true, actorGeneration: 1, createdAt: new Date() });
      expect(await point(page, actor)).toBe('allow');

      // The claim is removed by the authoritative CAS; the tombstone write never happens, so the stale row remains.
      const state = await readUserAuthorizationState(crowi, actor._id);
      const removed = await compareAndSetClaims(crowi, { userId: actor._id, expectedGeneration: state.generation, next: [] });
      expect(removed.kind).toBe('accepted');
      expect(await collectionOf('pagelinkclaims').findOne({ pageId: page, userId: actor._id })).toMatchObject({ present: true });
      expect(await point(page, actor)).toBe('deny-hidden');
    });

    it('treats an old inactive role id in user authorization state as deny-only', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const page = await pageUnder(await publishPolicy(crowi, [binding('role', role, 'manage')]));
      expect(await point(page, actor, 'manage')).toBe('allow');

      await collectionOf('roles').updateOne({ _id: role }, { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(role)}` } });
      // The actor snapshot and the policy grant both still name the old id; neither contributes anymore.
      expect((await readUserAuthorizationState(crowi, actor._id)).roleIds.map(hexOf)).toEqual([hexOf(role)]);
      expect(await point(page, actor, 'read')).toBe('deny-hidden');
    });

    it('C-4 R-5 の inactive Role grant が evaluator の有効 Role 集合から除かれる既存境界', async () => {
      // The delete's preflight finds no reference; a policy validated while the Role was active is published after it, and
      // the delete then lands. The current head keeps the grant, and the evaluator's active Role set leaves it out.
      const role = await makeRole(crowi);
      const member = await makeUser(crowi);
      const preflight = await preflightRoleDeactivation(crowi, role);
      if (preflight.kind !== 'clear') throw new Error(`expected clear, got ${preflight.kind}`);
      const page = await pageUnder(await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', manager._id, 'manage')]));
      await joinRole(crowi, role, member._id);
      expect(await point(page, member, 'edit')).toBe('allow');

      const operationId = newId();
      expect(await reserveRoleAdminWrite(crowi, { roleId: role, operationId })).toBe('reserved');
      expect(await deactivateRole(crowi, { permit: preflight.permit, operationId })).toEqual({ kind: 'deactivated' });
      expect(await point(page, member, 'read')).toBe('deny-hidden');
      // The manager who does not depend on the Role is unaffected.
      expect(await point(page, manager, 'manage')).toBe('allow');
    });

    it('keeps a role binding added after deactivation preflight deny only for dangling role and manager less inventory recovery', async () => {
      const role = await makeRole(crowi);
      const member = await makeUser(crowi);
      await joinRole(crowi, role, member._id);
      // Take the actor's membership away so the preflight finds nothing blocking.
      await collectionOf('userauthorizationstates').deleteMany({});
      const preflight = await preflightRoleDeactivation(crowi, role);
      if (preflight.kind !== 'clear') throw new Error('expected clear');

      // After the preflight, a binding and a member appear: the window the design accepts.
      const page = await pageUnder(await publishPolicy(crowi, [binding('role', role, 'manage')]));
      await joinRole(crowi, role, member._id);
      expect(await point(page, member, 'manage')).toBe('allow');

      // The delete operation holds the Role's reservation and its tombstone names that operation.
      const operationId = newId();
      expect(await reserveRoleAdminWrite(crowi, { roleId: role, operationId })).toBe('reserved');
      expect(await deactivateRole(crowi, { permit: preflight.permit, operationId })).toEqual({ kind: 'deactivated' });
      expect(await collectionOf('roles').findOne({ _id: role })).toMatchObject({ deactivatedByOperationId: operationId });
      // From then on the late references are deny-only; the row and ids stay for inventory and recovery.
      expect(await point(page, member, 'read')).toBe('deny-hidden');
      expect(await collectionOf('roles').findOne({ _id: role })).toMatchObject({ status: 'inactive' });
    });

    it('fails closed without a partial authority set on sanctioned read and snapshot integrity errors', async () => {
      const healthyHead = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const brokenHead = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const good = await pageUnder(healthyHead);
      const bad = await pageUnder(brokenHead);

      // Same row count, a different level: the stored rows no longer match the manifest's digest.
      await collectionOf('pageaccessgrants').updateOne({ policyId: brokenHead._id, principalType: 'user' }, { $set: { level: 'read' } });
      // Page scope: the Page under the unreadable snapshot is hidden and versionless; its neighbor is unaffected.
      const handle = await handleFor(actor, [good, bad]);
      expect(decideByModel(good, handle, 'read')).toBe('allow');
      expect(decideByModel(bad, handle, 'read')).toBe('deny-hidden');
      expect(describeModelPage(handle, bad)).toEqual({ kind: 'unversioned', code: 'unresolved-policy' });
      // Query scope: an unreadable policy the actor's principals reach refuses the whole query, with the policy id and code.
      const error = await resolveModelAccessContext(crowi, actor._id, { kind: 'query' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AuthorizationUnavailableError);
      expect((error as AuthorizationUnavailableError).codes).toContain('digest-mismatch');
      expect((error as AuthorizationUnavailableError).policyIds).toContain(hexOf(brokenHead._id));
      jest.restoreAllMocks();

      // A driver failure is not swallowed into an empty authority set either.
      jest.spyOn(policyModule, 'readCurrentPolicy').mockRejectedValue(new AuthorizationModelOperationalError('page-access-policy'));
      await expect(resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [good] })).rejects.toBeInstanceOf(AuthorizationModelOperationalError);
      jest.restoreAllMocks();

      // Head with a null revision found by principal discovery refuses the query too.
      await collectionOf('pageaccesspolicies').updateOne({ _id: brokenHead._id }, { $set: { headRevision: null } });
      await expect(resolveModelAccessContext(crowi, actor._id, { kind: 'query' })).rejects.toBeInstanceOf(AuthorizationUnavailableError);
    });
  });

  describe('driver failures', () => {
    it('maps driver failures on the User and Page authorization reads to redacted operational errors on every public path', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      await claimPageFor(crowi, actor._id, await pageUnder(head));
      const snapshot = (await rawRow(page)) as never;
      const probe = () => getPageAuthorizationService(crowi).createCollabAuthorizationProbe()(snapshot, actor._id);
      const pageScope = () => resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [page] });
      const failUsers = (error: Error) => failQueriesOf('User', error);
      const failPages = (error: Error) => failQueriesOf('Page', error);
      const failRawPage = (error: Error) => failNativeCalls('pages', 'findOne', error);

      // Every driver-touching read the authorization service performs on the User and Page collections, reached through its public entrances.
      const table: [
        label: string,
        authority: 'legacy' | 'model',
        inject: (error: Error) => { restore: () => void },
        module: string,
        run: () => Promise<unknown>,
      ][] = [
        ['resolveModelAccessContext page scope, User read', 'model', failUsers, 'user', pageScope],
        ['resolveModelAccessContext page scope, Page read', 'model', failPages, 'page', pageScope],
        [
          'resolveModelAccessContext query scope, claimed Page read',
          'model',
          failPages,
          'page',
          () => resolveModelAccessContext(crowi, actor._id, { kind: 'query' }),
        ],
        ['loadRawPageVersionEvidence, native Page read', 'model', failRawPage, 'page', () => loadRawPageVersionEvidence(crowi, page)],
        ['authorizePageRead, User read', 'model', failUsers, 'user', () => authorizePageRead(crowi, snapshot, actor._id)],
        ['authorizePageRead, Page read', 'model', failPages, 'page', () => authorizePageRead(crowi, snapshot, actor._id)],
        ['readViewer, User read', 'model', failUsers, 'user', () => readViewer(crowi, actor._id)],
        ['collab probe under legacy authority, User read', 'legacy', failUsers, 'user', probe],
        ['collab probe under legacy authority, native Page read', 'legacy', failRawPage, 'page', probe],
        ['collab probe under model authority, User read', 'model', failUsers, 'user', probe],
        ['collab probe under model authority, native Page read', 'model', failRawPage, 'page', probe],
        ['collab probe under model authority, Page read', 'model', failPages, 'page', probe],
      ];
      for (const [label, authority, inject, module, run] of table) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        const injected = newDriverFailure();
        const failure = inject(injected);
        const thrown = await run().catch((e: unknown) => e);
        failure.restore();
        expect({ label, module: (thrown as { module?: string }).module }).toEqual({ label, module });
        expectRedactedOperationalError(thrown, injected);
        // The same call succeeds once the driver is healthy again, so the failure above was the injected read and nothing else.
        await expect(run()).resolves.toBeDefined();
      }
    });
  });

  describe('principal discovery cursor', () => {
    it('the 2049th everyone-readable policy discovered by the principal cursor remains present in the in-budget authorization fragment', async () => {
      const everyone = await everyoneId();
      await collectionOf('pageaccesspolicies').deleteMany({ scopeKey: 'root' });
      const ids = await insertBulkPolicies(2049, [binding('role', everyone, 'read')]);
      const handle = await queryHandle(actor);
      const sets = collectModelAuthorizationSets(handle, 'read');
      expect(sets.allowedPolicyIds).toHaveLength(2049);
      expect(sets.allowedPolicyIds).toEqual(ids.map(hexOf).sort());
      // Two inline chunks: 2048 ids and the 2049th, with nothing dropped and no blanking sentinel.
      const predicate = buildModelReadPredicate(handle, 'read') as unknown as {
        $and: [unknown, unknown, unknown, { $or: { effectiveAccessPolicyId: { $in: unknown[] } }[] }];
      };
      const chunks = predicate.$and[3].$or.map((arm) => arm.effectiveAccessPolicyId.$in.length);
      expect(chunks).toEqual([2048, 1]);
    }, 120000);

    it('buildModelReadPredicate delegates to collectModelReadFilterInputs and the shared leaf builder', async () => {
      const handle = await queryHandle(actor);
      const { actorId, sets } = collectModelReadFilterInputs(handle, 'read');
      expect(sets).toEqual(collectModelAuthorizationSets(handle, 'read'));
      expect(buildModelReadPredicate(handle, 'read')).toEqual(buildModelReadFilterFromSets(actorId, sets));
    });

    it('builds the shared match-nothing filter itself when no policy or claim allows anything', async () => {
      const handle = await queryHandle(actor);
      const { actorId } = collectModelReadFilterInputs(handle, 'read');
      expect(buildModelReadFilterFromSets(actorId, { allowedPolicyIds: [], allowedClaims: [] })).toBe(MATCH_NOTHING);
    });

    it('treats 2048 as an inline chunk size and applies the fragment byte budget only after materialization', async () => {
      const { assertAuthorizationFragmentWithinBudget, AuthorizationQueryTooLargeError, MAX_AUTHORIZATION_QUERY_BSON_BYTES } = await import(
        './page-authorization-read'
      );
      const handle = await queryHandle(actor);
      expect(() => assertAuthorizationFragmentWithinBudget(buildModelReadPredicate(handle, 'read'))).not.toThrow();
      // Chunking never truncates: an oversized fragment is refused as a whole with a typed error.
      const oversized = { $or: [{ note: 'x'.repeat(MAX_AUTHORIZATION_QUERY_BSON_BYTES) }] };
      expect(() => assertAuthorizationFragmentWithinBudget(oversized)).toThrow(AuthorizationQueryTooLargeError);
      expect(new AuthorizationQueryTooLargeError().message).not.toMatch(/[0-9a-f]{24}/);
    });
  });
});

describe('query page access and handle revalidation', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };

  const evidenceOf = async (id: Types.ObjectId) => {
    const evidence = normalizeDecisionPageEvidence((await rawRow(id)) as Record<string, unknown>);
    if (!evidence) throw new Error('fixture evidence');
    return evidence;
  };

  beforeEach(async () => {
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

  describe('describeModelQueryPageAccess', () => {
    it('answers the account level and operation eligibility of a readable row', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', manager._id, 'manage')]);
      const id = await pageUnder(head, { path: '/q/a' });
      const handle = await queryHandle(actor);
      const result = describeModelQueryPageAccess(handle, await evidenceOf(id), '/q/a', 'live');
      expect(result).toMatchObject({ kind: 'ok', accountLevel: 'edit' });
      if (result.kind === 'ok')
        expect(result.eligibility).toEqual({
          readContent: true,
          addComment: true,
          editContent: true,
          revertRevision: true,
          writeAttachments: true,
          changePolicy: true,
        });
    });

    it('lets an exact user binding beat the Role, and treats a level below read as invalid-read', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      const head = await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', actor._id, 'none')]);
      const id = await pageUnder(head);
      expect(describeModelQueryPageAccess(await queryHandle(actor), await evidenceOf(id), '/x', 'live')).toEqual({ kind: 'invalid-read' });
      const lower = await publishPolicy(crowi, [binding('role', role, 'manage'), binding('user', actor._id, 'comment')]);
      const lowered = await pageUnder(lower);
      expect(describeModelQueryPageAccess(await queryHandle(actor), await evidenceOf(lowered), '/x', 'live')).toMatchObject({
        kind: 'ok',
        accountLevel: 'comment',
      });
    });

    it('applies the lifecycle of each operation: trash reads and comments but is not editable; the top page has no own policy change', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'manage')]);
      const trashed = await pageUnder(head, { status: 'deleted' });
      const handle = await queryHandle(actor);
      const result = describeModelQueryPageAccess(handle, await evidenceOf(trashed), '/t', 'any');
      expect(result.kind === 'ok' && result.eligibility).toEqual({
        readContent: true,
        addComment: true,
        editContent: false,
        revertRevision: false,
        writeAttachments: true,
        changePolicy: false,
      });
      const top = await pageUnder(head, { path: '/' });
      const topResult = describeModelQueryPageAccess(handle, await evidenceOf(top), '/', 'live');
      expect(topResult.kind === 'ok' && topResult.eligibility.changePolicy).toBe(false);
      expect(topResult.kind === 'ok' && topResult.eligibility.editContent).toBe(true);
    });

    it('is invalid-read outside the read whitelist, for a stub, a transition marker, an unresolved pointer or a missing policy', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const handle = await queryHandle(actor);
      const ev = async (fields: Record<string, unknown>) => evidenceOf(await pageUnder(head, fields));
      expect(describeModelQueryPageAccess(handle, await ev({ status: 'deleted' }), '/a', 'live')).toEqual({ kind: 'invalid-read' });
      expect(describeModelQueryPageAccess(handle, await ev({ status: 'draft', creator: manager._id }), '/a', 'any')).toEqual({ kind: 'invalid-read' });
      expect(describeModelQueryPageAccess(handle, await ev({ redirectTo: '/elsewhere' }), '/a', 'live')).toEqual({ kind: 'invalid-read' });
      expect(
        describeModelQueryPageAccess(
          handle,
          await ev({ accessPolicyTransition: { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } }),
          '/a',
          'live',
        ),
      ).toEqual({
        kind: 'invalid-read',
      });
      expect(describeModelQueryPageAccess(handle, await ev({ grant: 2, creator: null }), '/a', 'live')).toEqual({ kind: 'invalid-read' });
      expect(describeModelQueryPageAccess(handle, await ev({ effectiveAccessPolicyId: null }), '/a', 'live')).toEqual({ kind: 'invalid-read' });
      expect(describeModelQueryPageAccess(handle, await ev({ effectiveAccessPolicyId: newId() }), '/a', 'live')).toEqual({ kind: 'invalid-read' });
    });

    it('requires a claimed Page to equal the evidence the handle captured for it', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('linkClaimant', '*', 'edit')]);
      const id = await pageUnder(head, { path: '/c' });
      await claimPageFor(crowi, actor._id, id);
      const handle = await queryHandle(actor);
      const captured = await evidenceOf(id);
      expect(describeModelQueryPageAccess(handle, captured, '/c', 'live')).toMatchObject({ kind: 'ok', accountLevel: 'edit' });
      // The same Page read later with another policy generation is not what the handle rests on.
      expect(describeModelQueryPageAccess(handle, { ...captured, accessGeneration: captured.accessGeneration + 1 }, '/c', 'live')).toEqual({
        kind: 'invalid-read',
      });
      // An unclaimed sibling gets only the base level.
      const sibling = await pageUnder(head, { path: '/c2' });
      expect(describeModelQueryPageAccess(handle, await evidenceOf(sibling), '/c2', 'live')).toMatchObject({ kind: 'ok', accountLevel: 'read' });
    });

    it('refuses a page-scoped handle: it describes Pages only through describeModelPage', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      const id = await pageUnder(head);
      const handle = await handleFor(actor, [id]);
      expect(() => describeModelQueryPageAccess(handle, { pageId: id } as never, '/x', 'live')).toThrow();
      expect(describeModelPage(handle, id).kind).toBe('ok');
    });
  });

  describe('revalidateModelQueryHandle', () => {
    it('is current while nothing moved, and moved once the actor, a Role, a claim, a policy head or the authority changes', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const id = await pageUnder(head);
      const handle = await queryHandle(actor);
      expect(await revalidateModelQueryHandle(crowi, handle)).toBe('current');

      const role = await makeRole(crowi);
      await joinRole(crowi, role, actor._id);
      expect(await revalidateModelQueryHandle(crowi, handle)).toBe('moved');

      const claimHandle = await queryHandle(actor);
      await claimPageFor(crowi, actor._id, id);
      expect(await revalidateModelQueryHandle(crowi, claimHandle)).toBe('moved');

      const policyHandle = await queryHandle(actor);
      await publishPolicy(crowi, [binding('role', role, 'edit')]);
      expect(await revalidateModelQueryHandle(crowi, policyHandle)).toBe('moved');

      const authorityHandle = await queryHandle(actor);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
      expect(await revalidateModelQueryHandle(crowi, authorityHandle)).toBe('moved');
    });

    it('is moved for an actor who stopped being active', async () => {
      const handle = await queryHandle(actor);
      await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: 9 } });
      expect(await revalidateModelQueryHandle(crowi, handle)).toBe('moved');
    });

    it('keeps the parity of resolveModelAccessContext: a claimed Page whose policy row is missing is current, and the context still resolves', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
      await pageUnder(head);
      const claimed = await pageUnder(null, { effectiveAccessPolicyId: newId(), accessGeneration: 1 });
      await claimPageFor(crowi, actor._id, claimed);
      const handle = await queryHandle(actor);
      expect(await revalidateModelQueryHandle(crowi, handle)).toBe('current');
      expect(((await readViewer(crowi, actor._id)) as { authority: string }).authority).toBe('model');
    });

    it('keeps the parity for a claimed Page whose policy head is corrupt: current while it stays so, without throwing, and moved once it changes', async () => {
      const anchorId = newId();
      const corrupt = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      const claimed = await pageUnder(corrupt, { _id: anchorId });
      await claimPageFor(crowi, actor._id, claimed);
      await collectionOf('pageaccesspolicies').updateOne({ _id: corrupt._id }, { $set: { scopeKey: `page:${hexOf(newId())}` } });
      const handle = await queryHandle(actor);
      await expect(revalidateModelQueryHandle(crowi, handle)).resolves.toBe('current');
      expect(((await readViewer(crowi, actor._id)) as { authority: string }).authority).toBe('model');
      await expect(resolveModelAccessContext(crowi, actor._id, { kind: 'query' })).resolves.toMatchObject({ kind: 'ok' });

      await collectionOf('pageaccesspolicies').updateOne({ _id: corrupt._id }, { $set: { scopeKey: `page:${hexOf(anchorId)}` } });
      expect(await revalidateModelQueryHandle(crowi, handle)).toBe('moved');
    });

    it('refuses a page-scoped handle', async () => {
      const id = await pageUnder(await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]));
      await expect(revalidateModelQueryHandle(crowi, await handleFor(actor, [id]))).rejects.toThrow();
    });
  });

  describe('verified bindings cache', () => {
    const readablePolicy = async () => publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);

    const unavailableCodes = async (): Promise<readonly string[]> => {
      const thrown = await resolveModelAccessContext(crowi, actor._id, { kind: 'query' }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(AuthorizationUnavailableError);
      return (thrown as AuthorizationUnavailableError).codes;
    };

    it('decides on the new bindings in the first resolution after a policy publishes a new revision', async () => {
      const head = await readablePolicy();
      const page = await pageUnder(head);
      const listed = async () => {
        const viewer = await readViewer(crowi, actor._id);
        return crowi.model('Page').countDocuments({ $and: [{ _id: page }, viewer.readFilter] });
      };
      expect(await listed()).toBe(1);

      // The actor stays among the head's principals, so the policy is still reached and only its bindings changed.
      const validation = await validatePageAccessBindings(crowi, [
        binding('role', await everyoneId(), 'read'),
        binding('user', manager._id, 'manage'),
        binding('user', actor._id, 'none'),
      ]);
      if (validation.kind !== 'ok') throw new Error('bindings');
      const snapshot = await createSnapshot(crowi, {
        policyId: head._id,
        policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
        ownerOperationId: newId(),
        expectedHeadRevision: head.headRevision,
        bindings: validation.bindings,
        scope: { kind: 'page', anchorPageId: head.anchorPageId as Types.ObjectId, publisher: 'system' },
        confirmation: { destructive: false },
      });
      if (snapshot.kind !== 'complete') throw new Error('snapshot');
      expect(await swapHead(crowi, head._id, head.headRevision, snapshot.ref)).toBe('ok');

      expect(await listed()).toBe(0);
    });

    it('never keeps a snapshot that fails verification: every resolution reads it again and refuses', async () => {
      const head = await readablePolicy();
      await collectionOf('pageaccessgrants').updateOne({ policyId: head._id, principalType: 'user' }, { $set: { level: 'read' } });

      for (let attempt = 0; attempt < 2; attempt++) {
        const capture = captureQueries();
        try {
          expect(await unavailableCodes()).toEqual(['digest-mismatch']);
        } finally {
          capture.restore();
        }
        const grantReads = capture.records.filter((r) => r.model === 'PageAccessGrant' && JSON.stringify(r.filter).includes(hexOf(head._id)));
        expect(grantReads).toHaveLength(1);
      }
    });

    it('does not answer from the cache for a head whose principals no longer match the verified snapshot', async () => {
      const head = await readablePolicy();
      await queryHandle(actor);

      await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { headPrincipals: [...head.headPrincipals].reverse() } });

      expect(await unavailableCodes()).toEqual(['principal-mismatch']);
    });
  });
});
