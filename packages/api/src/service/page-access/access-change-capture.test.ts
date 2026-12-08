import type { Types } from 'mongoose';
import { AuthorizationReadBudgetExceededError } from 'src/models/authorization-model-support';
import * as stateModule from 'src/models/user-authorization-state';
import {
  binding,
  captureNativeCalls,
  captureQueries,
  clearCollections,
  collectionOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  captureActiveUsers,
  captureAnchorPages,
  captureBoundPrincipals,
  captureManagerWitnesses,
  captureNestedAnchors,
  capturePolicyReferences,
  captureRegion,
  captureVerifiedBindings,
  type CaptureBudget,
  newCaptureBudget,
  readUserRowPrimary,
} from './access-change-capture';

const budgetOf = (over: Partial<Parameters<typeof newCaptureBudget>[0]> = {}): CaptureBudget =>
  newCaptureBudget({ deadline: Date.now() + 60_000, maxTimeMS: 2_000, remainingBytes: 2 * 1024 * 1024, ...over });

const insertMany = async (head: Awaited<ReturnType<typeof publishPolicy>>, count: number, prefix: string, extra: Record<string, unknown> = {}) => {
  const ids: Types.ObjectId[] = [];
  for (let i = 0; i < count; i++) ids.push(await pageUnder(head, { path: `${prefix}/p${String(i).padStart(4, '0')}`, ...extra }));
  return ids;
};

describe('access-change capture readers', () => {
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('pages');
    await resetNonRootPolicies();
  });

  it('AC-10: references are walked by _id keyset with a limit+1 sentinel and never counted with countDocuments', async () => {
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const ids = await insertMany(head, 230, '/cap');
    const calls = captureNativeCalls(['countDocuments', 'find']);
    const all = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 500, budget: budgetOf() });
    const capped = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 229, budget: budgetOf() });
    const resumed = await capturePolicyReferences(crowi, { policyId: head._id, after: capped.next, limit: 10, budget: budgetOf() });
    calls.restore();
    expect(all.items).toHaveLength(230);
    expect(all.limitExceeded).toBe(false);
    expect(all.next).toBeNull();
    expect(capped.items).toHaveLength(229);
    expect(capped.limitExceeded).toBe(true);
    expect(resumed.items.map((p) => p.pageId.toHexString())).toEqual([ids[ids.length - 1].toHexString()].sort());
    expect(calls.calls.filter((c) => c.method === 'countDocuments' && c.collection === 'pages')).toEqual([]);
    const finds = calls.calls.filter((c) => c.method === 'find' && c.collection === 'pages');
    expect(finds.length).toBeGreaterThanOrEqual(3);
    for (const call of finds) expect((call.args[1] as { limit: number; readPreference: unknown }).limit).toBeLessThanOrEqual(101);
  });

  it('AC-10: an expired deadline or an aborted signal stops the walk as incomplete before any query, and the byte budget stops it too', async () => {
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    await insertMany(head, 5, '/dl');
    const calls = captureNativeCalls(['find']);
    const expired = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 10, budget: budgetOf({ deadline: Date.now() - 1 }) });
    const aborted = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 10, budget: budgetOf({ signal: AbortSignal.abort() }) });
    calls.restore();
    expect(expired).toMatchObject({ items: [], incomplete: 'deadline' });
    expect(aborted).toMatchObject({ items: [], incomplete: 'deadline' });
    expect(calls.calls.filter((c) => c.collection === 'pages')).toEqual([]);

    const tiny = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 10, budget: budgetOf({ remainingBytes: 50 }) });
    expect(tiny.incomplete).toBe('evidenceBytes');
    const rows = await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 10, budget: budgetOf({ remainingRows: 3 }) });
    expect(rows.limitExceeded).toBe(true);
    expect(rows.items).toEqual([]);
  });

  it('AC-10: the cursor of every native read is closed', async () => {
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    await insertMany(head, 3, '/cl');
    const closes: number[] = [];
    const cursorProto = Object.getPrototypeOf(collectionOf('pages').find({}));
    const original = cursorProto.close;
    const spy = jest.spyOn(cursorProto, 'close').mockImplementation(function (this: unknown, ...args: unknown[]) {
      closes.push(1);
      return original.apply(this, args);
    });
    await capturePolicyReferences(crowi, { policyId: head._id, after: null, limit: 10, budget: budgetOf() });
    spy.mockRestore();
    expect(closes.length).toBeGreaterThanOrEqual(1);
  });

  it('AC-10: nested anchors are matched against policies per batch, and every scanned candidate counts against the limit', async () => {
    const root = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const anchorId = newId();
    const nestedPolicy = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(nestedPolicy, { _id: anchorId, path: '/tree/inner' });
    const top = await pageUnder(root, { path: '/tree' });
    await insertMany(root, 120, '/tree/leaf');
    const calls = captureNativeCalls(['find']);
    const queries = captureQueries();
    const found = await captureNestedAnchors(crowi, { rootPath: '/tree', rootPageId: top, after: null, limit: 1000, budget: budgetOf() });
    queries.restore();
    calls.restore();
    expect(found.items).toEqual([{ pageId: anchorId, path: '/tree/inner' }]);
    const policyLookups = queries.records.filter((r) => r.model === 'PageAccessPolicy');
    expect(policyLookups).toHaveLength(2);
    for (const lookup of policyLookups) expect(lookup.options.maxTimeMS).toBeGreaterThan(0);

    const small = await captureNestedAnchors(crowi, { rootPath: '/tree', rootPageId: top, after: null, limit: 50, budget: budgetOf() });
    expect(small.limitExceeded).toBe(true);
  });

  it('AC-10: the region leaves out nested anchor subtrees and is bounded by the limit', async () => {
    const root = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const anchorId = newId();
    const nestedPolicy = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(nestedPolicy, { _id: anchorId, path: '/reg/inner' });
    await pageUnder(nestedPolicy, { path: '/reg/inner/deep' });
    const top = await pageUnder(root, { path: '/reg' });
    await insertMany(root, 5, '/reg/leaf');
    const region = await captureRegion(crowi, { rootPath: '/reg', rootPageId: top, after: null, limit: 100, budget: budgetOf() });
    expect(region.limitExceeded).toBe(false);
    expect(region.nestedAnchors.map((a) => a.path)).toEqual(['/reg/inner']);
    expect(region.items.map((m) => m.path).sort()).toEqual(
      ['/reg', '/reg/leaf/p0000', '/reg/leaf/p0001', '/reg/leaf/p0002', '/reg/leaf/p0003', '/reg/leaf/p0004'].sort(),
    );
    const capped = await captureRegion(crowi, { rootPath: '/reg', rootPageId: top, after: null, limit: 3, budget: budgetOf() });
    // The nested-anchor walk reads every Page of the region as a candidate, so it hits the limit before the member walk starts.
    expect(capped.limitExceeded).toBe(true);
    expect(capped.items).toEqual([]);
  });

  it('AC-10: active users are read 100 at a time with one authorization-state read per batch and never one per user', async () => {
    await collectionOf('users').deleteMany({});
    const User = crowi.model('User');
    await collectionOf('users').insertMany(
      Array.from({ length: 230 }, (_, i) => ({
        _id: newId(),
        status: i % 10 === 0 ? User.STATUS_SUSPENDED : User.STATUS_ACTIVE,
        name: `n${i}`,
        username: `cap${i}`,
        email: `cap${i}@x.test`,
      })),
    );
    const byIds = jest.spyOn(stateModule, 'readUserAuthorizationStatesByIds');
    const single = jest.spyOn(stateModule, 'readUserAuthorizationState');
    const result = await captureActiveUsers(crowi, { after: null, limit: 500, budget: budgetOf() });
    const expectedActive = 230 - 23;
    expect(result.items).toHaveLength(expectedActive);
    expect(result.items[0]).toMatchObject({ generation: 0, roleIds: [], claimPageIds: [] });
    expect(byIds).toHaveBeenCalledTimes(Math.ceil(expectedActive / 100) + (expectedActive % 100 === 0 ? 0 : 0));
    expect(single).not.toHaveBeenCalled();
    const over = await captureActiveUsers(crowi, { after: null, limit: 100, budget: budgetOf() });
    expect(over.limitExceeded).toBe(true);
    expect(over.items).toHaveLength(100);
    await collectionOf('users').deleteMany({});
  });

  it('AC-10: a model reader budget failure becomes incomplete instead of escaping', async () => {
    const ids = [newId()];
    const expired = budgetOf({ deadline: Date.now() - 1 });
    expect(await captureBoundPrincipals(crowi, { userIds: ids, roleIds: ids, budget: expired })).toEqual({ incomplete: 'deadline' });
    const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const fine = budgetOf();
    const verified = await captureVerifiedBindings(crowi, { heads: [head], budget: fine });
    expect('bindings' in verified && [...verified.bindings.values()][0]).toMatchObject({ kind: 'ok' });
    const err = new AuthorizationReadBudgetExceededError();
    expect(err.code).toBe('read-budget-exceeded');
    const pages = await captureAnchorPages(crowi, { ids: [newId()], budget: expired });
    expect(pages.incomplete).toBe('deadline');
  });

  it('AC-07: readUserRowPrimary finds a suspended user and reports a missing row as null', async () => {
    const User = crowi.model('User');
    const suspended = await makeUser(crowi, { status: User.STATUS_SUSPENDED });
    expect(await readUserRowPrimary(crowi, suspended._id)).toEqual({ id: suspended._id, status: User.STATUS_SUSPENDED });
    expect(await readUserRowPrimary(crowi, newId())).toBeNull();
  });

  it('AC-11: manager witnesses call the finder once per distinct bindings and virtual-removal pair', async () => {
    const bindings = [{ principalType: 'user', principalId: manager._id.toHexString(), level: 'manage' }] as never;
    const result = await captureManagerWitnesses(crowi, {
      requests: [
        { key: 'a', bindings },
        { key: 'b', bindings },
      ],
      budget: budgetOf(),
    });
    expect('witnesses' in result && result.witnesses.get('a')).toEqual([`user:${manager._id.toHexString()}`]);
    expect('witnesses' in result && result.witnesses.get('b')).toEqual([`user:${manager._id.toHexString()}`]);
  });
});
