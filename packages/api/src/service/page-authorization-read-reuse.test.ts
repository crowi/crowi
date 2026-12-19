import type { Types } from 'mongoose';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { type ModelAccessHandle, setRequestAuthorityForTests } from './page-authorization-evaluator';
import { authorizePageRead, authorizeRevisionPage, readCallerAccessForPages } from './page-authorization-read';
import { modelHandleOfContext } from './page-authorization';

const web = { kind: 'web', scopes: new Set(['read', 'write']) } as const;
const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;

describe('reusing the snapshot that authorized a page read for the caller access projection', () => {
  let actor: { _id: Types.ObjectId };
  let manager: { _id: Types.ObjectId };
  const docOf = async (id: Types.ObjectId) => (await crowi.model('Page').findById(id)) as never;

  beforeEach(async () => {
    actor = await makeUser(crowi);
    manager = await makeUser(crowi);
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  async function authorizedHandle(doc: never, who: { _id: Types.ObjectId }): Promise<ModelAccessHandle> {
    let captured: ModelAccessHandle | null | undefined;
    const decision = await authorizePageRead(crowi, doc, who._id, 'read', { lifecycle: 'any' }, (handle) => {
      captured = handle;
    });
    expect(decision).toBe('allow');
    if (!captured) throw new Error('no model handle captured');
    return captured;
  }

  const reads = async <T>(fn: () => Promise<T>) => {
    const queries = captureQueries();
    const native = captureNativeCalls(['find', 'findOne', 'aggregate', 'countDocuments']);
    try {
      const value = await fn();
      return { value, count: queries.records.length + native.calls.length };
    } finally {
      queries.restore();
      native.restore();
    }
  };

  it('projects from the captured handle with no further read, to the same access as a fresh resolution', async () => {
    const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
    const id = await pageUnder(head, { path: '/reuse/doc' });
    const doc = await docOf(id);
    const handle = await authorizedHandle(doc, manager);
    const reused = await reads(() => readCallerAccessForPages(crowi, [doc], manager._id, web, undefined, handle));
    const fresh = await reads(() => readCallerAccessForPages(crowi, [doc], manager._id, web));
    expect(reused.count).toBe(0);
    expect(fresh.count).toBeGreaterThan(0);
    expect(reused.value.get(hexOf(id))).toEqual(fresh.value.get(hexOf(id)));
    expect(reused.value.get(hexOf(id))?.operations).toMatchObject({ editContent: true, changePolicy: true });
  });

  it('calls the capture only on allow, with a null handle under legacy authority', async () => {
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const id = await pageUnder(head, { path: '/reuse/private' });
    const doc = (await docOf(id)) as never;
    const capture = jest.fn();
    expect(await authorizePageRead(crowi, doc, actor._id, 'read', { lifecycle: 'any' }, capture)).not.toBe('allow');
    expect(await authorizePageRead(crowi, doc, manager._id, 'edit', { lifecycle: 'any' }, capture)).toBe('allow');
    expect(capture).not.toHaveBeenCalled();
    expect(await authorizePageRead(crowi, doc, manager._id, 'read', { lifecycle: 'any' }, capture)).toBe('allow');
    expect(capture).toHaveBeenCalledTimes(1);

    setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
    const legacy = jest.fn();
    const publicPage = await docOf(await pageUnder(null, { path: '/reuse/legacy' }));
    await authorizePageRead(crowi, publicPage, actor._id, 'read', { lifecycle: 'any' }, legacy);
    expect(legacy).toHaveBeenCalledWith(null);
  });

  it('captures from a revision read as well', async () => {
    const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
    const id = await pageUnder(head, { path: '/reuse/revision' });
    const capture = jest.fn();
    const authorized = await authorizeRevisionPage(crowi, id, actor._id, 'read', { lifecycle: 'any' }, capture);
    expect(authorized.decision).toBe('allow');
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('resolves afresh, to the answer it gives without a handle, when the handle does not fit', async () => {
    const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', manager._id, 'manage')]);
    const id = await pageUnder(head, { path: '/reuse/fit' });
    const other = await pageUnder(head, { path: '/reuse/other' });
    const doc = await docOf(id);
    const baseline = (await readCallerAccessForPages(crowi, [doc], manager._id, web)).get(hexOf(id));
    const asActor = (await readCallerAccessForPages(crowi, [doc], actor._id, web)).get(hexOf(id));

    const foreignActor = await authorizedHandle(doc, actor);
    const otherPage = await authorizedHandle(await docOf(other), manager);
    const stale = await authorizedHandle(doc, manager);

    for (const [handle, who, expected] of [
      [foreignActor, manager, baseline],
      [otherPage, manager, baseline],
      [stale, actor, asActor],
    ] as const) {
      const { value, count } = await reads(() => readCallerAccessForPages(crowi, [doc], who._id, web, undefined, handle));
      expect(count).toBeGreaterThan(0);
      expect(value.get(hexOf(id))).toEqual(expected);
    }

    // The page changed after the handle was captured: its evidence no longer matches, so nothing is reused.
    await collectionOf('pages').updateOne({ _id: id }, { $set: { accessGeneration: 2 } });
    const changedDoc = await docOf(id);
    const changed = await reads(() => readCallerAccessForPages(crowi, [changedDoc], manager._id, web, undefined, stale));
    expect(changed.count).toBeGreaterThan(0);
  });

  it('falls back when the authority version moved before the projection, and nulls every row when it moves during it', async () => {
    const head = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read')]);
    const id = await pageUnder(head, { path: '/reuse/authority' });
    const doc = await docOf(id);
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const handle = await authorizedHandle(doc, actor);

    setRequestAuthorityForTests(crowi, { mode: 'model', version: 2 });
    const moved = await reads(() => readCallerAccessForPages(crowi, [doc], actor._id, web, undefined, handle));
    expect(moved.count).toBeGreaterThan(0);
    expect(moved.value.get(hexOf(id))).not.toBeNull();

    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const same = await authorizedHandle(doc, actor);
    const reports: string[] = [];
    const authority = jest.requireActual<typeof import('./page-authorization-evaluator')>('./page-authorization-evaluator');
    let calls = 0;
    const real = authority.readRequestAuthority;
    jest.spyOn(authority, 'readRequestAuthority').mockImplementation((c) => {
      calls += 1;
      return calls >= 2 ? { mode: 'model', version: 9 } : real(c);
    });
    const result = await readCallerAccessForPages(crowi, [doc], actor._id, web, (code) => reports.push(code), same);
    expect(result.get(hexOf(id))).toBeNull();
    expect(reports).toContain('authority-changed');
  });

  it('refuses a context that this service did not create', () => {
    expect(() => modelHandleOfContext(crowi, {} as never)).toThrow();
  });
});
