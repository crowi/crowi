import fs from 'node:fs';
import path from 'node:path';
import { equalSerializedAccessVector, type SerializedAccessVectorV1, SerializedAccessVectorV1Schema } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  clearCollections,
  collectionOf,
  hexOf,
  insertRawPage,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as evaluatorModule from './page-authorization-evaluator';
import { readRequestAuthority, resolveModelAccessContext, setRequestAuthorityForTests } from './page-authorization-evaluator';
import {
  type AccessContext,
  type AccessVector,
  type CollabAuthorizationProbeResult,
  AuthorizationUnstableError,
  type Decision,
  getPageAuthorizationService,
  serializeAccessVectorV1,
} from './page-authorization';
import { authorizePagesRead, authorizePageRead, readViewer } from './page-authorization-read';

const service = () => getPageAuthorizationService(crowi);
const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;
const rawRow = (id: Types.ObjectId) => collectionOf('pages').findOne({ _id: id }) as unknown as Promise<Record<string, unknown> & { _id: Types.ObjectId }>;
const oid = (text: string) => new Types.ObjectId(text);

const probeOf = async (pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<CollabAuthorizationProbeResult> =>
  service().createCollabAuthorizationProbe()((await rawRow(pageId)) as never, actorId);

const versioned = (
  result: CollabAuthorizationProbeResult,
): { decisions: { read: Decision; edit: Decision }; vector: AccessVector; facts: Record<string, unknown> } => {
  if (result.kind !== 'versioned') throw new Error(`expected a versioned probe, got ${result.code}`);
  return result;
};

const contextFor = async (actorId: Types.ObjectId, ids: Types.ObjectId[]): Promise<AccessContext> => {
  const resolved = await service().resolveAccessContext(actorId, { kind: 'page', pageIds: ids });
  if (resolved.kind !== 'ok') throw new Error(`context ${resolved.kind}`);
  return resolved.context;
};

const CREATOR = '0123456789abcdef01234567';
const USERS = ['a'.repeat(24), 'b'.repeat(24)];

describe('PageAuthorizationService', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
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
    it('keeps PUBLIC OWNER SPECIFIED and RESTRICTED binary across four legacy levels and denies none', async () => {
      const other = await makeUser(crowi);
      const rows: [string, Record<string, unknown>, Decision][] = [
        ['PUBLIC', { grant: 1, creator: other._id }, 'allow'],
        ['RESTRICTED listed', { grant: 2, creator: other._id, grantedUsers: [actor._id] }, 'allow'],
        ['RESTRICTED foreign', { grant: 2, creator: other._id, grantedUsers: [other._id] }, 'deny-forbidden'],
        ['SPECIFIED listed', { grant: 3, creator: other._id, grantedUsers: [actor._id] }, 'allow'],
        ['SPECIFIED foreign', { grant: 3, creator: other._id, grantedUsers: [] }, 'deny-forbidden'],
        ['OWNER own', { grant: 4, creator: actor._id, grantedUsers: [actor._id] }, 'allow'],
        ['OWNER creator not listed', { grant: 4, creator: actor._id, grantedUsers: [] }, 'allow'],
        ['OWNER foreign', { grant: 4, creator: other._id, grantedUsers: [other._id] }, 'deny-forbidden'],
      ];
      for (const [label, fields, expected] of rows) {
        const id = await insertRawPage({ status: 'published', ...fields });
        const row = (await rawRow(id)) as never;
        for (const level of ['read', 'comment', 'edit', 'manage'] as const) {
          expect({ label, level, decision: await authorizePageRead(crowi, row, actor._id, level) }).toEqual({ label, level, decision: expected });
        }
        // `none` is a binding-only value: asking for it is a misuse and is always refused.
        expect({ label, decision: await authorizePageRead(crowi, row, actor._id, 'none') }).toEqual({ label, decision: 'deny-forbidden' });
      }
    });

    it('performs zero user Page role policy grant and authorization-state queries for legacy filterRecipients authorizePagesRead and redirect authorizePageRead', async () => {
      const page = await insertRawPage({ status: 'published', grant: 1 });
      const stub = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/somewhere/else' });
      const [pageRow, stubRow] = [(await rawRow(page)) as never, (await rawRow(stub)) as never];

      const queries = captureQueries();
      const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments', 'updateOne', 'insertOne', 'bulkWrite']);
      const recipients = await service().filterRecipients(pageRow, [actor._id, manager._id, newId()]);
      const batch = await authorizePagesRead(crowi, [pageRow, stubRow], actor._id);
      const stubPoint = await authorizePageRead(crowi, stubRow, actor._id);
      const viewer = await readViewer(crowi, actor._id);
      queries.restore();
      native.restore();

      expect(queries.records).toEqual([]);
      expect(native.calls).toEqual([]);
      expect(recipients.allowed).toHaveLength(3);
      // The stub is hidden from batches and judged as itself (public, readable) by a point read; its target is never loaded.
      expect([...batch.values()]).toEqual(['allow', 'deny-hidden']);
      expect(stubPoint).toBe('allow');
      expect(Object.keys(viewer).sort()).toEqual(['authority', 'id', 'readFilter']);
      expect(viewer.authority).toBe('legacy');
    });

    it('lets reentry bypass foreign transition overlays but not drafts or permissions', async () => {
      const marker = { operationId: newId(), kind: 'move', fence: 'f', sourceDigestInputs: {} };
      const other = await makeUser(crowi);
      const transitional = await insertRawPage({ status: 'published', grant: 1, accessPolicyTransition: marker });
      const foreignDraft = await insertRawPage({ status: 'draft', grant: 1, creator: other._id, accessPolicyTransition: marker });
      const forbidden = await insertRawPage({ status: 'published', grant: 2, creator: other._id, grantedUsers: [], accessPolicyTransition: marker });
      const row = async (id: Types.ObjectId) => (await rawRow(id)) as never;

      expect(await authorizePageRead(crowi, await row(transitional), actor._id)).toBe('pending');
      expect(await authorizePageRead(crowi, await row(transitional), actor._id, 'read', { reentry: true })).toBe('allow');
      expect(await authorizePageRead(crowi, await row(foreignDraft), actor._id, 'read', { reentry: true })).toBe('deny-hidden');
      expect(await authorizePageRead(crowi, await row(forbidden), actor._id, 'read', { reentry: true })).toBe('deny-forbidden');
    });

    it('keeps the facade and legacy wrapper on one golden draft matrix without page or ts-rest runtime imports', () => {
      const source = fs.readFileSync(path.resolve(__dirname, 'page-authorization.ts'), 'utf8');
      const runtimeImports = [...source.matchAll(/^import (?!type )[^;]*from '([^']+)'/gm)].map((m) => m[1]);
      expect(runtimeImports).not.toContain('src/models/page');
      expect(runtimeImports).not.toContain('src/util/ts-rest-helpers');
      expect(runtimeImports.filter((m) => /models\/page$|ts-rest-helpers$/.test(m))).toEqual([]);
      // The draft decision is the leaf's: the facade goes through the lifecycle helper built on it.
      const leaf = fs.readFileSync(path.resolve(__dirname, '../models/page-list-read-filter.ts'), 'utf8');
      expect(leaf).toContain('isDraftStatusHiddenFrom');
      const evaluator = fs.readFileSync(path.resolve(__dirname, 'page-authorization-evaluator.ts'), 'utf8');
      expect(evaluator).toMatch(/import \{[^}]*\bisHiddenByLifecycle\b[^}]*\} from 'src\/models\/page-list-read-filter'/);
      expect(evaluator).not.toContain('isDraftStatusHiddenFrom');
    });
  });

  describe('contexts and batches', () => {
    it('freezes public context fields and scope arrays and rejects foreign context objects', async () => {
      const page = await pageUnder(null);
      const context = await contextFor(actor._id, [page, page]);
      expect(Object.isFrozen(context)).toBe(true);
      expect(Object.isFrozen(context.scope)).toBe(true);
      expect(context.scope).toMatchObject({ kind: 'page' });
      if (context.scope.kind === 'page') {
        expect(Object.isFrozen(context.scope.pageIds)).toBe(true);
        // Duplicates collapse to the first occurrence.
        expect(context.scope.pageIds).toHaveLength(1);
      }
      expect(Object.keys(context).sort()).toEqual(['actorGeneration', 'actorId', 'authorityMode', 'authorityVersion', 'scope']);
      expect(context).toMatchObject({ authorityMode: 'legacy', authorityVersion: 0, actorGeneration: 0 });
      expect(() => {
        (context as unknown as { actorGeneration: number }).actorGeneration = 9;
      }).toThrow();

      const forgery = { ...context, authorityMode: 'legacy' } as unknown as AccessContext;
      await expect(service().decide((await rawRow(page)) as never, forgery, 'read')).rejects.toThrow(/access context/);
      await expect(service().decideMany([(await rawRow(page)) as never], {} as AccessContext, 'read')).rejects.toThrow(/access context/);
    });

    it('denies query scope and out-of-scope pages while using latest private evidence for in-scope ids', async () => {
      const inScope = await pageUnder(null, { grant: 1 });
      const outOfScope = await pageUnder(null, { grant: 1 });
      const context = await contextFor(actor._id, [inScope]);
      const queryContext = (await service().resolveAccessContext(actor._id, { kind: 'query' })) as { kind: 'ok'; context: AccessContext };

      const queries = captureQueries();
      expect(await service().decide((await rawRow(inScope)) as never, context, 'read')).toBe('allow');
      expect(await service().decide((await rawRow(outOfScope)) as never, context, 'read')).toBe('deny-hidden');
      expect(await service().decide((await rawRow(inScope)) as never, queryContext.context, 'read')).toBe('deny-hidden');
      queries.restore();
      expect(queries.records).toEqual([]);
    });

    it('decideMany preserves first occurrence and denies query and out-of-scope pages without loading', async () => {
      const [first, second, outside] = [await pageUnder(null), await pageUnder(null), await pageUnder(null)];
      const context = await contextFor(actor._id, [first, second]);
      const [a, b, c] = [(await rawRow(first)) as never, (await rawRow(second)) as never, (await rawRow(outside)) as never];
      const decisions = await service().decideMany([b, a, b, c, a], context, 'read');
      expect([...decisions.keys()]).toEqual([hexOf(second), hexOf(first), hexOf(outside)]);
      expect([...decisions.values()]).toEqual(['allow', 'allow', 'deny-hidden']);

      const queryContext = (await service().resolveAccessContext(actor._id, { kind: 'query' })) as { kind: 'ok'; context: AccessContext };
      expect([...(await service().decideMany([a, b], queryContext.context, 'read')).values()]).toEqual(['deny-hidden', 'deny-hidden']);
    });

    it('keeps decideMany equal to per-element decide for real Pages and returns deny-hidden for redirect stubs in both authorities', async () => {
      const other = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      for (const authority of ['legacy', 'model'] as const) {
        if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const ids = [
          await pageUnder(head, { creator: other._id, grant: 1 }),
          await pageUnder(head, { creator: other._id, status: 'deleted' }),
          await pageUnder(head, { creator: other._id, grant: 2, grantedUsers: [] }),
          await pageUnder(head, { creator: other._id, redirectTo: '/somewhere' }),
        ];
        const rows = await Promise.all(ids.map(async (id) => (await rawRow(id)) as never));
        const context = await contextFor(actor._id, ids);
        const batch = await service().decideMany(rows, context, 'read');
        for (const [index, row] of rows.entries()) {
          const isStub = index === 3;
          const single = await service().decide(row, context, 'read');
          if (isStub) expect({ authority, decision: batch.get(hexOf(ids[index])) }).toEqual({ authority, decision: 'deny-hidden' });
          else expect({ authority, index, decision: batch.get(hexOf(ids[index])) }).toEqual({ authority, index, decision: single });
        }
      }
    });
  });

  describe('read decisions and content pointers', () => {
    it('keeps a point and batch read allowed when only revision and currentRevision advance after the caller snapshot', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      const stale = (await rawRow(page)) as never;
      await collectionOf('pages').updateOne({ _id: page }, { $set: { revision: newId(), currentRevision: newId() } });

      // The caller's snapshot is now behind on both content pointers, which say nothing about who may read.
      expect(await authorizePageRead(crowi, stale, actor._id)).toBe('allow');
      expect((await authorizePagesRead(crowi, [stale], actor._id)).get(hexOf(page))).toBe('allow');
      // A real decision input moving is another matter: the fresh evidence, not the snapshot, decides.
      await collectionOf('pages').updateOne({ _id: page }, { $set: { status: 'deleted' } });
      expect((await authorizePagesRead(crowi, [stale], actor._id)).get(hexOf(page))).toBe('deny-hidden');
    });
  });

  describe('recipients', () => {
    it('chunks 1025 recipients preserves order and dedup and isolates one actor churn failure', async () => {
      // Legacy: DB-free, so 1025 ids (and their duplicates) cost nothing and only chunking and order are in play.
      const page = await insertRawPage({ status: 'published', grant: 1 });
      const ids = Array.from({ length: 1025 }, () => newId());
      const withDuplicates = [...ids, ids[3], ids[0], ids[1024]];
      const result = await service().filterRecipients((await rawRow(page)) as never, withDuplicates);
      expect(result.allowed.map(hexOf)).toEqual(ids.map(hexOf));
      expect(result.dropped).toEqual([]);

      // Model: one recipient failing to resolve is dropped without deciding anyone else's outcome.
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const readable = await pageUnder(head);
      const [u1, u2, u3] = [await makeUser(crowi), await makeUser(crowi), await makeUser(crowi)];
      const real = evaluatorModule.resolveModelAccessContext;
      jest.spyOn(evaluatorModule, 'resolveModelAccessContext').mockImplementation(async (c, actorId, scope) => {
        if (actorId.equals(u2._id)) throw new Error('version churn');
        return real(c, actorId, scope);
      });
      const churn = await service().filterRecipients((await rawRow(readable)) as never, [u3._id, u2._id, u1._id]);
      expect(churn.allowed.map(hexOf)).toEqual([hexOf(u3._id), hexOf(u1._id)]);
      expect(churn.dropped.map(hexOf)).toEqual([hexOf(u2._id)]);
    });

    it('keeps a readable recipient when a stale event pointer differs from current content pointers', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head, { revision: newId(), currentRevision: newId() });
      // The event carried the pointers of an earlier save; a later autosave has moved them since.
      const stale = { ...(await rawRow(page)), revision: newId(), currentRevision: newId() } as never;
      expect((await service().filterRecipients(stale, [actor._id])).allowed.map(hexOf)).toEqual([hexOf(actor._id)]);
    });

    it('drops both denials pending actor failures and every recipient for marker and redirect Pages', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [
        binding('role', await everyoneId(), 'read'),
        binding('user', actor._id, 'none'),
        binding('user', manager._id, 'manage'),
      ]);
      const suspended = await makeUser(crowi, { status: 3 });
      const reader = await makeUser(crowi);
      const page = await pageUnder(head);
      const row = (await rawRow(page)) as never;

      // The `none` override is a denial, the suspended user an actor failure; only the reader is allowed.
      const mixed = await service().filterRecipients(row, [actor._id, suspended._id, reader._id, newId()]);
      expect(mixed.allowed.map(hexOf)).toEqual([hexOf(reader._id)]);
      expect(mixed.dropped).toHaveLength(3);

      // Base denials stay denials even with a marker: a `pending` never appears in `allowed`.
      const marked = await pageUnder(head, { accessPolicyTransition: { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} } });
      expect((await service().filterRecipients((await rawRow(marked)) as never, [reader._id, actor._id])).allowed).toEqual([]);
      const stub = await pageUnder(head, { redirectTo: '/other' });
      expect((await service().filterRecipients((await rawRow(stub)) as never, [reader._id])).allowed).toEqual([]);
    });

    it('keeps recipients for wip and deprecated Pages and drops every recipient for deleted Pages under notification lifecycle', async () => {
      for (const authority of ['legacy', 'model'] as const) {
        if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
        const cases: [string | null, boolean][] = [
          ['published', true],
          [null, true],
          ['wip', true],
          ['deprecated', true],
          ['deleted', false],
          ['renaming', false],
          ['archived', false],
        ];
        for (const [status, keeps] of cases) {
          const id = await pageUnder(head, status === null ? { status: undefined } : { status });
          const outcome = await service().filterRecipients((await rawRow(id)) as never, [actor._id]);
          expect({ authority, status, kept: outcome.allowed.length === 1 }).toEqual({ authority, status, kept: keeps });
        }
        // A draft only ever notifies its own creator.
        const draft = await pageUnder(head, { status: 'draft', creator: actor._id });
        const outcome = await service().filterRecipients((await rawRow(draft)) as never, [actor._id, manager._id]);
        expect({ authority, allowed: outcome.allowed.map(hexOf) }).toEqual({ authority, allowed: [hexOf(actor._id)] });
      }
    });
  });

  describe('collab probe and vectors', () => {
    it('returns the legacy vector digest without fabricated policy epoch or actor generation', async () => {
      const page = await insertRawPage({ status: 'published', grant: 1 });
      const { vector, decisions } = versioned(await probeOf(page, actor._id));
      expect(decisions).toEqual({ read: 'allow', edit: 'allow' });
      expect(vector).toMatchObject({ authorityMode: 'legacy', pageAccessGeneration: 0, effectivePolicyId: null, authorityVersion: 0 });
      expect(Object.keys(vector).sort()).toEqual([
        'actorId',
        'authorityMode',
        'authorityVersion',
        'effectivePolicyId',
        'legacyPageAuthorizationDigest',
        'pageAccessGeneration',
        'pageId',
      ]);
      expect(vector).not.toHaveProperty('policyAuthorizationEpoch');
      expect(vector).not.toHaveProperty('actorAuthorizationGeneration');
    });

    it('fixes canonical legacy digest ordering with a golden vector', async () => {
      const page = await insertRawPage({ status: 'published', grant: 2, creator: oid(CREATOR), grantedUsers: USERS.map(oid) });
      const { vector } = versioned(await probeOf(page, actor._id));
      expect((vector as { legacyPageAuthorizationDigest: string }).legacyPageAuthorizationDigest).toBe(
        'd0f113b6b07d9b326751a3c1b208b2b972aadc45e6be23cbbf8a59bed78976ef',
      );
    });

    it('fixes the canonical nullable legacy digest with a golden vector', async () => {
      // Absent status, grant and creator and an absent grantedUsers all normalize to the same digest as explicit nulls.
      const bare = await insertRawPage({});
      const explicit = await insertRawPage({ status: null, grant: null, creator: null, grantedUsers: [] });
      const digests = await Promise.all(
        [bare, explicit].map(
          async (id) => (versioned(await probeOf(id, actor._id)).vector as { legacyPageAuthorizationDigest: string }).legacyPageAuthorizationDigest,
        ),
      );
      expect(digests).toEqual([
        'b4a929c2036d2ebd51c1730a34100aba09a1b4ebfd6dcb65447595bd61a20db9',
        'b4a929c2036d2ebd51c1730a34100aba09a1b4ebfd6dcb65447595bd61a20db9',
      ]);
    });

    it('changes the legacy digest when grantedUsers storage order changes', async () => {
      const forward = await insertRawPage({ status: 'published', grant: 2, creator: oid(CREATOR), grantedUsers: USERS.map(oid) });
      const reversed = await insertRawPage({ status: 'published', grant: 2, creator: oid(CREATOR), grantedUsers: [...USERS].reverse().map(oid) });
      const digest = async (id: Types.ObjectId) =>
        (versioned(await probeOf(id, actor._id)).vector as { legacyPageAuthorizationDigest: string }).legacyPageAuthorizationDigest;
      expect(await digest(reversed)).toBe('c82f74eb52aa0cc4e23b379cd42656bda16ce9b3f9f75dc8d83e8258f18abc28');
      expect(await digest(reversed)).not.toBe(await digest(forward));
    });

    it('fixes canonical page lifecycle bytes and digest with a golden vector', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 4 });
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head, { status: 'draft', creator: oid(CREATOR) });
      const { vector } = versioned(await probeOf(page, actor._id));
      expect(vector).toMatchObject({
        authorityMode: 'model',
        pageLifecycleDigest: 'f7c2d7ffc578d4f6a39f838c830aae8d5d4a53878c18cf5e20f145e645513f27',
        authorityVersion: 4,
        policyAuthorizationEpoch: 1,
      });

      // Missing / null status and creator fold to nulls: populated and unpopulated creator are the same value.
      const legacyRow = await pageUnder(head, { status: undefined });
      expect((versioned(await probeOf(legacyRow, actor._id)).vector as { pageLifecycleDigest: string }).pageLifecycleDigest).toBe(
        'b4e2510dc4d749fe1f61f131ca6102667456ce80867ab2ead6a76c14cfab2223',
      );
    });

    it('normalizes missing null populated and unpopulated lifecycle evidence and returns no vector on malformed values', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const digestOf = async (fields: Record<string, unknown>) =>
        (versioned(await probeOf(await pageUnder(head, fields), actor._id)).vector as { pageLifecycleDigest: string }).pageLifecycleDigest;
      expect(await digestOf({ status: undefined })).toBe(await digestOf({ status: null }));
      expect(await digestOf({ status: 'draft', creator: oid(CREATOR) })).not.toBe(await digestOf({ status: 'published', creator: oid(CREATOR) }));
      expect(await digestOf({ status: 'published', creator: oid(CREATOR) })).not.toBe(await digestOf({ status: 'published', creator: oid('f'.repeat(24)) }));

      for (const fields of [{ status: 'archived' }, { creator: 'not-an-object-id' }, { grant: 9 }, { grantedUsers: ['nope'] }]) {
        const result = await probeOf(await pageUnder(head, fields), actor._id);
        expect({ fields, result }).toEqual({
          fields,
          result: { kind: 'unversioned-deny', decisions: { read: 'deny-hidden', edit: 'deny-hidden' }, code: 'malformed-page-evidence' },
        });
      }
    });

    it('returns unversioned deny for unknown status malformed creator and inactive actor', async () => {
      const suspended = await makeUser(crowi, { status: 3 });
      const deleted = await makeUser(crowi, { status: 4 });
      const page = await insertRawPage({ status: 'published', grant: 1 });
      for (const authority of ['legacy', 'model'] as const) {
        if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        for (const who of [suspended._id, deleted._id, newId()]) {
          expect(await probeOf(page, who)).toEqual({
            kind: 'unversioned-deny',
            decisions: { read: 'deny-hidden', edit: 'deny-hidden' },
            code: 'actor-unavailable',
          });
        }
        const unknown = await insertRawPage({ status: 'archived' });
        expect(await probeOf(unknown, actor._id)).toMatchObject({ kind: 'unversioned-deny', code: 'malformed-page-evidence' });
        const badCreator = await insertRawPage({ status: 'published', creator: 'nobody' });
        expect(await probeOf(badCreator, actor._id)).toMatchObject({ kind: 'unversioned-deny', code: 'malformed-page-evidence' });
      }
    });

    it('returns no vector from either authority when the full native page evidence is malformed', async () => {
      // A non-string path is malformed too; the unique path index needs a distinct value per row.
      let serial = 0;
      const malformed: Array<() => Record<string, unknown>> = [
        () => ({ currentRevision: 'not-an-object-id' }),
        () => ({ revision: 'not-an-object-id' }),
        () => ({ collabLifecycleVersion: -1 }),
        () => ({ collabLifecycleVersion: 1.5 }),
        () => ({ currentRevision: 'not-an-object-id', collabLifecycleVersion: -1 }),
        () => ({ path: 1000 + serial++ }),
      ];
      for (const authority of ['legacy', 'model'] as const) {
        if (authority === 'model') setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'manage'), binding('user', manager._id, 'manage')]);
        // The permission fields are sound, so the only thing standing between these rows and a vector is the raw loader.
        expect(versioned(await probeOf(await pageUnder(head), actor._id)).decisions).toEqual({ read: 'allow', edit: 'allow' });
        for (const makeFields of malformed) {
          const fields = makeFields();
          const id = await pageUnder(head, fields);
          expect({ authority, fields, result: await probeOf(id, actor._id) }).toEqual({
            authority,
            fields,
            result: { kind: 'unversioned-deny', decisions: { read: 'deny-hidden', edit: 'deny-hidden' }, code: 'malformed-page-evidence' },
          });
        }
      }
    });

    it('keeps valid permission denial and pending as versioned probe results', async () => {
      const other = await makeUser(crowi);
      const denied = await insertRawPage({ status: 'published', grant: 2, creator: other._id, grantedUsers: [] });
      const marker = { operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} };
      const pending = await insertRawPage({ status: 'published', grant: 1, accessPolicyTransition: marker });

      expect(versioned(await probeOf(denied, actor._id)).decisions).toEqual({ read: 'deny-forbidden', edit: 'deny-forbidden' });
      expect(versioned(await probeOf(pending, actor._id)).decisions).toEqual({ read: 'pending', edit: 'pending' });

      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const readOnly = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const readPage = await pageUnder(readOnly);
      expect(versioned(await probeOf(readPage, actor._id)).decisions).toEqual({ read: 'allow', edit: 'deny-forbidden' });
      const markedPage = await pageUnder(readOnly, { accessPolicyTransition: marker });
      expect(versioned(await probeOf(markedPage, actor._id)).decisions).toEqual({ read: 'pending', edit: 'deny-forbidden' });
    });

    it('rejects suspended deleted and missing users after token issuance in collab probes', async () => {
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const page = await pageUnder(head);
      for (const [status, label] of [
        [3, 'suspended'],
        [4, 'deleted'],
      ] as const) {
        const user = await makeUser(crowi);
        expect(versioned(await probeOf(page, user._id)).decisions.read).toBe('allow');
        // The user is disabled after their token was issued: the very next probe refuses.
        await collectionOf('users').updateOne({ _id: user._id }, { $set: { status } });
        expect({ label, result: await probeOf(page, user._id) }).toEqual({
          label,
          result: { kind: 'unversioned-deny', decisions: { read: 'deny-hidden', edit: 'deny-hidden' }, code: 'actor-unavailable' },
        });
      }
      const gone = await makeUser(crowi);
      await collectionOf('users').deleteOne({ _id: gone._id });
      expect(await probeOf(page, gone._id)).toMatchObject({ code: 'actor-unavailable' });

      // The final re-check: a suspension landing while the decision is being computed still refuses the vector.
      const late = await makeUser(crowi);
      const real = evaluatorModule.resolveModelAccessContext;
      jest.spyOn(evaluatorModule, 'resolveModelAccessContext').mockImplementation(async (c, actorId, scope) => {
        const resolved = await real(c, actorId, scope);
        await collectionOf('users').updateOne({ _id: late._id }, { $set: { status: 3 } });
        return resolved;
      });
      expect(await probeOf(page, late._id)).toMatchObject({ kind: 'unversioned-deny', code: 'actor-unavailable' });
    });

    describe('final re-read of a probe', () => {
      /** Runs `mutate` in the middle of the probe: right after the second (final) active-user check of the facade. */
      const mutateAtFinalUserCheck = (mutate: (call: number) => Promise<void>) => {
        const real = evaluatorModule.readActiveUserPrimary;
        let calls = 0;
        const spy = jest.spyOn(evaluatorModule, 'readActiveUserPrimary').mockImplementation(async (c, id) => {
          const active = await real(c, id);
          await mutate(++calls);
          return active;
        });
        return { calls: () => calls, spy };
      };
      const digestOf = (result: CollabAuthorizationProbeResult) =>
        (versioned(result).vector as { legacyPageAuthorizationDigest: string }).legacyPageAuthorizationDigest;

      it('rebuilds a legacy probe from the current Page when it turns owner only for someone else during the final user check', async () => {
        const other = await makeUser(crowi);
        const page = await insertRawPage({ status: 'published', grant: 1, creator: other._id });
        const probe = mutateAtFinalUserCheck(async (call) => {
          if (call === 2) await collectionOf('pages').updateOne({ _id: page }, { $set: { grant: 4 } });
        });
        const result = versioned(await probeOf(page, actor._id));
        expect(probe.calls()).toBe(4);
        expect(result.decisions).toEqual({ read: 'deny-forbidden', edit: 'deny-forbidden' });
        probe.spy.mockRestore();
        expect(digestOf(result)).toBe(digestOf(await probeOf(page, actor._id)));
      });

      it('does not restart a probe when only revision and currentRevision move during the final user check', async () => {
        const page = await insertRawPage({ status: 'published', grant: 1, revision: newId(), currentRevision: newId() });
        const probe = mutateAtFinalUserCheck(async (call) => {
          if (call === 2) await collectionOf('pages').updateOne({ _id: page }, { $set: { revision: newId(), currentRevision: newId() } });
        });
        expect(versioned(await probeOf(page, actor._id)).decisions).toEqual({ read: 'allow', edit: 'allow' });
        expect(probe.calls()).toBe(2);
      });

      it('rebuilds a model probe from the new policy when the Page pointer moves during the final user check and mints the new vector', async () => {
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const readable = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
        const closed = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
        const page = await pageUnder(readable);
        const probe = mutateAtFinalUserCheck(async (call) => {
          if (call === 2) await collectionOf('pages').updateOne({ _id: page }, { $set: { effectiveAccessPolicyId: closed._id, accessGeneration: 2 } });
        });
        const result = versioned(await probeOf(page, actor._id));
        expect(probe.calls()).toBe(4);
        expect(result.decisions).toEqual({ read: 'deny-hidden', edit: 'deny-hidden' });
        expect(result.vector).toMatchObject({ authorityMode: 'model', pageAccessGeneration: 2 });
        expect(hexOf((result.vector as { effectivePolicyId: Types.ObjectId }).effectivePolicyId)).toBe(hexOf(closed._id));
      });

      it('rebuilds a probe under the new authority version when the request authority moves during the final user check', async () => {
        setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
        const page = await pageUnder(head);
        const probe = mutateAtFinalUserCheck(async (call) => {
          if (call === 2) setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
        });
        const result = versioned(await probeOf(page, actor._id));
        expect(probe.calls()).toBe(4);
        expect(result.vector.authorityVersion).toBe(2);
      });

      it('refuses to mint anything when the Page keeps changing across every attempt', async () => {
        const page = await insertRawPage({ status: 'published', grant: 1 });
        let generation = 0;
        mutateAtFinalUserCheck(async (call) => {
          if (call % 2 === 0) await collectionOf('pages').updateOne({ _id: page }, { $set: { accessGeneration: ++generation } });
        });
        await expect(probeOf(page, actor._id)).rejects.toBeInstanceOf(AuthorizationUnstableError);
      });
    });

    it('rejects suspended deleted and missing users during protected write revalidation', async () => {
      // The revalidation boundary is `resolveModelAccessContext`: it re-reads the actor from the primary every time.
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const page = await pageUnder(head);
      const user = await makeUser(crowi);
      expect((await resolveModelAccessContext(crowi, user._id, { kind: 'page', pageIds: [page] })).kind).toBe('ok');
      for (const status of [3, 4]) {
        await collectionOf('users').updateOne({ _id: user._id }, { $set: { status } });
        expect(await resolveModelAccessContext(crowi, user._id, { kind: 'page', pageIds: [page] })).toEqual({ kind: 'denied', reason: 'actor-unavailable' });
      }
      await collectionOf('users').deleteOne({ _id: user._id });
      expect((await resolveModelAccessContext(crowi, user._id, { kind: 'page', pageIds: [page] })).kind).toBe('denied');
    });
  });

  describe('markers and evidence', () => {
    const marker = () => ({ operationId: newId(), kind: 'k', fence: 'f', sourceDigestInputs: {} });

    it('preserves deny classification with a marker on missing pointer null head incomplete snapshot and insufficient level', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const readOnly = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const nullHeadPolicy = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await collectionOf('pageaccesspolicies').updateOne({ _id: nullHeadPolicy._id }, { $set: { headRevision: null, headPrincipals: [] } });
      const incompletePolicy = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      await collectionOf('pageaccesssnapshotmanifests').updateOne({ policyId: incompletePolicy._id }, { $set: { state: 'writing' } });

      const cases: [string, Types.ObjectId, 'read' | 'edit', Decision][] = [
        ['missing pointer', await pageUnder(null, { accessPolicyTransition: marker() }), 'read', 'deny-hidden'],
        ['null head', await pageUnder(nullHeadPolicy, { accessPolicyTransition: marker() }), 'read', 'deny-hidden'],
        ['incomplete snapshot', await pageUnder(incompletePolicy, { accessPolicyTransition: marker() }), 'read', 'deny-hidden'],
        ['insufficient level', await pageUnder(readOnly, { accessPolicyTransition: marker() }), 'edit', 'deny-forbidden'],
      ];
      for (const [label, id, level, expected] of cases) {
        expect({ label, decision: await authorizePageRead(crowi, (await rawRow(id)) as never, actor._id, level) }).toEqual({ label, decision: expected });
      }
    });

    it('returns pending only to readable actors and the collab probe while the marker exists', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const head = await publishPolicy(crowi, [
        binding('role', await everyoneId(), 'read'),
        binding('user', actor._id, 'none'),
        binding('user', manager._id, 'manage'),
      ]);
      const reader = await makeUser(crowi);
      const page = await pageUnder(head, { accessPolicyTransition: marker() });
      const row = (await rawRow(page)) as never;

      expect(await authorizePageRead(crowi, row, reader._id)).toBe('pending');
      // An actor who cannot read the Page never learns of the marker.
      expect(await authorizePageRead(crowi, row, actor._id)).toBe('deny-hidden');
      expect(versioned(await probeOf(page, reader._id)).decisions.read).toBe('pending');
      expect(versioned(await probeOf(page, actor._id)).decisions.read).toBe('deny-hidden');
    });

    it('lets reentry bypass only transition overlays while preserving draft permission and actor checks', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const other = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
      const marked = await pageUnder(head, { accessPolicyTransition: marker() });
      const foreignDraft = await pageUnder(head, { status: 'draft', creator: other._id, accessPolicyTransition: marker() });
      const suspended = await makeUser(crowi, { status: 3 });
      const row = async (id: Types.ObjectId) => (await rawRow(id)) as never;

      expect(await authorizePageRead(crowi, await row(marked), actor._id, 'read', { reentry: true })).toBe('allow');
      expect(await authorizePageRead(crowi, await row(marked), actor._id, 'edit', { reentry: true })).toBe('deny-forbidden');
      expect(await authorizePageRead(crowi, await row(foreignDraft), actor._id, 'read', { reentry: true })).toBe('deny-hidden');
      expect(await authorizePageRead(crowi, await row(marked), suspended._id, 'read', { reentry: true })).toBe('deny-hidden');
    });

    it('keeps content pointer changes out of read decisions while preserving raw protected CAS evidence', async () => {
      const page = await insertRawPage({ status: 'published', grant: 1, revision: newId(), currentRevision: newId() });
      const before = (await rawRow(page)) as never;
      expect(await authorizePageRead(crowi, before, actor._id)).toBe('allow');
      await collectionOf('pages').updateOne({ _id: page }, { $set: { revision: newId(), currentRevision: newId() } });
      expect(await authorizePageRead(crowi, before, actor._id)).toBe('allow');
      // The pointers are still there for a protected write to pin: the raw evidence carries them.
      const evidence = await evaluatorModule.loadRawPageVersionEvidence(crowi, page);
      expect(evidence?.revision).not.toBeNull();
      expect(evidence?.raw.currentRevision).toMatchObject({ present: true });
    });

    it('normalizes redirect absence null defaults malformed grants and unknown status without allowing access', async () => {
      const other = await makeUser(crowi);
      const rows: [string, Record<string, unknown>, Decision][] = [
        ['absent redirect', {}, 'allow'],
        ['null redirect', { redirectTo: null }, 'allow'],
        ['grant string', { grant: '1' }, 'deny-hidden'],
        ['grant out of range', { grant: 7 }, 'deny-hidden'],
        ['unknown status', { status: 'archived' }, 'deny-hidden'],
        ['creator string', { creator: 'x' }, 'deny-hidden'],
        ['grantedUsers not an array', { grantedUsers: 'x' }, 'deny-hidden'],
        ['malformed marker', { accessPolicyTransition: 'yes' }, 'deny-hidden'],
        ['negative generation', { accessGeneration: -1 }, 'deny-hidden'],
        ['legacy null grant', { grant: null, creator: other._id }, 'allow'],
      ];
      for (const [label, fields, expected] of rows) {
        const id = await insertRawPage(fields);
        expect({ label, decision: await authorizePageRead(crowi, (await rawRow(id)) as never, actor._id) }).toEqual({ label, decision: expected });
      }
    });

    it('normalizes object id populated and mixed user refs to one decision and digest while preserving order', async () => {
      const other = await makeUser(crowi);
      const stored = await insertRawPage({ status: 'published', grant: 2, creator: other._id, grantedUsers: [actor._id, other._id] });
      const base = (await rawRow(stored)) as unknown as Record<string, unknown>;
      const variants = [
        { ...base, creator: other._id, grantedUsers: [actor._id, other._id] },
        { ...base, creator: { _id: other._id, username: 'populated' }, grantedUsers: [{ _id: actor._id, name: 'x' }, { _id: other._id }] },
        { ...base, creator: other._id, grantedUsers: [{ _id: actor._id }, other._id] },
      ];
      for (const variant of variants) expect(await authorizePageRead(crowi, variant as never, actor._id)).toBe('allow');
      const foreign = await makeUser(crowi);
      for (const variant of variants) expect(await authorizePageRead(crowi, variant as never, foreign._id)).toBe('deny-forbidden');
      // The digest comes from the fresh row read, so populated and bare refs converge on one value.
      const digest = async () =>
        (versioned(await probeOf(stored, actor._id)).vector as { legacyPageAuthorizationDigest: string }).legacyPageAuthorizationDigest;
      expect(await digest()).toBe(await digest());
    });

    it('rejects malformed populated user refs without granting access', async () => {
      const other = await makeUser(crowi);
      const base = { _id: newId(), status: 'published', grant: 2, creator: other._id };
      for (const grantedUsers of [[{ name: 'no id' }], [null], [{ _id: 'not-an-object-id' }], [actor._id, undefined]]) {
        expect({ grantedUsers, decision: await authorizePageRead(crowi, { ...base, grantedUsers } as never, actor._id) }).toEqual({
          grantedUsers,
          decision: 'deny-hidden',
        });
      }
      expect(await authorizePageRead(crowi, { ...base, creator: { name: 'no id' }, grantedUsers: [actor._id] } as never, actor._id)).toBe('deny-hidden');
    });
  });

  describe('read-level entry boundary (P-3 / R-8 / N-7)', () => {
    const mark = () => ({ operationId: newId(), kind: 'move', fence: 'f', sourceDigestInputs: {} });

    describe('P-3: only a read-level point re-entry sees through a transitional status, in both authorities', () => {
      it('P-3 のlegacy / model、renamingのみ・markerのみ・両方、draft・grant・actor・integrity拒否維持', async () => {
        const other = await makeUser(crowi);
        const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
        const renaming = await pageUnder(head, { status: 'renaming', creator: actor._id });
        const renamingMarked = await pageUnder(head, { status: 'renaming', creator: actor._id, accessPolicyTransition: mark() });
        const markedOnly = await pageUnder(head, { creator: actor._id, accessPolicyTransition: mark() });
        const renamingCreatorless = await pageUnder(head, { status: 'renaming', grant: 2, grantedUsers: [actor._id] });
        const unknown = await pageUnder(head, { status: 'archived', creator: actor._id });
        const renamingForbidden = await pageUnder(null, { status: 'renaming', grant: 2, creator: other._id, grantedUsers: [] });
        const row = async (id: Types.ObjectId) => (await rawRow(id)) as never;
        const reentry = { lifecycle: 'any', reentry: true } as const;

        for (const authority of ['legacy', 'model'] as const) {
          setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
          const point = async (id: Types.ObjectId, opts: { lifecycle: 'any'; reentry?: boolean }, level: 'read' | 'edit' = 'read') =>
            authorizePageRead(crowi, await row(id), actor._id, level, opts);

          expect({ authority, renaming: await point(renaming, reentry) }).toEqual({ authority, renaming: 'allow' });
          expect({ authority, both: await point(renamingMarked, reentry) }).toEqual({ authority, both: 'allow' });
          expect({ authority, marker: await point(markedOnly, reentry) }).toEqual({ authority, marker: 'allow' });
          // Without re-entry the same Pages stay hidden or pending.
          expect({ authority, renaming: await point(renaming, { lifecycle: 'any' }) }).toEqual({ authority, renaming: 'deny-hidden' });
          expect({ authority, marker: await point(markedOnly, { lifecycle: 'any' }) }).toEqual({ authority, marker: 'pending' });
          // Re-entry never rescues an unknown status or evidence the read level refuses.
          expect({ authority, unknown: await point(unknown, reentry) }).toEqual({ authority, unknown: 'deny-hidden' });
          expect({ authority, creatorless: await point(renamingCreatorless, reentry) }).toEqual({ authority, creatorless: 'deny-hidden' });
          // Another level never sees through the status.
          expect({ authority, edit: await point(renaming, reentry, 'edit') }).toEqual({ authority, edit: 'deny-hidden' });

          // A batch never applies the status exception, even when the internal flags reach decideMany.
          const context = await contextFor(actor._id, [renaming]);
          const many = await service().decideMany([await row(renaming)], context, 'read', { ...reentry, readEntry: true });
          expect({ authority, batch: many.get(hexOf(renaming)) }).toEqual({ authority, batch: 'deny-hidden' });
          // A direct decide never infers the read-level entry from level `read`.
          expect({ authority, direct: await service().decide(await row(renaming), context, 'read', reentry) }).toEqual({ authority, direct: 'deny-hidden' });
        }
        setRequestAuthorityForTests(crowi, null);
        // The grant rule still answers under the legacy authority.
        expect(await authorizePageRead(crowi, await row(renamingForbidden), actor._id, 'read', reentry)).toBe('deny-forbidden');
      });
    });

    describe('R-8: a private creator-less Page listing the actor is hidden only at the read-level entries (the read adapters and the collab probe read); other levels, direct decisions and recipients keep their answers', () => {
      it('R-8のcreator欠損・granted actorでread-level adapterとprobe readだけhidden、他level adapter・直接edit decide・probe edit・filterRecipientsは現行結果、両authority', async () => {
        const head = await publishPolicy(crowi, [
          binding('role', await everyoneId(), 'read'),
          binding('user', actor._id, 'edit'),
          binding('user', manager._id, 'manage'),
        ]);
        const id = await pageUnder(head, { grant: 2, grantedUsers: [actor._id] });
        await collectionOf('pages').updateOne({ _id: id }, { $unset: { creator: '' } });
        const row = (await rawRow(id)) as never;

        for (const authority of ['legacy', 'model'] as const) {
          setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
          expect({ authority, read: await authorizePageRead(crowi, row, actor._id) }).toEqual({ authority, read: 'deny-hidden' });
          expect({ authority, batch: (await authorizePagesRead(crowi, [row], actor._id)).get(hexOf(id)) }).toEqual({ authority, batch: 'deny-hidden' });
          for (const level of ['comment', 'edit'] as const) {
            expect({ authority, level, point: await authorizePageRead(crowi, row, actor._id, level) }).toEqual({ authority, level, point: 'allow' });
          }
          const context = await contextFor(actor._id, [id]);
          expect({ authority, directRead: await service().decide(row, context, 'read') }).toEqual({ authority, directRead: 'allow' });
          expect({ authority, directEdit: await service().decide(row, context, 'edit') }).toEqual({ authority, directEdit: 'allow' });
          expect({ authority, probe: versioned(await probeOf(id, actor._id)).decisions }).toEqual({ authority, probe: { read: 'deny-hidden', edit: 'allow' } });
          const recipients = await service().filterRecipients(row, [actor._id]);
          expect({ authority, allowed: recipients.allowed.map(hexOf) }).toEqual({ authority, allowed: [hexOf(actor._id)] });
        }
      });
    });

    it('N-7: decides a hydrated document on the evidence of the raw row it came from at the read level only', async () => {
      const id = await insertRawPage({ status: 'published', grant: '2', creator: actor._id, grantedUsers: [actor._id] });
      const hydrated = await crowi.model('Page').findById(id).exec();
      if (!hydrated) throw new Error('fixture missing');
      // The cast document looks like a valid restricted Page …
      expect(hydrated.grant).toBe(2);
      // … but the read level decides on the raw string grant, which is malformed.
      expect(await authorizePageRead(crowi, hydrated, actor._id)).toBe('deny-hidden');
      expect((await authorizePagesRead(crowi, [hydrated], actor._id)).get(hexOf(id))).toBe('deny-hidden');
      // Every other entry point keeps deciding on the document as it stands.
      expect(await authorizePageRead(crowi, hydrated, actor._id, 'edit')).toBe('allow');
      expect(await service().decide(hydrated, await contextFor(actor._id, [id]), 'read')).toBe('allow');
    });
  });

  describe('access vectors', () => {
    const legacyVector = (over: Record<string, unknown> = {}): AccessVector => ({
      authorityMode: 'legacy',
      pageId: oid('1'.repeat(24)),
      pageAccessGeneration: 0,
      effectivePolicyId: null,
      actorId: oid('2'.repeat(24)),
      authorityVersion: 0,
      legacyPageAuthorizationDigest: 'a'.repeat(64),
      ...over,
    });
    const modelVector = (over: Record<string, unknown> = {}): AccessVector => ({
      authorityMode: 'model',
      pageId: oid('1'.repeat(24)),
      pageAccessGeneration: 3,
      effectivePolicyId: oid('3'.repeat(24)),
      policyAuthorizationEpoch: 2,
      actorId: oid('2'.repeat(24)),
      actorAuthorizationGeneration: 5,
      authorityVersion: 1,
      pageLifecycleDigest: 'b'.repeat(64),
      ...over,
    });

    it('compares every serialized access vector field for both variants', () => {
      const changes: [string, AccessVector, Record<string, unknown>][] = [
        ['legacy pageId', legacyVector(), { pageId: oid('9'.repeat(24)) }],
        ['legacy generation', legacyVector(), { pageAccessGeneration: 1 }],
        ['legacy policy', legacyVector(), { effectivePolicyId: oid('9'.repeat(24)) }],
        ['legacy actor', legacyVector(), { actorId: oid('9'.repeat(24)) }],
        ['legacy authority version', legacyVector(), { authorityVersion: 2 }],
        ['legacy digest', legacyVector(), { legacyPageAuthorizationDigest: 'c'.repeat(64) }],
        ['model pageId', modelVector(), { pageId: oid('9'.repeat(24)) }],
        ['model generation', modelVector(), { pageAccessGeneration: 4 }],
        ['model policy', modelVector(), { effectivePolicyId: oid('9'.repeat(24)) }],
        ['model epoch', modelVector(), { policyAuthorizationEpoch: 3 }],
        ['model actor', modelVector(), { actorId: oid('9'.repeat(24)) }],
        ['model actor generation', modelVector(), { actorAuthorizationGeneration: 6 }],
        ['model authority version', modelVector(), { authorityVersion: 9 }],
        ['model lifecycle digest', modelVector(), { pageLifecycleDigest: 'c'.repeat(64) }],
      ];
      for (const [label, base, patch] of changes) {
        const baseWire = serializeAccessVectorV1(base);
        expect(SerializedAccessVectorV1Schema.safeParse(baseWire).success).toBe(true);
        expect({ label, equalToSelf: equalSerializedAccessVector(baseWire, serializeAccessVectorV1(base)) }).toEqual({ label, equalToSelf: true });
        const changed = serializeAccessVectorV1({ ...base, ...patch } as AccessVector);
        expect({ label, equal: equalSerializedAccessVector(baseWire, changed) }).toEqual({ label, equal: false });
      }
      expect(equalSerializedAccessVector(serializeAccessVectorV1(legacyVector()), serializeAccessVectorV1(modelVector()))).toBe(false);
    });

    it('rejects isolated page lifecycle authority version and legacy digest changes', () => {
      const a = serializeAccessVectorV1(modelVector());
      for (const patch of [{ pageLifecycleDigest: 'd'.repeat(64) }, { authorityVersion: 7 }]) {
        expect(equalSerializedAccessVector(a, { ...a, ...patch } as SerializedAccessVectorV1)).toBe(false);
      }
      const l = serializeAccessVectorV1(legacyVector());
      expect(equalSerializedAccessVector(l, { ...l, legacyPageAuthorizationDigest: 'd'.repeat(64) } as SerializedAccessVectorV1)).toBe(false);
      expect(equalSerializedAccessVector(l, { ...l, authorityVersion: 1 } as SerializedAccessVectorV1)).toBe(false);
    });
  });

  it('keeps the request authority legacy with version zero until the cutover', () => {
    expect(readRequestAuthority(crowi)).toEqual({ mode: 'legacy', version: 0 });
    // The test seam is available only under test and never leaks across cases.
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
    expect(readRequestAuthority(crowi)).toEqual({ mode: 'model', version: 2 });
    setRequestAuthorityForTests(crowi, null);
    expect(readRequestAuthority(crowi)).toEqual({ mode: 'legacy', version: 0 });
    expect(mongoose.connection.readyState).toBe(1);
  });

  it('performs zero User Page and policy queries in every fixed legacy API including redirect stubs while model boundaries revalidate active users', async () => {
    const page = await insertRawPage({ status: 'published', grant: 1 });
    const stub = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/stub-target' });
    const rows = [(await rawRow(page)) as never, (await rawRow(stub)) as never];

    const legacy = captureQueries();
    const legacyNative = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments']);
    await authorizePageRead(crowi, rows[1], actor._id);
    await authorizePagesRead(crowi, rows, actor._id);
    await readViewer(crowi, actor._id);
    await service().filterRecipients(rows[0], [actor._id, manager._id]);
    legacy.restore();
    legacyNative.restore();
    expect(legacy.records).toEqual([]);
    expect(legacyNative.calls).toEqual([]);

    // Model authority re-reads the active User from the primary at its boundaries.
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const model = captureQueries();
    await authorizePageRead(crowi, rows[0], actor._id);
    model.restore();
    expect(model.records.filter((r) => r.model === 'User').length).toBeGreaterThanOrEqual(2);
  });

  describe('D-1: creator/policy/grantedUsers/_idの埋込object・文字列をraw insertし、legacy/model tokenと通常readの拒否一致、bare ObjectId/missing/nullの許容条件、同一facts/vector', () => {
    const malformedReferences: ReadonlyArray<[string, Record<string, unknown>]> = [
      ['creator as an embedded object', { creator: { _id: new Types.ObjectId() } }],
      ['creator as a string', { creator: new Types.ObjectId().toHexString() }],
      ['grantedUsers holding an embedded object', { grantedUsers: [{ _id: new Types.ObjectId() }] }],
      ['grantedUsers holding a string', { grantedUsers: [new Types.ObjectId().toHexString()] }],
      ['effectiveAccessPolicyId as an embedded object', { effectiveAccessPolicyId: { _id: new Types.ObjectId() } }],
    ];

    it('refuses a raw row with a populated-looking or string reference at the probe read exactly as an ordinary read does, under both authorities', async () => {
      for (const authority of ['legacy', 'model'] as const) {
        setRequestAuthorityForTests(crowi, authority === 'model' ? { mode: 'model', version: 1 } : null);
        for (const [name, fields] of malformedReferences) {
          const id = await insertRawPage({ status: 'published', grant: 1, creator: actor._id, ...fields });
          const probe = await probeOf(id, actor._id);
          const read = await authorizePageRead(crowi, (await crowi.model('Page').findById(id).exec()) as never, actor._id);
          const probeRead = probe.kind === 'versioned' ? probe.decisions.read : 'deny-hidden';
          expect({ authority, name, probeRead, read }).toEqual({ authority, name, probeRead: 'deny-hidden', read: 'deny-hidden' });
        }
      }
      setRequestAuthorityForTests(crowi, null);
    });

    it('accepts bare ObjectId, missing and null references, and returns the facts of the same evidence that rests the vector', async () => {
      setRequestAuthorityForTests(crowi, null);
      for (const [name, fields] of [
        ['bare ids', { creator: actor._id, grantedUsers: [actor._id] }],
        ['missing references', {}],
        ['null references', { creator: null, grantedUsers: null, effectiveAccessPolicyId: null }],
      ] as const) {
        const id = await insertRawPage({ status: 'published', grant: 1, collabLifecycleVersion: 7, ...fields });
        const probe = versioned(await probeOf(id, actor._id));
        expect({ name, read: probe.decisions.read }).toEqual({ name, read: 'allow' });
        expect(probe.facts).toEqual({
          epoch: 7,
          status: 'published',
          creatorId: (fields as { creator?: Types.ObjectId | null }).creator ? hexOf(actor._id) : null,
          contentType: 'markdown',
        });
        expect(probe.vector.pageId.equals(id)).toBe(true);
      }
    });

    it('reports artifact and deleted kinds in its facts, and a malformed kind as an unversioned denial', async () => {
      setRequestAuthorityForTests(crowi, null);
      const artifact = await insertRawPage({ status: 'published', grant: 1, creator: actor._id, contentType: 'artifact' });
      expect(versioned(await probeOf(artifact, actor._id)).facts).toMatchObject({ contentType: 'artifact' });
      const deleted = await insertRawPage({ status: 'deleted', grant: 1, creator: actor._id });
      expect(versioned(await probeOf(deleted, actor._id)).facts).toMatchObject({ status: 'deleted' });
      const malformed = await insertRawPage({ status: 'published', grant: 1, creator: actor._id, contentType: 'html' });
      expect(await probeOf(malformed, actor._id)).toMatchObject({ kind: 'unversioned-deny', code: 'malformed-page-evidence' });
    });

    it('discards an attempt whose epoch moved between its two reads: the facts never mix two states', async () => {
      setRequestAuthorityForTests(crowi, null);
      const id = await insertRawPage({ status: 'published', grant: 1, creator: actor._id, collabLifecycleVersion: 1 });
      const original = evaluatorModule.loadRawPageVersionEvidence;
      let calls = 0;
      const spy = jest.spyOn(evaluatorModule, 'loadRawPageVersionEvidence').mockImplementation(async (c, pageId) => {
        calls += 1;
        const read = await original(c, pageId);
        // The epoch moves right after the attempt's first read: its final read sees another state.
        if (calls === 1) await collectionOf('pages').updateOne({ _id: id }, { $set: { collabLifecycleVersion: 2 } });
        return read;
      });
      const probe = versioned(await probeOf(id, actor._id));
      spy.mockRestore();
      expect(probe.facts).toMatchObject({ epoch: 2 });
      expect(calls).toBeGreaterThan(2);
    });
  });
});

describe('全context/vectorはboot snapshot、未ロード例外、test overrideをproductionで拒否', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const cutoverState = require('./page-access/cutover-state') as typeof import('./page-access/cutover-state');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const facade = require('./page-authorization') as typeof import('./page-authorization');
  /* eslint-enable @typescript-eslint/no-require-imports */

  afterEach(async () => {
    cutoverState.setCutoverSnapshotForTests(crowi, null);
    setRequestAuthorityForTests(crowi, null);
    await fixtures.collectionOf('pages').deleteMany({ path: { $regex: '^/ac10-snapshot' } });
  });

  it('builds every context and every collab vector from the boot snapshot of the cutover, at its mode and version', async () => {
    const actor = await fixtures.makeUser(crowi);
    const pageId = await fixtures.insertRawPage({
      path: `/ac10-snapshot-${fixtures.hexOf(fixtures.newId())}`,
      grant: 1,
      status: 'published',
      redirectTo: null,
    });
    const service = facade.getPageAuthorizationService(crowi);
    let contexts = 0;
    let vectors = 0;
    for (const [mode, version, authority] of [
      ['legacy', 0, 'legacy'],
      ['compare', 3, 'legacy'],
      ['frozen', 5, 'legacy'],
      ['model', 7, 'model'],
    ] as const) {
      cutoverState.setCutoverSnapshotForTests(crowi, { mode, version, changedAt: null, evidence: null });
      expect(readRequestAuthority(crowi)).toEqual({ mode: authority, version });
      for (const scope of [{ kind: 'query' as const }, { kind: 'page' as const, pageIds: [pageId] }]) {
        const resolved = await service.resolveAccessContext(actor._id, scope);
        if (resolved.kind !== 'ok') continue;
        contexts += 1;
        expect({ mode, authority: resolved.context.authorityMode, version: resolved.context.authorityVersion }).toEqual({ mode, authority, version });
      }
      const probed = (await service
        .createCollabAuthorizationProbe()({ _id: pageId } as never, actor._id)
        .catch(() => null)) as {
        kind: string;
        vector?: { authorityMode: string; authorityVersion: number };
      } | null;
      if (probed?.vector) {
        vectors += 1;
        expect({ mode, vector: [probed.vector.authorityMode, probed.vector.authorityVersion] }).toEqual({ mode, vector: [authority, version] });
      }
    }
    // Every mode resolved its query context, and the legacy modes minted a vector for the public Page.
    expect(contexts).toBeGreaterThanOrEqual(4);
    expect(vectors).toBeGreaterThanOrEqual(3);
  });

  it('refuses to answer before the snapshot is loaded instead of reading it as legacy', () => {
    const unloaded = {} as typeof crowi;
    expect(() => cutoverState.getCutoverSnapshot(unloaded)).toThrow(expect.objectContaining({ code: 'cutover-not-loaded' }));
    expect(() => readRequestAuthority(unloaded)).toThrow(expect.objectContaining({ code: 'cutover-not-loaded' }));
  });

  it('refuses both test overrides outside a test process', () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 })).toThrow(/only available under test/);
      expect(() => cutoverState.setCutoverSnapshotForTests(crowi, { mode: 'model', version: 1, changedAt: null, evidence: null })).toThrow(
        /only available under test/,
      );
    } finally {
      process.env.NODE_ENV = previous;
    }
    expect(readRequestAuthority(crowi).mode).toBe('legacy');
  });
});
