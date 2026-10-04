import type { Types } from 'mongoose';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { anchorCandidatePaths, authorizeStructuralPolicy, isWithinSegment, resolveNearestAnchor, scanRegion } from './anchor-resolver';

/**
 * AC-1 (R-1 / R-2): the anchor a path resolves to and the region an anchor governs. An anchor is a real Page whose
 * pointer names its own page-scope policy; the deepest one on the path wins, the root only when there is none, and a
 * candidate that cannot be read is never stepped over.
 */

const rootHead = async () => {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
};

/** A real Page at `path` that is an anchor: its pointer names its own page-scope policy. */
async function anchorAt(
  path: string,
  manager: Types.ObjectId,
  fields: Record<string, unknown> = {},
): Promise<{ pageId: Types.ObjectId; policyId: Types.ObjectId }> {
  const pageId = newId();
  const head = await publishPolicy(crowi, [binding('user', manager, 'manage')], { kind: 'page', anchorPageId: pageId });
  await pageUnder(head, { _id: pageId, path, ...fields });
  return { pageId, policyId: head._id };
}

describe('anchor resolver and region (AC-1)', () => {
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await clearCollections('pages');
    await resetNonRootPolicies();
  });

  it('compares paths by segment: a path, its portal twin and what lies below, never a sibling sharing a prefix', () => {
    expect(isWithinSegment('/a/b', '/a/b')).toBe(true);
    expect(isWithinSegment('/a/b/', '/a/b')).toBe(true);
    expect(isWithinSegment('/a/b/c', '/a/b/')).toBe(true);
    expect(isWithinSegment('/a/bc', '/a/b')).toBe(false);
    expect(isWithinSegment('/a', '/a/b')).toBe(false);
    expect(anchorCandidatePaths('/a/b/')).toEqual(['/a/b/', '/a/b', '/a/', '/a']);
    expect(anchorCandidatePaths('/')).toEqual([]);
  });

  it('resolves the deepest anchor on the path (the path itself included), skipping missing intermediate Pages', async () => {
    const outer = await anchorAt('/r1', manager._id);
    const inner = await anchorAt('/r1/x/y', manager._id);

    const deep = await resolveNearestAnchor(crowi, '/r1/x/y/z/w');
    expect(deep).toMatchObject({ kind: 'ok', anchor: { kind: 'anchor', anchorPath: '/r1/x/y' } });
    if (deep.kind === 'ok') expect(deep.anchor.policy._id.equals(inner.policyId)).toBe(true);

    const middle = await resolveNearestAnchor(crowi, '/r1/x');
    if (middle.kind !== 'ok') throw new Error('unresolved');
    expect(middle.anchor.anchorPageId?.equals(outer.pageId)).toBe(true);

    const self = await resolveNearestAnchor(crowi, '/r1/x/y');
    if (self.kind !== 'ok') throw new Error('unresolved');
    expect(self.anchor.anchorPageId?.equals(inner.pageId)).toBe(true);

    // Ignoring the inner anchor lands on the outer one, never on the inner by its own policy.
    const ignored = await resolveNearestAnchor(crowi, '/r1/x/y', { ignoreAnchorPageIds: [hexOf(inner.pageId)] });
    if (ignored.kind !== 'ok') throw new Error('unresolved');
    expect(ignored.anchor.anchorPageId?.equals(outer.pageId)).toBe(true);

    // A sibling sharing a prefix is not under the anchor.
    const sibling = await resolveNearestAnchor(crowi, '/r1x/child');
    expect(sibling).toMatchObject({ kind: 'ok', anchor: { kind: 'root' } });
  });

  it('prefers the longer stored path between a Page and its portal twin at the same depth', async () => {
    await anchorAt('/twin', manager._id);
    const portal = await anchorAt('/twin/', manager._id);
    const resolved = await resolveNearestAnchor(crowi, '/twin/child');
    if (resolved.kind !== 'ok') throw new Error('unresolved');
    expect(resolved.anchor.anchorPageId?.equals(portal.pageId)).toBe(true);
  });

  it('falls back to the root only when there is no candidate anchor', async () => {
    const root = await rootHead();
    await pageUnder(root, { path: '/plain' });
    const resolved = await resolveNearestAnchor(crowi, '/plain/child');
    expect(resolved).toMatchObject({ kind: 'ok', anchor: { kind: 'root', anchorPageId: null } });
    if (resolved.kind === 'ok') expect(resolved.anchor.policy._id.equals(root._id)).toBe(true);
  });

  it('a policy row alone is not an anchor: a Page pointing at an inherited policy, and a retained policy nobody points at, are skipped', async () => {
    const root = await rootHead();
    const retainedPage = newId();
    await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: retainedPage });
    // The Page of the retained policy points at the root: the policy row stays, the Page is no anchor.
    await pageUnder(root, { _id: retainedPage, path: '/retained' });
    expect(await resolveNearestAnchor(crowi, '/retained/child')).toMatchObject({ kind: 'ok', anchor: { kind: 'root' } });
  });

  it('never takes a trashed Page, a redirect stub (an empty target included) or a creation still at its internal path as an ancestor', async () => {
    await anchorAt('/gone', manager._id, { status: 'deleted' });
    await anchorAt('/stub', manager._id, { redirectTo: '/elsewhere' });
    await anchorAt('/empty-stub', manager._id, { redirectTo: '' });
    await anchorAt('/pending', manager._id, { accessPolicyTransition: { operationId: newId(), kind: 'creation', fence: 'x', sourceDigestInputs: {} } });
    for (const path of ['/gone/child', '/stub/child', '/empty-stub/child', '/pending/child']) {
      expect({ path, resolved: await resolveNearestAnchor(crowi, path) }).toMatchObject({ path, resolved: { kind: 'ok', anchor: { kind: 'root' } } });
    }
  });

  it('does not fall back to the root past a candidate whose pointer or head cannot be read', async () => {
    // A pointer that names no policy.
    await collectionOf('pages').insertOne({ _id: newId(), path: '/dangling', status: 'published', redirectTo: null, effectiveAccessPolicyId: newId() });
    expect(await resolveNearestAnchor(crowi, '/dangling/child')).toEqual({ kind: 'unavailable', code: 'policy-missing' });

    // An anchor whose head lost its manifest.
    const broken = await anchorAt('/broken', manager._id);
    const head = await collectionOf('pageaccesspolicies').findOne({ _id: broken.policyId });
    await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: broken.policyId, policyRevision: head?.headRevision });
    expect(await resolveNearestAnchor(crowi, '/broken/child')).toEqual({ kind: 'unavailable', code: 'manifest-incomplete' });

    // An anchor with no head at all.
    const headless = await anchorAt('/headless', manager._id);
    await collectionOf('pageaccesspolicies').updateOne({ _id: headless.policyId }, { $set: { headRevision: null } });
    expect(await resolveNearestAnchor(crowi, '/headless/child')).toEqual({ kind: 'unavailable', code: 'null-head' });
  });

  it('scans a region by segment in _id order with prepared creations on the same cursor, leaving nested anchors, stubs and trash out', async () => {
    const root = await rootHead();
    const anchor = await anchorAt('/region', manager._id);
    const inside = [
      await pageUnder(root, { path: '/region/' }),
      await pageUnder(root, { path: '/region/a' }),
      await pageUnder(root, { path: '/region/a/b' }),
      // A legacy Page that was never seeded is still a member: the scan does not ask for a revision.
      await pageUnder(root, { path: '/region/unseeded', revision: null }),
    ];
    await pageUnder(root, { path: '/regionx' });
    await pageUnder(root, { path: '/region/stub', redirectTo: '/region/a' });
    await pageUnder(root, { path: '/trash/region/old', status: 'deleted' });
    const nested = await anchorAt('/region/nested', manager._id);
    await pageUnder(root, { path: '/region/nested/deep' });
    const creation = await pageUnder(null, {
      path: `/_crowi-internal/creation/${hexOf(newId())}`,
      creationReceipt: { state: 'prepared', requestedPath: '/region/new' },
    });
    await pageUnder(null, { path: `/_crowi-internal/creation/${hexOf(newId())}`, creationReceipt: { state: 'prepared', requestedPath: '/regionx/new' } });

    const members: { id: string; kind: string }[] = [];
    let after: Types.ObjectId | null = null;
    do {
      const batch = await scanRegion(crowi, { rootPath: '/region', rootPageId: anchor.pageId, excludeNestedAnchors: true, after, limit: 2 });
      members.push(...batch.members.map((member) => ({ id: hexOf(member._id), kind: member.kind })));
      after = batch.next;
    } while (after);

    const ids = members.map((member) => member.id);
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids)).toEqual(new Set([hexOf(anchor.pageId), ...inside.map(hexOf), hexOf(creation)]));
    expect(members.find((member) => member.id === hexOf(creation))?.kind).toBe('creation');
    expect(ids).not.toContain(hexOf(nested.pageId));
  });

  it('authorizes a structural change only with MANAGE over every pre-change policy, decided on the actor own principals', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const other = await makeUser(crowi);
    const managed = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
    const readOnly = await publishPolicy(crowi, [binding('user', manager._id, 'read'), binding('user', other._id, 'manage')]);
    const claimOnly = await publishPolicy(crowi, [binding('linkClaimant', '*', 'edit'), binding('user', other._id, 'manage')]);

    expect(await authorizeStructuralPolicy(crowi, { actorId: manager._id, targets: [{ policy: managed }] })).toEqual({ kind: 'allow' });
    expect(await authorizeStructuralPolicy(crowi, { actorId: manager._id, targets: [{ policy: managed }, { policy: readOnly }] })).toEqual({
      kind: 'deny',
      decision: 'deny-forbidden',
    });
    // A link claim never counts towards authority over a policy.
    expect(await authorizeStructuralPolicy(crowi, { actorId: manager._id, targets: [{ policy: claimOnly }] })).toEqual({
      kind: 'deny',
      decision: 'deny-hidden',
    });

    // Under legacy authority each member's own ACL decides, with the existing rule.
    setRequestAuthorityForTests(crowi, null);
    expect(
      await authorizeStructuralPolicy(crowi, { actorId: manager._id, targets: [{ legacy: { grant: 4, creator: other._id, grantedUsers: [other._id] } }] }),
    ).toEqual({ kind: 'deny', decision: 'deny-forbidden' });
    expect(await authorizeStructuralPolicy(crowi, { actorId: manager._id, targets: [{ legacy: { grant: 1, creator: other._id, grantedUsers: [] } }] })).toEqual(
      { kind: 'allow' },
    );
  });
});
