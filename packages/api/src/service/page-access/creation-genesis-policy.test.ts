import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, clearCollections, collectionOf, hexOf, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { planImport } from 'src/test/import-creation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { ImportCreationContextError } from './import-creation';

/** AC-9 / AC-25: the own policy a Page is born with is exactly the planned one, once, and never another head. */

describe('creation genesis policy', () => {
  let creator: { _id: import('mongoose').Types.ObjectId };
  let reader: { _id: import('mongoose').Types.ObjectId };

  beforeAll(async () => {
    creator = await makeUser(crowi);
    reader = await makeUser(crowi);
  });

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages');
    await crowi.model('Revision').collection.deleteMany({});
    await resetNonRootPolicies();
  });

  const headOf = (pageId: import('mongoose').Types.ObjectId) => readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId });
  const policies = () => collectionOf('pageaccesspolicies').countDocuments({ scopeKey: { $ne: 'root' } });

  it('publishes exactly the planned bindings, with no grant for the creator, and converges on replay', async () => {
    const plan = await planImport({ path: '/g/own', creatorId: creator._id, own: [binding('user', reader._id, 'manage')] });
    await plan.prepare();
    const first = await plan.genesis();
    expect(first.kind).toBe('ready');
    const head = await headOf(plan.pageId);
    if (!head) throw new Error('no head');
    expect((await readCurrentPolicyGrants(crowi, head)).map((grant) => ({ ...grant }))).toEqual([
      { principalType: 'user', principalId: hexOf(reader._id), level: 'manage' },
    ]);
    const manifests = await collectionOf('pageaccesssnapshotmanifests').countDocuments({});

    expect((await plan.genesis()).kind).toBe('ready');
    expect(await policies()).toBe(1);
    expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({})).toBe(manifests);
    expect((await headOf(plan.pageId))?.headRevision).toBe(head.headRevision);
    // The Page still points at no policy before its publication.
    expect((await collectionOf('pages').findOne({ _id: plan.pageId }))?.effectiveAccessPolicyId).toBeNull();
  });

  it('asks for the exact managerless confirmation the plan carries', async () => {
    const own = [binding('user', reader._id, 'read')];
    const unconfirmed = await planImport({ path: '/g/managerless', creatorId: creator._id, own });
    await unconfirmed.prepare();
    expect(await unconfirmed.genesis()).toMatchObject({ kind: 'destructive-confirmation-required', reason: 'no-actionable-manager' });
    expect(await policies()).toBe(0);

    const confirmed = await planImport({ path: '/g/confirmed', creatorId: creator._id, own, managerlessConfirmed: true });
    await confirmed.prepare();
    expect((await confirmed.genesis()).kind).toBe('ready');
  });

  it.each([
    ['a confirmation the plan does not carry', { confirmation: { destructive: true, digest: 'x', reason: 'no-actionable-manager' } }],
    ['a publisher', { publisher: { actorId: newId() } }],
    ['another policy id', { policyId: newId() }],
    ['another head revision', { headRevision: 'a'.repeat(24) }],
    ['another Page', { pageId: newId() }],
  ])('refuses %s and writes nothing', async (_name, patch) => {
    const plan = await planImport({ path: '/g/refused', creatorId: creator._id, own: [binding('user', reader._id, 'manage')] });
    await plan.prepare();
    await expect(plan.genesis({ ...plan.genesisInput(), ...(patch as object) })).rejects.toThrow(ImportCreationContextError);
    expect(await policies()).toBe(0);
  });

  it('refuses a Page that is not prepared, and never adopts or replaces a head already standing for the Page', async () => {
    const own = [binding('user', reader._id, 'manage')];
    const unprepared = await planImport({ path: '/g/unprepared', creatorId: creator._id, own });
    await expect(unprepared.genesis()).rejects.toThrow(ImportCreationContextError);

    const plan = await planImport({ path: '/g/foreign', creatorId: creator._id, own });
    await plan.prepare();
    const foreign = await publishPolicy(crowi, [binding('user', creator._id, 'manage')], { kind: 'page', anchorPageId: plan.pageId });
    expect(await plan.genesis()).toEqual({ kind: 'conflict' });
    expect((await headOf(plan.pageId))?.headRevision).toBe(foreign.headRevision);
    expect(await plan.publish()).toEqual({ kind: 'pending', pageId: plan.pageId, code: 'indeterminate' });
    expect((await collectionOf('pages').findOne({ _id: plan.pageId }))?.creationReceipt?.state).toBe('prepared');
  });

  it('reports a head whose scope contradicts itself as one it cannot use', async () => {
    const plan = await planImport({ path: '/g/broken', creatorId: creator._id, own: [binding('user', reader._id, 'manage')] });
    await plan.prepare();
    expect((await plan.genesis()).kind).toBe('ready');
    await collectionOf('pageaccesspolicies').updateOne({ scopeKey: `page:${hexOf(plan.pageId)}` }, { $set: { anchorPageId: newId() } });
    expect(await plan.genesis()).toEqual({ kind: 'conflict' });
    expect(await plan.publish()).toEqual({ kind: 'pending', pageId: plan.pageId, code: 'indeterminate' });
  });
});
