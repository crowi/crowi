import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decodePagePathFromUrl, pagePathToSafeHref } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import { createRegistry } from 'src/migration/registry';
import { readPolicyByScope } from 'src/models/page-access-policy';
import type { AllocatedIdentity, ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { createImportIdSource } from 'src/service/import/plan-allocation';
import { ImportPlanError } from 'src/service/import/plan-file';
import { planImportPeople } from 'src/service/import/target-identities';
import { planImportTarget, recheckImportPlan } from 'src/service/import/target-plan';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import { resolveNearestAnchor } from 'src/service/page-access/anchor-resolver';
import { verifiedHeadDigest } from 'src/service/page-access/cutover-reconcile';
import { loadCutoverSnapshot, setCutoverSnapshotForTests } from 'src/service/page-access/cutover-state';
import { ensureUserHomeAccess } from 'src/service/page-access/user-home-access';
import { clearVerifiedBindingsForTests } from 'src/service/page-access/verified-bindings-cache';
import {
  binding,
  captureNativeCalls,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { fixedIds, ORIGIN, stubProviders, writeMapping } from 'src/test/import-plan-fixtures';
import type { ImportReadWorkerInput } from 'src/test/import-read-context-worker';
import { crowi, MONGO_URI } from 'src/test/setup';

import { baseSpec, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { createImportPlanTargetReader, type ImportPlanTargetReaderContext } from './import-plan-target-repository';

const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..', '..');
const PACKAGES_DIR = path.resolve(API_PACKAGE_DIR, '..');
const WORKER_APP_NAME = 'import-read-worker';

const context: ImportPlanTargetReaderContext = { buildVersion: 'build-1', configuredStorageDriver: 'local', configuredSearchDriver: 'mongo' };
const makeReader = (overrides: Partial<ImportPlanTargetReaderContext> = {}): ImportPlanTargetReader =>
  createImportPlanTargetReader(crowi, { ...context, ...overrides });

const db = () => mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
const raw = (name: string) => db().collection(name);
const rejects = (reason: string, field?: string) => ({ code: 'target-not-ready', reason, ...(field ? { context: { field } } : {}) });

const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
};

/** A wiki installed under the model authority, the only state an import may read as ready. */
async function writeModelActivationRow(): Promise<void> {
  await raw('authorizationactivationstates').replaceOne(
    { _id: 'global' as never },
    {
      _id: 'global' as never,
      arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
      cutover: { mode: 'model', version: 0, changedAt: new Date(), evidence: null },
    },
    { upsert: true },
  );
}

const rootHead = async () => {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
};

const insertRole = async (name: string, fields: Record<string, unknown> = {}): Promise<Types.ObjectId> => {
  const _id = newId();
  await collectionOf('roles').insertOne({
    _id,
    normalizedName: name,
    displayName: name,
    description: '',
    color: null,
    order: 0,
    membership: 'explicit',
    protected: false,
    status: 'active',
    createdAt: new Date(),
    ...fields,
  });
  return _id;
};

beforeAll(async () => {
  await crowi.drainSideEffects();
  await writeModelActivationRow();
  await loadActivationSnapshot(crowi);
  await loadCutoverSnapshot(crowi);
});

describe('import target read-only repository', () => {
  afterEach(async () => {
    await crowi.drainSideEffects();
    await clearCollections('pages');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await clearCollections('userauthorizationstates', 'rolememberships');
    await resetNonRootPolicies();
  });

  describe('readiness (AC-6)', () => {
    const facts = () => makeReader().readTargetFacts([]);

    it('reports the facts of a ready wiki', async () => {
      const root = await rootHead();
      const result = await facts();
      expect(result).toMatchObject({
        buildVersion: 'build-1',
        activation: { mode: 'model', cutoverVersion: 0, evidenceDigest: null, revisionStaging: true, pageMarkerProducers: true, modelAuthority: true },
        root: { policyId: hexOf(root._id), headRevision: root.headRevision, epoch: root.authorizationEpoch, digest: await verifiedHeadDigest(crowi, root) },
        gateEpoch: 0,
        storage: { driverName: 'local' },
        search: { driverName: 'mongo' },
        ancestors: [],
      });
      expect(result.identity).toMatch(/^[0-9a-f]{64}$/);
      expect(result.everyoneId).toMatch(/^[0-9a-f]{24}$/);
    });

    const setCutover = (cutover: Record<string, unknown>) =>
      collectionOf('authorizationactivationstates').updateOne({ _id: 'global' as never }, { $set: { cutover } });
    const digest = 'b'.repeat(64);
    const evidence = (complete: boolean) => ({
      runId: 'a'.repeat(32),
      complete,
      frozenVersion: 2,
      source: { startedAt: new Date('2026-10-01T00:00:00Z'), maxUpdatedAt: null, pageCount: 3, aclDigest: digest },
      target: { policyDigest: digest, claimDigest: digest },
      index: { kind: 'mongo-live', driverName: 'mongo', pluginName: '@crowi/plugin-search-mongo', generation: 'c'.repeat(32) },
      afterIndexZero: complete,
    });

    it('reports the digest of the complete evidence of a wiki that was cut over', async () => {
      await setCutover({ mode: 'model', version: 3, changedAt: new Date(), evidence: evidence(true) });
      try {
        await loadCutoverSnapshot(crowi);
        const { activation } = await facts();
        expect(activation).toMatchObject({ cutoverVersion: 3, evidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
      } finally {
        await writeModelActivationRow();
        await loadCutoverSnapshot(crowi);
      }
    });

    const config = () => raw('configs');
    const installationFilter = { ns: 'import', key: 'installationId' };

    /** Each case breaks the wiki, then puts it back. */
    it.each<[string, string, () => Promise<() => Promise<unknown>>]>([
      [
        'no installation id',
        'identity',
        async () => {
          const row = await config().findOne(installationFilter);
          await config().deleteOne(installationFilter);
          return () => config().insertOne(row as never);
        },
      ],
      [
        'a damaged installation id',
        'identity',
        async () => {
          const row = await config().findOne(installationFilter);
          await config().updateOne(installationFilter, { $set: { value: '"nope"' } });
          return () => config().replaceOne(installationFilter, row as never);
        },
      ],
      [
        'an arm switched off',
        'activation',
        async () => {
          await collectionOf('authorizationactivationstates').updateOne({ _id: 'global' as never }, { $set: { 'arms.model-authority': false } });
          return writeModelActivationRow;
        },
      ],
      [
        'no activation row',
        'activation',
        async () => {
          await collectionOf('authorizationactivationstates').deleteMany({});
          return writeModelActivationRow;
        },
      ],
      [
        'incomplete cutover evidence',
        'activation',
        async () => {
          await setCutover({ mode: 'model', version: 3, changedAt: new Date(), evidence: evidence(false) });
          return writeModelActivationRow;
        },
      ],
      [
        'a legacy authority',
        'activation',
        async () => {
          await collectionOf('authorizationactivationstates').updateOne(
            { _id: 'global' as never },
            { $set: { cutover: { mode: 'legacy', version: 0, changedAt: null, evidence: null } } },
          );
          return writeModelActivationRow;
        },
      ],
      [
        'a snapshot that disagrees with the row',
        'activation',
        async () => {
          setCutoverSnapshotForTests(crowi, { mode: 'legacy', version: 0, changedAt: null, evidence: null });
          return async () => setCutoverSnapshotForTests(crowi, null);
        },
      ],
      [
        'a root policy without a head',
        'root',
        async () => {
          const before = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
          await collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { headRevision: null } });
          return () => collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { headRevision: before?.headRevision } });
        },
      ],
      [
        'a root head whose snapshot manifest is gone',
        'root',
        async () => {
          const root = await rootHead();
          const manifests = collectionOf('pageaccesssnapshotmanifests');
          const row = await manifests.findOne({ policyId: root._id });
          await manifests.deleteOne({ policyId: root._id });
          clearVerifiedBindingsForTests(crowi);
          return () => manifests.insertOne(row as never);
        },
      ],
      [
        'an inactive everyone',
        'everyone',
        async () => {
          await collectionOf('roles').updateOne({ normalizedName: 'everyone' }, { $set: { status: 'inactive' } });
          return () => collectionOf('roles').updateOne({ normalizedName: 'everyone' }, { $set: { status: 'active' } });
        },
      ],
      [
        'a held gate',
        'gate',
        async () => {
          await raw('pointeroperationgates').replaceOne({ _id: 'global' as never }, { epoch: 3, operationId: newId() }, { upsert: true });
          return () => raw('pointeroperationgates').deleteMany({});
        },
      ],
      [
        'a damaged gate',
        'gate',
        async () => {
          await raw('pointeroperationgates').replaceOne({ _id: 'global' as never }, { epoch: 'x', operationId: null }, { upsert: true });
          return () => raw('pointeroperationgates').deleteMany({});
        },
      ],
      [
        'an unfinished operation',
        'pending',
        async () => {
          const { insertedId } = await raw('pagehistoryoperations').insertOne({ operationId: hexOf(newId()), result: null });
          return () => raw('pagehistoryoperations').deleteOne({ _id: insertedId });
        },
      ],
      [
        'a pending blocking migration',
        'migration',
        async () => {
          const gating = createRegistry()
            .byLayer('preflight')
            .find((def) => !def.explicitOnly && def.severity === 'blocking');
          if (!gating) throw new Error('no blocking preflight migration');
          const spy = jest.spyOn(gating, 'isPending').mockResolvedValue(true);
          return async () => spy.mockRestore();
        },
      ],
    ])('stops on %s with the reason %s', async (_name, reason, breakIt) => {
      const restore = await breakIt();
      try {
        await expect(facts()).rejects.toMatchObject(rejects(reason));
      } finally {
        await restore();
      }
    });

    it('refuses a context that was never prepared', () => {
      const unprepared = Object.create(crowi) as typeof crowi;
      unprepared.pluginRegistries = null;
      expect(() => createImportPlanTargetReader(unprepared, context)).toThrow(expect.objectContaining(rejects('auth-registry')));

      const unloaded = Object.create(crowi) as typeof crowi;
      expect(() => createImportPlanTargetReader(unloaded, context)).toThrow(expect.objectContaining(rejects('activation')));
    });

    it('reports any other failure as a read failure without its detail, and lets an abort through', async () => {
      const spy = jest.spyOn(crowi.model('User').collection, 'find').mockImplementation(() => {
        throw new Error('driver detail that must not travel');
      });
      const failure = await makeReader()
        .readPeople([hexOf(newId())], [], [])
        .catch((err: unknown) => err);
      spy.mockRestore();
      expect(failure).toBeInstanceOf(ImportPlanError);
      expect(failure).toMatchObject(rejects('read-failure'));
      expect((failure as Error).message).not.toContain('driver detail');

      const reason = new Error('stopped by the operator');
      const controller = new AbortController();
      controller.abort(reason);
      const reader = makeReader({ signal: controller.signal });
      await expect(reader.readAncestors(['/a'])).rejects.toBe(reason);
      await expect(collect(reader.scanRegion('/a'))).rejects.toBe(reason);
      await expect(reader.checkAllocatedIds([{ kind: 'page', id: hexOf(newId()) }])).rejects.toBe(reason);
    });
  });

  describe('region and ancestors (AC-7)', () => {
    const insert = (fields: Record<string, unknown>) => pageUnder(null, fields);

    it('finds every occupant of the region under any of its forms and nothing beside it', async () => {
      const nfd = '/imported/café'.normalize('NFD');
      const occupants = [
        '/imported',
        '/imported/',
        '/imported/child',
        '/imported/child/grandchild/',
        nfd,
        '/imported/percent%2Fencoded',
        '/trash/imported/gone',
      ];
      for (const at of occupants) await insert({ path: at });
      await insert({ path: '/imported/stub', redirectTo: '/elsewhere' });
      await insert({ path: '/imported/draft', status: 'draft' });
      await insert({ path: '/imported/anchor', accessPolicyTransition: { operationId: newId() } });
      await insert({ path: '/elsewhere/a', authorizationPath: '/imported/authorized' });
      await insert({ path: '/internal/b', creationReceipt: { state: 'prepared', requestedPath: '/imported/pending' } });
      // Where a page was first asked for does not hold the path once it has been published elsewhere.
      await insert({ path: '/moved/away', creationReceipt: { state: 'published', requestedPath: '/imported/moved' } });
      for (const at of ['/', '/imported-old', '/imported-old/x', '/other']) await insert({ path: at });

      const found = await collect(makeReader().scanRegion('/imported'));
      expect(found.map((occupant) => occupant.path).sort()).toEqual(
        [...occupants, '/imported/stub', '/imported/draft', '/imported/anchor', '/elsewhere/a', '/internal/b'].sort(),
      );
      expect(found.find((occupant) => occupant.path === '/internal/b')).toMatchObject({ requestedPath: '/imported/pending', authorizationPath: null });
      expect(found.find((occupant) => occupant.path === '/imported/anchor')?.transitionOwner).toMatch(/^[0-9a-f]{24}$/);
      expect((await collect(makeReader().scanRegion('/imported-missing'))).map((occupant) => occupant.path)).toEqual([]);
    });

    it('reads the ancestors that exist, in path order, with their owned heads', async () => {
      const manager = await makeUser(crowi);
      await crowi.drainSideEffects();
      await clearCollections('pages');
      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(head, { _id: anchorId, path: '/up', revision: newId(), currentRevision: newId() });
      await insert({ path: '/up/mid/' });

      const facts = await makeReader().readAncestors(['/up/mid/leaf', '/up/other']);
      expect(facts.map((fact) => fact.path)).toEqual(['/up', '/up/mid/']);
      expect(facts[0]).toMatchObject({
        accessGeneration: 1,
        effectiveAccessPolicyId: hexOf(head._id),
        ownedPolicy: {
          policyId: hexOf(head._id),
          headRevision: head.headRevision,
          epoch: head.authorizationEpoch,
          digest: await verifiedHeadDigest(crowi, head),
        },
      });
      expect(facts[1]).toMatchObject({ ownedPolicy: null, revision: null, accessGeneration: null });

      await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { headRevision: null } });
      await expect(makeReader().readAncestors(['/up/x'])).rejects.toMatchObject(rejects('ancestor'));
    });

    it.each<[string, Record<string, unknown>]>([
      ['status', { status: 3 }],
      ['pointer', { effectiveAccessPolicyId: 'not-an-id' }],
      ['generation', { accessGeneration: 'many' }],
      ['receipt', { creationReceipt: 'broken' }],
    ])('stops on an ancestor whose stored %s is of the wrong type', async (_name, broken) => {
      await insert({ path: '/broken', ...broken });
      await expect(makeReader().readAncestors(['/broken/child'])).rejects.toMatchObject(rejects('ancestor'));
    });

    it('reads a user page that follows the default with the digest a creation below it is checked against', async () => {
      const { _id: owner } = await makeUser(crowi);
      const { username } = (await collectionOf('users').findOne({ _id: owner })) as unknown as { username: string };
      const root = await rootHead();
      const home = `/user/${username}`;
      await pageUnder(root, { path: home, creator: owner });
      crowi.authorizationInvalidation = { publish: async () => undefined } as never;
      try {
        expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
        const parent = await resolveNearestAnchor(crowi, `${home}/imported`);
        if (parent.kind !== 'ok') throw new Error(parent.kind);
        const { policy, manifestDigest } = parent.anchor;
        const [fact] = await makeReader().readAncestors([home]);
        expect(fact.ownedPolicy).toEqual({
          policyId: hexOf(policy._id),
          headRevision: policy.headRevision,
          epoch: policy.authorizationEpoch,
          digest: manifestDigest,
        });
      } finally {
        crowi.authorizationInvalidation = null;
      }
    });

    it('reads only the named ancestors however many pages sit under them', async () => {
      await raw('pages').insertMany(Array.from({ length: 600 }, (_, index) => ({ path: `/wide/sibling-${index}`, status: 'published' })));
      await insert({ path: '/wide' });
      const capture = captureNativeCalls(['find']);
      try {
        const paths = Array.from({ length: 300 }, (_, index) => `/wide/new-${index}`);
        expect((await makeReader().readAncestors(paths)).map((fact) => fact.path)).toEqual(['/wide']);
      } finally {
        capture.restore();
      }
      const reads = capture.calls.filter((call) => call.collection === 'pages');
      expect(reads.length).toBeGreaterThan(0);
      let examined = 0;
      for (const read of reads) {
        const filter = read.args[0] as { path: { $in: string[] } };
        expect(filter.path.$in.length).toBeLessThanOrEqual(200);
        const explained = await raw('pages').find(filter).explain('executionStats');
        examined += explained.executionStats.totalDocsExamined;
      }
      expect(examined).toBe(1);
    });
  });

  describe('paths, origins, upload and drivers (AC-8)', () => {
    it('refuses paths that are no creatable page', () => {
      const reader = makeReader();
      for (const refused of ['/activate', '/oauth/authorize', '/0123456789abcdef01234567', '/user/A', '/user/a/', '/_api/x', '/a?b']) {
        expect({ path: refused, creatable: reader.isCreatablePath(refused) }).toEqual({ path: refused, creatable: false });
      }
      expect(reader.isCreatablePath('/imported/page')).toBe(true);
      expect(reader.isCreatablePath('/user/a/notes')).toBe(true);
      expect(reader.decodePath('/a+b%20c')).toBe('/a b c');
      expect(reader.decodePath('/a%')).toBeNull();
    });

    describe('origins', () => {
      let env: NodeJS.ProcessEnv;
      let clientUrl: string | undefined;
      let artifact: typeof crowi.artifactDeliveryEnv;
      beforeEach(() => {
        env = { ...crowi.env };
        clientUrl = process.env.CLIENT_URL;
        artifact = crowi.artifactDeliveryEnv;
        delete process.env.CLIENT_URL;
      });
      afterEach(() => {
        crowi.env = env;
        crowi.artifactDeliveryEnv = artifact;
        if (clientUrl === undefined) delete process.env.CLIENT_URL;
        else process.env.CLIENT_URL = clientUrl;
      });

      it('keeps operator, configured and backlink origins apart and takes their union', async () => {
        crowi.env = { ...env, CLIENT_URL: 'https://wiki.example.com:8443/' };
        crowi.artifactDeliveryEnv = { artifactOrigin: 'https://files.example.com', crowiOrigin: null };
        const result = await makeReader().readTargetFacts(['https://Old.example.com:443/', 'http://old.example.com:8080', 'https://old.example.com']);
        expect(result.originInputs).toEqual({
          operator: ['http://old.example.com:8080', 'https://old.example.com'],
          configured: expect.arrayContaining(['https://files.example.com', 'https://wiki.example.com:8443']),
          backlinkOrigins: ['https://wiki.example.com:8443'],
          loopbackInternal: true,
        });
        expect(result.origins).toEqual([...new Set([...result.originInputs.operator, ...result.originInputs.configured])].sort());
      });

      it('takes the upload limit and the configured drivers', async () => {
        crowi.env = { ...env, CROWI_UPLOAD_MAX_BYTES: '1234' };
        const result = await makeReader({ configuredStorageDriver: '', configuredSearchDriver: null }).readTargetFacts([]);
        expect(result.upload.maxBytes).toBe(1234);
        expect(result.upload.allowedMime).toContain('image/png');
        expect([result.storage, result.search]).toEqual([null, null]);
      });

      it.each([
        'ftp://a.example.com',
        'https://user@a.example.com',
        'https://a.example.com/wiki',
        'https://a.example.com?x=1',
        'https://a.example.com#x',
        'nonsense',
      ])('rejects the operator origin %s as a mapping error', async (origin) => {
        await expect(makeReader().readTargetFacts([origin])).rejects.toMatchObject({
          code: 'mapping-invalid',
          reason: 'origin',
          context: { field: 'targetOrigins' },
        });
      });

      it('names only the setting when a configured CLIENT_URL or backlink origin carries a path', async () => {
        for (const apply of [
          () => (crowi.env = { ...env, CLIENT_URL: 'https://secret.example.com/wiki' }),
          () => {
            crowi.env = { ...env, CLIENT_URL: undefined };
            process.env.CLIENT_URL = 'https://secret.example.com/wiki';
          },
        ]) {
          apply();
          const failure = await makeReader()
            .readTargetFacts([])
            .catch((err: unknown) => err);
          expect(failure).toMatchObject(rejects('origin', 'CLIENT_URL'));
          expect(JSON.stringify([failure, (failure as Error).message])).not.toContain('secret.example.com');
        }
      });
    });
  });

  describe('people, roles and allocated ids', () => {
    it('reads the named people and leaves the matching to the database collation', async () => {
      const active = await makeUser(crowi);
      const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const deleted = await makeUser(crowi, { status: crowi.model('User').STATUS_DELETED });
      const user = (await collectionOf('users').findOne({ _id: active._id })) as { username: string; email: string };
      const unknown = hexOf(newId());
      const result = await makeReader().readPeople(
        [active, suspended, deleted].map((person) => hexOf(person._id)).concat(unknown),
        [...Array.from({ length: 250 }, (_, index) => `nobody-${index}`), user.username.toUpperCase()],
        [user.email.toUpperCase(), 'nobody@example.com'],
      );
      expect(result.people.map((person) => person.userId).sort()).toEqual([hexOf(active._id), hexOf(suspended._id)].sort());
      expect(result.ineligibleIds).toEqual([hexOf(deleted._id)]);
      expect(result.usernameConflicts).toEqual([{ value: user.username.toUpperCase(), userIds: [hexOf(active._id)] }]);
      expect(result.emailConflicts).toEqual([{ value: user.email.toUpperCase(), userIds: [hexOf(active._id)] }]);
    });

    it('returns only explicit, active and unowned roles, and the uses of a role with their anchor paths', async () => {
      const usable = await insertRole('usable');
      const inactive = await insertRole('gone', { status: 'inactive' });
      const implicit = await insertRole('all-implicit', { membership: 'implicit-all' });
      const missing = newId();
      const result = await makeReader().readRoles([usable, inactive, implicit, missing].map(hexOf), ['usable', 'free']);
      expect(result.roles.map((role) => role.roleId)).toEqual([hexOf(usable)]);
      expect(result.invalidRoleIds).toEqual([hexOf(inactive), hexOf(implicit)].sort());
      expect(result.occupiedNormalizedNames).toEqual(['usable']);
      expect(makeReader().normalizeRoleCandidate('everyone')).toMatchObject({ reserved: true });

      const userId = newId();
      await collectionOf('userauthorizationstates').insertOne({ userId, roleIds: [usable], generation: 4, createdAt: new Date('2026-01-02T03:04:05.006Z') });
      await collectionOf('rolememberships').insertOne({
        roleId: usable,
        userId,
        present: true,
        actorGeneration: 4,
        createdAt: new Date('2026-01-02T03:04:05.006Z'),
      });
      expect(await makeReader().readActorRoles(hexOf(userId), [hexOf(usable), hexOf(inactive)])).toEqual({
        actor: { generation: 4, roleIds: [hexOf(usable)], createdAt: '2026-01-02T03:04:05.006Z' },
        relations: [
          { roleId: hexOf(usable), value: { present: true, actorGeneration: 4, createdAt: '2026-01-02T03:04:05.006Z' } },
          { roleId: hexOf(inactive), value: null },
        ],
      });

      const anchorId = newId();
      const head = await publishPolicy(crowi, [binding('role', usable, 'read')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(head, { _id: anchorId, path: '/shared' });
      expect(await collect(makeReader().readMappedRoleUses(hexOf(usable)))).toMatchObject([
        { policyId: hexOf(head._id), anchorPageId: hexOf(anchorId), path: '/shared', level: 'read' },
      ]);
    });

    it('keeps the use of a policy whose anchor page was permanently deleted, under the root path', async () => {
      const roleId = await insertRole('orphaned');
      const publishAt = async (at: string) => {
        const anchorId = newId();
        const head = await publishPolicy(crowi, [binding('role', roleId, 'read')], { kind: 'page', anchorPageId: anchorId });
        await pageUnder(head, { _id: anchorId, path: at });
        return { policyId: hexOf(head._id), anchorPageId: hexOf(anchorId), path: at };
      };
      const kept = await publishAt('/kept');
      const removed = await publishAt('/removed');
      await collectionOf('pages').deleteOne({ _id: new Types.ObjectId(removed.anchorPageId) });

      const expected = [kept, { ...removed, path: '/' }].sort((a, b) => a.policyId.localeCompare(b.policyId));
      expect(await collect(makeReader().readMappedRoleUses(hexOf(roleId)))).toMatchObject(expected);
    });

    it('reports exactly the allocated ids that are taken, in input order', async () => {
      const id = () => hexOf(newId());
      const taken = {
        user: id(),
        role: id(),
        page: id(),
        revision: id(),
        attachment: id(),
        audit: id(),
        auditByOperation: id(),
        operation: id(),
        operationByIdentity: id(),
        historyRevision: id(),
        historyPending: id(),
        historyEvent: id(),
        historyRecord: id(),
        entryPending: id(),
        entryEvent: id(),
        creation: id(),
        stageRevision: id(),
        stageReceipt: id(),
      };
      const oid = (value: string) => new Types.ObjectId(value);
      await collectionOf('users').insertOne({ _id: oid(taken.user), username: `alloc-${taken.user}`, email: `${taken.user}@example.com` });
      await insertRole(`alloc-${taken.role}`, { _id: oid(taken.role) });
      await raw('pages').insertMany([
        { _id: oid(taken.page), path: '/alloc/page' },
        { path: '/alloc/pending', pendingHistoryEntry: { operationId: taken.historyPending, entryId: oid(taken.entryPending) } },
        { path: '/alloc/receipt', creationReceipt: { creationId: oid(taken.creation), seedStageId: oid(taken.stageReceipt) } },
      ]);
      await raw('revisions').insertMany([
        { _id: oid(taken.revision), path: '/alloc/page' },
        { path: '/alloc/history', historyOperationId: taken.historyRevision },
        { path: '/alloc/stage', authorizationStage: { id: oid(taken.stageRevision), pageId: newId() } },
      ]);
      await raw('attachments').insertOne({ _id: oid(taken.attachment), filePath: `alloc/${taken.attachment}` });
      await raw('pagehistoryevents').insertOne({ _id: oid(taken.entryEvent), page: newId(), kind: 'page_created', operationId: taken.historyEvent });
      await raw('pagehistoryoperations').insertOne({ operationId: taken.historyRecord, result: {} });
      await collectionOf('authorizationauditevents').insertOne({
        operationId: taken.audit,
        at: new Date(),
        actorId: null,
        kind: 'user.import',
        target: {},
        outcome: 'succeeded',
        detail: '',
      });
      await collectionOf('authorizationoperations').insertMany([
        { _id: oid(taken.auditByOperation), actorKey: 'system', command: 'a', idempotencyKey: '1' },
        { _id: oid(taken.operation), actorKey: 'system', command: 'a', idempotencyKey: '2' },
        { actorKey: 'system', command: 'a', idempotencyKey: 'planned' },
      ]);
      const manager = await makeUser(crowi);
      await crowi.drainSideEffects();
      const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
      const manifest = (await collectionOf('pageaccesssnapshotmanifests').findOne({ policyId: head._id })) as { _id: Types.ObjectId };

      const operation = (value: string, idempotencyKey: string): AllocatedIdentity => ({
        kind: 'operation',
        id: value,
        actorKey: 'system',
        command: 'a',
        idempotencyKey,
      });
      const hits: AllocatedIdentity[] = [
        { kind: 'stage', id: taken.stageReceipt },
        { kind: 'user', id: taken.user },
        { kind: 'role', id: taken.role },
        { kind: 'page', id: taken.page },
        { kind: 'revision', id: taken.revision },
        { kind: 'attachment', id: taken.attachment },
        { kind: 'policy', id: hexOf(head._id) },
        { kind: 'manifest', id: hexOf(manifest._id), policyId: id(), policyRevision: id() },
        { kind: 'manifest', id: id(), policyId: hexOf(head._id), policyRevision: head.headRevision as string },
        { kind: 'audit-operation', id: taken.audit },
        { kind: 'audit-operation', id: taken.auditByOperation },
        operation(taken.operation, 'other'),
        operation(id(), 'planned'),
        operation(taken.audit, 'other'),
        { kind: 'history-operation', id: taken.historyRevision },
        { kind: 'history-operation', id: taken.historyPending },
        { kind: 'history-operation', id: taken.historyEvent },
        { kind: 'history-operation', id: taken.historyRecord },
        { kind: 'history-entry', id: taken.entryPending },
        { kind: 'history-entry', id: taken.entryEvent },
        { kind: 'creation', id: taken.creation },
        { kind: 'stage', id: taken.stageRevision },
      ];
      const free: AllocatedIdentity[] = [
        ...(
          ['user', 'role', 'page', 'revision', 'attachment', 'policy', 'audit-operation', 'history-operation', 'history-entry', 'creation', 'stage'] as const
        ).map((kind) => ({ kind, id: id() })),
        { kind: 'manifest', id: id(), policyId: id(), policyRevision: id() },
        operation(id(), 'free'),
      ];
      try {
        const interleaved = hits.flatMap((hit, index) => (free[index] ? [free[index], hit] : [hit]));
        expect(await makeReader().checkAllocatedIds(interleaved)).toEqual(hits);
      } finally {
        await collectionOf('users').deleteOne({ _id: oid(taken.user) });
        await Promise.all(
          ['revisions', 'attachments', 'pagehistoryevents', 'pagehistoryoperations', 'authorizationauditevents', 'authorizationoperations'].map((name) =>
            raw(name).deleteMany({}),
          ),
        );
      }
    });
  });

  describe('the planner over the real reader and database (AC-26)', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'import-plan-db-'));
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('fits a Japanese path of 1024 bytes into the unique index and round-trips it through a URL', async () => {
      const segment = 'あ'.repeat(85);
      const long = `/imported/${[segment, segment, segment].join('/')}/${'あ'.repeat(82)}`;
      const target = long + 'a'.repeat(1024 - Buffer.byteLength(long));
      expect(Buffer.byteLength(target)).toBe(1024);
      await crowi.model('Page').init();
      await raw('pages').insertOne({ path: target });
      await expect(raw('pages').insertOne({ path: target })).rejects.toMatchObject({ code: 11000 });
      const reader = makeReader();
      expect(decodePagePathFromUrl(pagePathToSafeHref(target, null))).toBe(target);
      expect(reader.decodePath(target)).toBe(target);
      expect(reader.isCreatablePath(target)).toBe(true);
    });

    it('falls back for a username the database compares equal to an existing one, and stops on a taken placeholder email', async () => {
      // The Kelvin sign: equal to "k" only to the collation of the database.
      await collectionOf('users').insertOne({ username: '\u212Aate', email: `kate-${hexOf(newId())}@example.com`, status: 2 });
      const origin = {
        source: { kind: 'fixture', instance: 'i', dataset: 'd', adapter: { name: 'a', version: '1' }, contractVersion: '1.0' as const },
        sourceIdentityDigest: 'a'.repeat(64),
        migrationIdentity: 'b'.repeat(64),
      };
      const input = {
        ...origin,
        people: [{ ref: 'person/kate' as const, displayName: 'kate', username: 'kate' }],
        mappings: [],
        missingAuthorHelper: false,
      };
      const first = await planImportPeople(input, makeReader(), createImportIdSource());
      const second = await planImportPeople(input, makeReader(), createImportIdSource());
      if (first.kind !== 'complete' || second.kind !== 'complete') throw new Error('expected a plan');
      const [entry] = first.value;
      if (entry.step.kind !== 'person.create') throw new Error('expected a new person');
      expect(entry).toMatchObject({ reason: 'collision' });
      expect(entry.step.username).toBe(`import-${entry.step.userId}`);
      expect(second.value[0].step).toMatchObject({ userId: entry.step.userId });

      await collectionOf('users').insertOne({ username: `holder-${hexOf(newId())}`, email: entry.syntheticEmail, status: 2 });
      expect(await planImportPeople(input, makeReader(), createImportIdSource())).toMatchObject({
        kind: 'issues',
        issues: [{ code: 'identity-taken', refs: ['person/kate'] }],
      });
      await collectionOf('users').deleteMany({ username: { $in: ['\u212Aate'] } });
      await collectionOf('users').deleteMany({ email: entry.syntheticEmail });
    });

    it('stops planning and re-checking on a planned audit operation id that an authorization operation already holds', async () => {
      const bundleDir = path.join(dir, 'bundle');
      const { bundleDigest } = await sealSpec(bundleDir, baseSpec());
      const mappingFile = await writeMapping(dir, bundleDigest, { targetOrigins: [ORIGIN] });
      const run = () => planImportTarget({ bundleDir, mappingFile, target: makeReader() }, stubProviders(), { ids: fixedIds() });
      const first = await run();
      if (first.kind !== 'ready') throw new Error(`${first.kind}: ${JSON.stringify('report' in first ? first.report.issues : first)}`);
      const person = first.plan.people.find((entry) => entry.step.kind === 'person.create');
      const auditOperationId = (person?.step as { auditOperationId: string }).auditOperationId;
      await collectionOf('authorizationoperations').insertOne({
        _id: new Types.ObjectId(auditOperationId),
        actorKey: 'system',
        command: 'a',
        idempotencyKey: 'x',
      });
      try {
        const again = await run();
        expect(again).toMatchObject({ kind: 'decisions-missing', report: { issues: [{ code: 'identity-taken', targetIds: [auditOperationId] }] } });
        const recheck = await recheckImportPlan({
          bundleDir,
          plan: first.plan,
          expectedDigest: first.report.planDigest as string,
          target: makeReader(),
          providers: stubProviders(),
        });
        expect(recheck).toMatchObject({ kind: 'changed' });
        expect(recheck.kind === 'changed' && recheck.report.issues.map((issue) => issue.code)).toEqual(['identity-taken']);
      } finally {
        await collectionOf('authorizationoperations').deleteMany({ idempotencyKey: 'x' });
      }
    });
  });

  describe('a fresh process (AC-6, AC-24)', () => {
    let projects: string;
    beforeAll(async () => {
      projects = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-project-'));
    });
    afterAll(() => rm(projects, { recursive: true, force: true }));

    const FIXTURE_PLUGIN = `
      const state = (globalThis.__importFixture = { importerReads: 0, check: 0, read: 0, refused: 0 });
      const refused = () => { state.refused += 1; };
      module.exports = { default: {
        name: 'crowi-plugin-import-fixture', version: '0.0.0',
        registerAuth(registry, ctx) {
          try { ctx.model('Page'); } catch { refused(); }
          ctx.setConfig('key', 'value').catch(refused);
          ctx.pageMetadata.set('0123456789abcdef01234567', {}).catch(refused);
          registry.register('fixture', { type: 'oauth2' });
        },
        get importer() {
          state.importerReads += 1;
          return { check: () => { state.check += 1; }, read: () => { state.read += 1; } };
        },
      } };`;
    const BROKEN_PLUGIN = `
      module.exports = { default: {
        name: 'crowi-plugin-import-broken', version: '0.0.0',
        registerAuth() { throw new Error('secret plugin detail'); },
      } };`;

    async function makeProject(name: string, plugins: Record<string, string>): Promise<string> {
      const dir = path.join(projects, name);
      const modules = path.join(dir, 'node_modules');
      await mkdir(path.join(modules, '@crowi'), { recursive: true });
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }));
      await writeFile(
        path.join(dir, 'crowi.config.json'),
        JSON.stringify({ plugins: ['@crowi/plugin-discord', ...Object.keys(plugins)], storage: { driver: 'local' }, search: { driver: 'mongo' } }),
      );
      for (const plugin of ['plugin-discord', 'plugin-storage-local', 'plugin-search-mongo', 'plugin-mail-smtp']) {
        await symlink(path.join(PACKAGES_DIR, plugin), path.join(modules, '@crowi', plugin), 'dir');
      }
      for (const [plugin, source] of Object.entries(plugins)) {
        await mkdir(path.join(modules, plugin));
        await writeFile(path.join(modules, plugin, 'package.json'), JSON.stringify({ name: plugin, main: 'index.js' }));
        await writeFile(path.join(modules, plugin, 'index.js'), source);
      }
      return dir;
    }

    function runWorker(input: ImportReadWorkerInput): Promise<Record<string, unknown>> {
      const uri = `${MONGO_URI}${MONGO_URI.includes('?') ? '&' : '?'}appName=${WORKER_APP_NAME}`;
      const env: NodeJS.ProcessEnv = { ...process.env, MONGO_URI: uri, CLIENT_URL: 'http://localhost:13001', CROWI_IMPORT_WORKER_INPUT: JSON.stringify(input) };
      delete env.REDIS_URL;
      delete env.DEBUG;
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', require.resolve('tsx'), path.join('src', 'test', 'import-read-context-worker.ts')], {
          cwd: API_PACKAGE_DIR,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
        child.once('error', reject);
        child.once('close', (code) => {
          const report = stdout.split('\n').find((line) => line.startsWith('@@report '));
          if (code !== 0 || !report) reject(new Error(`import read worker exited with ${code}: ${stderr || stdout}`));
          else resolve(JSON.parse(report.slice('@@report '.length)));
        });
      });
    }

    const emptyInput = (projectDir: string): ImportReadWorkerInput => ({
      projectDir,
      prefix: '/imported',
      ancestorPaths: [],
      userIds: [hexOf(newId())],
      usernames: [],
      emails: [],
      roleIds: [hexOf(newId())],
      roleNames: [],
      allocated: [],
    });

    /** Every collection, its indexes and its documents. */
    async function inventory(): Promise<Record<string, { indexes: unknown[]; documents: string }>> {
      const out: Record<string, { indexes: unknown[]; documents: string }> = {};
      const names = (await db().listCollections().toArray()).map((entry) => entry.name).filter((name) => !name.startsWith('system.'));
      for (const name of names.sort()) {
        const documents = await raw(name).find({}).sort({ _id: 1 }).toArray();
        out[name] = {
          indexes: await raw(name).indexes(),
          documents: createHash('sha256').update(mongoose.mongo.BSON.EJSON.stringify(documents)).digest('hex'),
        };
      }
      return out;
    }

    const isWrite = (entry: { op: string; command?: Record<string, unknown> }): boolean => {
      if (['insert', 'update', 'remove'].includes(entry.op)) return true;
      const command = entry.command ?? {};
      if (['create', 'createIndexes', 'drop', 'dropIndexes', 'findAndModify', 'renameCollection'].some((key) => key in command)) return true;
      return Array.isArray(command.pipeline) && command.pipeline.some((stage: Record<string, unknown>) => '$out' in stage || '$merge' in stage);
    };

    it('prepares and reads without one write, index, collection, connection or event', async () => {
      const discordRole = await insertRole('discord-owned');
      const plainRole = await insertRole('plain');
      await raw('roleexternalkeys').insertOne({ provider: 'discord', externalId: '123456789012345678', roleId: discordRole });
      const member = await makeUser(crowi);
      await crowi.drainSideEffects();
      await clearCollections('pages');
      const root = await rootHead();
      const anchorId = newId();
      const owned = await publishPolicy(crowi, [binding('role', discordRole, 'read')], { kind: 'page', anchorPageId: anchorId });
      await pageUnder(owned, { _id: anchorId, path: '/top', collabLifecycleVersion: 0 });
      await crowi.drainSideEffects();
      const takenId = await pageUnder(root, { path: '/imported/taken', collabLifecycleVersion: 0 });
      // The server boot built the import run collection; a preparation that compiles the model must not rebuild it.
      await raw('importRuns')
        .drop()
        .catch(() => undefined);
      const before = await inventory();
      expect(Object.keys(before)).not.toContain('importRuns');

      const projectDir = await makeProject('ready', { 'crowi-plugin-import-fixture': FIXTURE_PLUGIN });
      await db().command({ profile: 2 });
      let report: Record<string, unknown>;
      let profiled: { op: string; command?: Record<string, unknown> }[];
      try {
        report = await runWorker({
          ...emptyInput(projectDir),
          ancestorPaths: ['/top/new'],
          userIds: [hexOf(member._id)],
          usernames: ['nobody'],
          emails: ['nobody@example.com'],
          roleIds: [hexOf(discordRole), hexOf(plainRole)],
          roleNames: ['plain'],
          allocated: [
            { kind: 'page', id: hexOf(newId()) },
            { kind: 'policy', id: hexOf(root._id) },
            { kind: 'revision', id: hexOf(newId()) },
            { kind: 'history-operation', id: hexOf(newId()) },
            { kind: 'manifest', id: hexOf(newId()), policyId: hexOf(newId()), policyRevision: hexOf(newId()) },
            { kind: 'operation', id: hexOf(newId()), actorKey: 'system', command: 'a', idempotencyKey: 'free' },
          ],
        });
      } finally {
        await db().command({ profile: 0 });
        profiled = (await raw('system.profile').find({ appName: WORKER_APP_NAME }).toArray()) as never;
      }

      expect(report).toMatchObject({
        modelsBefore: [],
        auth: [
          { driverName: 'discord', plugin: '@crowi/plugin-discord' },
          { driverName: 'fixture', plugin: 'crowi-plugin-import-fixture' },
        ],
        syncing: ['discord'],
        facts: { storage: { driverName: 'local' }, search: { driverName: 'mongo' }, buildVersion: 'worker-build' },
        region: ['/imported/taken'],
        ancestors: ['/top'],
        people: [hexOf(member._id)],
        roles: [hexOf(plainRole)],
        invalidRoleIds: [hexOf(discordRole)],
        taken: ['policy'],
        uses: [{ policyId: hexOf(owned._id), anchorPageId: hexOf(anchorId), path: '/top', level: 'read' }],
        fixture: { importerReads: 0, check: 0, read: 0, refused: 3 },
        outbound: [],
        events: ['Config:import-worker-probe'],
      });
      expect(profiled.length).toBeGreaterThan(0);
      expect(profiled.filter(isWrite)).toEqual([]);
      expect(await inventory()).toEqual(before);
      const reader = await crowi.model('User').findById(member._id);
      const read = await crowi.model('Page').findPage('/imported/taken', reader);
      expect(String(read?._id)).toBe(hexOf(takenId));

      await raw('roleexternalkeys').deleteMany({});
    });

    it('stops a born-model wiki holding legacy pages before reading it', async () => {
      await clearCollections('pages');
      await pageUnder(null, { path: '/legacy' });
      const projectDir = await makeProject('legacy', {});
      await expect(runWorker(emptyInput(projectDir))).resolves.toEqual({
        error: { code: 'target-not-ready', reason: 'activation', message: 'import plan: target-not-ready (activation)' },
        connected: false,
      });
    });

    it('stops on a plugin that cannot register, without its message', async () => {
      const projectDir = await makeProject('broken', { 'crowi-plugin-import-broken': BROKEN_PLUGIN });
      await expect(runWorker(emptyInput(projectDir))).resolves.toEqual({
        error: { code: 'target-not-ready', reason: 'auth-registry', message: 'import plan: target-not-ready (auth-registry)' },
        connected: false,
      });
    });
  });
});
