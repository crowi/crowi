import { Types } from 'mongoose';

import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';
import * as readAdapter from 'src/service/page-authorization-read';
import * as evaluator from 'src/service/page-authorization-evaluator';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { binding, collectionOf, joinRole, makeRole, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import * as cutover from 'src/test/cutover-fixtures';
import * as hierarchy from 'src/test/hierarchy-fixtures';
import * as helpers from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { createTestUser } from 'src/test/test-helpers';

import { createPageListAccessAuthorizer, createPageListReadAuthorizer } from './page-list-read-authorizer';

const ROOT = '/pl-auth';
const OPTIONS = { limit: 50, offset: 0, sort: 'path', order: 'asc', excludeIds: [] } as const;
const web: CallerAccessCredential = { kind: 'web', scopes: new Set(['pages:read', 'pages:write']) };
const readOnly: CallerAccessCredential = { kind: 'oauth', scopes: new Set(['pages:read']) };

type Seeded = Awaited<ReturnType<typeof createTestUser>>;

describe('page list read and access authorizers', () => {
  let creator: Seeded;
  let reader: Seeded;
  let outsider: Seeded;
  let readPageId: string;

  beforeAll(async () => {
    creator = await createTestUser({ name: 'PLA Creator', username: 'plaCreator', email: 'pla-creator@example.com' });
    reader = await createTestUser({ name: 'PLA Reader', username: 'plaReader', email: 'pla-reader@example.com' });
    outsider = await createTestUser({ name: 'PLA Outsider', username: 'plaOutsider', email: 'pla-outsider@example.com' });
    const role = await makeRole(crowi);
    await joinRole(crowi, role, reader.user._id);
    const head = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', creator.user._id, 'manage')], {
      kind: 'page',
      anchorPageId: new Types.ObjectId(),
    });
    readPageId = String((await hierarchy.readyPage(`${ROOT}/doc`, creator.user, { head }))._id);
    await hierarchy.readyPage(`${ROOT}/`, creator.user, { head });
    await hierarchy.rawStub(`${ROOT}/stub/`, `${ROOT}/doc`, { head, creator: creator.user._id });
  });

  afterAll(async () => {
    await collectionOf('pages').deleteMany({ path: { $regex: `^${ROOT}` } });
    await collectionOf('userauthorizationstates').deleteMany({});
    await resetNonRootPolicies();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    evaluator.setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await helpers.resetArmsForTest();
  });

  const asModel = async <T>(fn: () => Promise<T>) => {
    await helpers.enableArmsForTest('model-authority');
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    try {
      return await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, fn);
    } finally {
      evaluator.setRequestAuthorityForTests(crowi, null);
    }
  };

  const asLegacy = <T>(fn: () => Promise<T>) => cutover.withCutoverSnapshot(crowi, { mode: 'legacy' }, fn);

  const build = () => {
    const repository = createMongoosePageRepository(crowi.model('Page'));
    return { repository, authorize: createPageListReadAuthorizer(crowi), access: createPageListAccessAuthorizer(crowi, repository.listStorage) };
  };
  const actorOf = (seeded: Seeded) => seeded.user._id.toString();

  it('derives the any-lifecycle scope from the same model snapshot as the listing scope, resolving the actor once', async () => {
    await asModel(async () => {
      const { authorize } = build();
      const resolve = jest.spyOn(evaluator, 'resolveModelAccessContext');
      const live = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const any = await authorize({ actorId: actorOf(reader), lifecycle: 'any', sameRequestAs: live });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(any).toMatchObject({ kind: 'model', authority: 'model', actorId: actorOf(reader), lifecycle: 'any' });
      expect(live.kind === 'model' && any.kind === 'model' && any.allowedPolicyIds).toEqual(live.kind === 'model' && live.allowedPolicyIds);
      expect(readAdapter.getPageListScopeViewer(any)).toBeDefined();
      expect(readAdapter.getPageListScopeViewer(any)).not.toBe(readAdapter.getPageListScopeViewer(live));
    });
  });

  it('refuses to derive from a scope it did not issue, a copy of one, or another actor scope', async () => {
    const { authorize } = build();
    const live = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
    await expect(authorize({ actorId: actorOf(reader), lifecycle: 'any', sameRequestAs: { ...live } as PageListReadScope })).rejects.toThrow(
      'not issued for this actor',
    );
    await expect(authorize({ actorId: actorOf(outsider), lifecycle: 'any', sameRequestAs: live })).rejects.toThrow('not issued for this actor');
    // Derived from itself again is fine: only issued scopes qualify.
    const any = await authorize({ actorId: actorOf(reader), lifecycle: 'any', sameRequestAs: live });
    expect(any.lifecycle).toBe('any');
  });

  it('keeps a denied scope denied when another lifecycle is derived from it, and rejects when the authority changed', async () => {
    await asModel(async () => {
      const { authorize } = build();
      const stranger = new Types.ObjectId().toString();
      const live = await authorize({ actorId: stranger, lifecycle: 'live' });
      expect(live.kind).toBe('denied');
      const any = await authorize({ actorId: stranger, lifecycle: 'any', sameRequestAs: live });
      expect(any).toMatchObject({ kind: 'denied', authority: 'model', lifecycle: 'any', actorId: stranger });
    });
    const { authorize } = build();
    const legacyScope = await asLegacy(() => authorize({ actorId: actorOf(reader), lifecycle: 'live' }));
    expect(legacyScope.authority).toBe('legacy');
    await asModel(async () => {
      await expect(authorize({ actorId: actorOf(reader), lifecycle: 'any', sameRequestAs: legacyScope })).rejects.toThrow('authority changed');
    });
  });

  it('derives a legacy scope as legacy for the same actor', async () => {
    await asLegacy(async () => {
      const { authorize } = build();
      const live = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const any = await authorize({ actorId: actorOf(reader), lifecycle: 'any', sameRequestAs: live });
      expect(any).toMatchObject({ kind: 'legacy', authority: 'legacy', lifecycle: 'any' });
    });
  });

  it('projects access for the exact rows read, with the credential given, and null for a row or scope it did not read', async () => {
    await asModel(async () => {
      const { repository, authorize, access } = build();
      const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const listed = await repository.listByPath(`${ROOT}/`, scope, OPTIONS);
      const doc = listed.rows.find((row) => row.id === readPageId);
      if (!doc) throw new Error('the readable page was not listed');

      const [byWeb] = await access.projectCallerAccess([{ scope, rows: listed.rows }], web);
      expect(byWeb.get(readPageId)).toMatchObject({ authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read' });
      const [byOauth] = await access.projectCallerAccess([{ scope, rows: listed.rows }], readOnly);
      expect(byOauth.get(readPageId)).toMatchObject({ authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read' });
      expect(byOauth.get(readPageId)?.operations).toEqual(byWeb.get(readPageId)?.operations);

      // A copy of a row has no evidence behind it: that row alone is null, the others keep their access.
      const [mixed] = await access.projectCallerAccess([{ scope, rows: [{ ...doc }, ...listed.rows.filter((row) => row !== doc)] }], web);
      expect(mixed.get(readPageId)).toBeNull();
      // A scope that was copied is not the snapshot's scope: every row is null and the rows are kept.
      const [copied] = await access.projectCallerAccess([{ scope: { ...scope } as PageListReadScope, rows: listed.rows }], web);
      expect([...copied.keys()].sort()).toEqual(listed.rows.map((row) => row.id).sort());
      expect([...copied.values()].every((value) => value === null)).toBe(true);
      // An empty batch is an empty map, and the batches come back in order.
      const [none, again] = await access.projectCallerAccess(
        [
          { scope, rows: [] },
          { scope, rows: listed.rows },
        ],
        web,
      );
      expect(none.size).toBe(0);
      expect(again.get(readPageId)).not.toBeNull();
    });
  });

  it("projects access for the rows of a creator listing, and nulls a copy of a row, a copy of the scope and another request's scope", async () => {
    await asModel(async () => {
      const { repository, authorize, access } = build();
      const warn = jest.fn();
      jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
      const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const listed = await repository.listByCreator(actorOf(creator), scope, { limit: 50, offset: 0 });
      expect(listed.rows.map((row) => row.id)).toContain(readPageId);

      const [own] = await access.projectCallerAccess([{ scope, rows: listed.rows }], web);
      for (const row of listed.rows) expect(own.get(row.id)).not.toBeNull();
      expect(warn).not.toHaveBeenCalled();

      const readRow = listed.rows.find((row) => row.id === readPageId);
      if (!readRow) throw new Error('the readable page was not listed');
      const [copy] = await access.projectCallerAccess([{ scope, rows: [{ ...readRow }] }], web);
      expect(copy.get(readPageId)).toBeNull();
      const [copiedScope] = await access.projectCallerAccess([{ scope: { ...scope } as PageListReadScope, rows: listed.rows }], web);
      expect(copiedScope.get(readPageId)).toBeNull();
      const other = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const [elsewhere] = await access.projectCallerAccess([{ scope: other, rows: listed.rows }], web);
      expect(elsewhere.get(readPageId)).toBeNull();
    });
  });

  it('answers null access under the legacy authority without a failure', async () => {
    await asLegacy(async () => {
      const { repository, authorize, access } = build();
      const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const listed = await repository.listByPath(`${ROOT}/`, scope, OPTIONS);
      expect(listed.rows.length).toBeGreaterThan(0);
      const [map] = await access.projectCallerAccess([{ scope, rows: listed.rows }], web);
      expect([...map.values()].every((value) => value === null)).toBe(true);
    });
  });

  it('lets an exception of the projection function reach the caller instead of nulling it', async () => {
    await asModel(async () => {
      const { repository, authorize, access } = build();
      const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
      const listed = await repository.listByPath(`${ROOT}/`, scope, OPTIONS);
      jest.spyOn(readAdapter, 'projectViewerCallerAccess').mockRejectedValueOnce(new Error('projection broke'));
      await expect(access.projectCallerAccess([{ scope, rows: listed.rows }], web)).rejects.toThrow('projection broke');
    });
  });

  describe('a batch of sidebar rows (kind children)', () => {
    const scan = async (repository: ReturnType<typeof build>['repository'], scope: PageListReadScope) => repository.listChildDescendants(`${ROOT}/`, scope);
    const idOf = (rows: readonly { id: string; path: string }[], path: string) => rows.find((row) => row.path === path)?.id as string;

    it('projects the access of the rows a scan of the very scope returned, with the credential given, in one re-read', async () => {
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const rows = await scan(repository, scope);
        const doc = rows.filter((row) => row.path === `${ROOT}/doc`);
        const find = jest.spyOn(crowi.model('Page'), 'find');
        const [map] = await access.projectCallerAccess([{ kind: 'children', scope, rows: doc }], web);
        expect(find.mock.calls.filter(([filter]) => filter && '_id' in (filter as object))).toHaveLength(1);
        expect(map.get(readPageId)).toMatchObject({ authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read' });
        const [narrow] = await access.projectCallerAccess([{ kind: 'children', scope, rows: doc }], readOnly);
        expect(narrow.get(readPageId)).toMatchObject({ accountLevel: 'read' });
        expect(Object.keys(narrow.get(readPageId)?.operations ?? {})).not.toEqual([]);
      });
    });

    it('is null for a copy of a row, a row of another scope or repository, and for an id that a row without evidence shares', async () => {
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const [row] = (await scan(repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const other = build();
        const otherScope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const otherRows = (await scan(repository, otherScope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const foreign = (await scan(other.repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        for (const rows of [[{ ...row }], otherRows, foreign]) {
          const [map] = await access.projectCallerAccess([{ kind: 'children', scope, rows }], web);
          expect([...map.values()]).toEqual([null]);
        }
        // A readable row next to one without evidence at the same id: the id is not decided.
        const [mixed] = await access.projectCallerAccess([{ kind: 'children', scope, rows: [row, { ...row }] }], web);
        expect(mixed.get(row.id)).toBeNull();
      });
    });

    it('keeps a mixed batch list in order and leaves the older batch shape as it was', async () => {
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const listed = await repository.listByPath(`${ROOT}/`, scope, OPTIONS);
        const children = (await scan(repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const [first, second] = await access.projectCallerAccess(
          [
            { kind: 'children', scope, rows: children },
            { scope, rows: listed.rows },
          ],
          web,
        );
        expect(first.get(readPageId)).not.toBeNull();
        expect(listed.rows.every((row) => second.get(row.id) !== undefined)).toBe(true);
        expect(second.get(idOf(listed.rows, `${ROOT}/doc`))).not.toBeNull();
      });
    });

    it('is null for an id that is gone or unreadable at the re-read, and for an empty batch reads nothing', async () => {
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const rows = (await scan(repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const page = crowi.model('Page');
        await collectionOf('pages').updateOne({ _id: new Types.ObjectId(readPageId) }, { $set: { status: 'deleted' } });
        try {
          const [gone] = await access.projectCallerAccess([{ kind: 'children', scope, rows }], web);
          expect(gone.get(readPageId)).toBeNull();
        } finally {
          await collectionOf('pages').updateOne({ _id: new Types.ObjectId(readPageId) }, { $set: { status: 'published' } });
        }
        const find = jest.spyOn(page, 'find');
        const [empty] = await access.projectCallerAccess([{ kind: 'children', scope, rows: [] }], web);
        expect(empty.size).toBe(0);
        expect(find).not.toHaveBeenCalled();
      });
    });

    it('nulls every id and reports reread-failed when the re-read or the projection rejects, instead of rejecting', async () => {
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const rows = (await scan(repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const warn = jest.fn();
        jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
        jest.spyOn(readAdapter, 'projectViewerCallerAccess').mockRejectedValueOnce(new Error('projection broke'));
        const [map] = await access.projectCallerAccess([{ kind: 'children', scope, rows }], web);
        expect(map.get(readPageId)).toBeNull();
        expect(warn).toHaveBeenCalledWith('caller access could not be evaluated; answering null', { code: 'reread-failed', errorName: 'Error' });
      });
    });

    it('is null under the legacy authority and for a scope the authorizer did not issue', async () => {
      await asLegacy(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const rows = await scan(repository, scope);
        const [legacy] = await access.projectCallerAccess([{ kind: 'children', scope, rows }], web);
        expect([...legacy.values()].every((value) => value === null)).toBe(true);
      });
      await asModel(async () => {
        const { repository, authorize, access } = build();
        const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'live' });
        const rows = (await scan(repository, scope)).filter((entry) => entry.path === `${ROOT}/doc`);
        const [forged] = await access.projectCallerAccess([{ kind: 'children', scope: { ...scope } as PageListReadScope, rows }], web);
        expect([...forged.values()]).toEqual([null]);
      });
    });
  });

  it('says a path is occupied only by a redirect stub the caller may read, and refuses a scope it did not issue', async () => {
    await asModel(async () => {
      const { authorize, access } = build();
      const scope = await authorize({ actorId: actorOf(reader), lifecycle: 'any' });
      expect(await access.isOccupiedByReadableStub(`${ROOT}/stub/`, scope)).toBe(true);
      expect(await access.isOccupiedByReadableStub(`${ROOT}/doc`, scope)).toBe(false);
      expect(await access.isOccupiedByReadableStub(`${ROOT}/absent/`, scope)).toBe(false);
      const stranger = await authorize({ actorId: actorOf(outsider), lifecycle: 'any' });
      expect(await access.isOccupiedByReadableStub(`${ROOT}/stub/`, stranger)).toBe(false);
      await expect(access.isOccupiedByReadableStub(`${ROOT}/stub/`, { ...scope } as PageListReadScope)).rejects.toThrow('not issued');
    });
  });

  it('authorizes a historical portal revision for the exact candidate, and refuses a candidate of another scope', async () => {
    const { repository, authorize, access } = build();
    const scope = await authorize({ actorId: actorOf(creator), lifecycle: 'any' });
    const portal = (await crowi.model('Page').findOne({ path: `${ROOT}/` })) as NonNullable<Awaited<ReturnType<ReturnType<typeof crowi.model>['findOne']>>>;
    const candidate = await repository.locatePortal(`${ROOT}/`, String(portal.revision), scope);
    if (!candidate) throw new Error('no candidate');
    expect(await access.authorizePortalRevision(candidate, scope)).toBe(true);
    await expect(access.authorizePortalRevision(candidate, await authorize({ actorId: actorOf(creator), lifecycle: 'any' }))).rejects.toThrow(
      'Unknown portal candidate',
    );
    await expect(access.authorizePortalRevision({ ...candidate }, scope)).rejects.toThrow('Unknown portal candidate');
  });
});
