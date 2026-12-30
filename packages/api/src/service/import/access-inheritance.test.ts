import { Types } from 'mongoose';
import { type CanonicalPageAccessBinding, canonicalizeBindings, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { insertHeadedPolicy } from 'src/models/page-access-policy';
import { readOwnAnchorPolicy, resolveNearestAnchor } from 'src/service/page-access/anchor-resolver';
import { validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import { clearCollections, createConfirmedSnapshot, hexOf, makeUser, newId, pageUnder, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { allocateExplicitImportPolicies, resolvePlannedInheritedPolicy } from './access-inheritance';
import type { PlanRef, PolicyAllocation } from './plan-types';

/**
 * AC-9: the planned placement against the real resolver. Each page is stored one at a time in the planned order, and
 * after every step the pages stored so far still resolve to the policy the plan records for them.
 */

/** Which of two access levels a page wants: `a` is the root's, `b` differs from it. */
type Want = 'a' | 'b';
type Spec = { path: string; want: Want; root?: boolean; own: boolean; from?: string };

let managerHex: LowercaseObjectIdHex;
let otherHex: LowercaseObjectIdHex;

const bindingsFor = (want: Want): CanonicalPageAccessBinding[] => [
  { principalType: 'user', principalId: managerHex, level: 'manage' },
  ...(want === 'b' ? [{ principalType: 'user' as const, principalId: otherHex, level: 'read' as const }] : []),
];

const slotFor = (ref: PlanRef): PolicyAllocation =>
  ({
    pageRef: ref,
    policyId: hexOf(newId()),
    headRevision: hexOf(newId()),
    manifestId: hexOf(newId()),
    operationId: hexOf(newId()),
    idempotencyKey: `key-${ref}`,
  }) as PolicyAllocation;

const inputFor = (specs: readonly Spec[]) =>
  specs.map((spec, index) => {
    const ref = `page/${index}` as PlanRef;
    return { ref, pageId: hexOf(newId()), path: spec.path, root: spec.root ?? false, bindings: bindingsFor(spec.want), slot: slotFor(ref) };
  });

async function publishSlot(policy: PolicyAllocation, pageId: Types.ObjectId, bindings: readonly CanonicalPageAccessBinding[]) {
  const validation = await validatePageAccessBindings(crowi, bindings);
  if (validation.kind !== 'ok') throw new Error(`bindings rejected: ${JSON.stringify(validation)}`);
  const policyId = new Types.ObjectId(policy.policyId);
  const scope = { kind: 'page' as const, anchorPageId: pageId };
  const snapshot = await createConfirmedSnapshot(crowi, {
    policyId,
    policyRevision: policy.headRevision as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: null,
    bindings: validation.bindings,
    scope: { ...scope, publisher: 'system' },
  });
  if (snapshot.kind !== 'complete') throw new Error(`snapshot not complete: ${snapshot.kind}`);
  const inserted = await insertHeadedPolicy(crowi, { policyId, scope, snapshotRef: snapshot.ref });
  if (inserted.kind !== 'inserted') throw new Error(`policy not inserted: ${inserted.kind}`);
  return inserted.policy;
}

async function placeAndVerify(specs: readonly Spec[]) {
  const pages = inputFor(specs);
  const plan = allocateExplicitImportPolicies({ pages });
  const byRef = new Map(pages.map((page) => [page.ref, page]));
  const pathOf = (ref: PlanRef) => (byRef.get(ref) as (typeof pages)[number]).path;
  const pathById = new Map(pages.map((page) => [page.pageId, page.path]));

  // The plan records what the hand-written expectation says.
  const planned = new Map(plan.pages.map((page) => [pathOf(page.ref), page]));
  for (const spec of specs) {
    const page = planned.get(spec.path);
    if (!page) throw new Error(`no plan for ${spec.path}`);
    expect([spec.path, page.own]).toEqual([spec.path, spec.own]);
    expect([spec.path, pathById.get(page.anchorPageId)]).toEqual([spec.path, spec.own ? spec.path : spec.from]);
  }

  const policies = new Map(plan.explicitPolicies.map((policy) => [policy.policyId, policy]));
  const stored: typeof plan.pages = [];
  for (const page of plan.pages) {
    const _id = new Types.ObjectId(page.pageId);
    const policy = policies.get(page.policyId);
    if (!policy) throw new Error('unknown policy');
    if (page.own) await publishSlot(policy, _id, policy.bindings);
    await pageUnder(null, { _id, path: pathOf(page.ref), effectiveAccessPolicyId: new Types.ObjectId(page.policyId), accessGeneration: 1 });
    stored.push(page);

    for (const earlier of stored) {
      const pageId = new Types.ObjectId(earlier.pageId);
      if (earlier.own) {
        const head = await readOwnAnchorPolicy(crowi, { _id: pageId, effectiveAccessPolicyId: new Types.ObjectId(earlier.policyId) });
        expect([pathOf(earlier.ref), head?._id.toHexString()]).toEqual([pathOf(earlier.ref), earlier.policyId]);
      } else {
        const resolved = await resolveNearestAnchor(crowi, pathOf(earlier.ref));
        if (resolved.kind !== 'ok') throw new Error(`unresolved ${pathOf(earlier.ref)}: ${resolved.code}`);
        expect([pathOf(earlier.ref), resolved.anchor.policy._id.toHexString(), resolved.anchor.anchorPageId?.toHexString()]).toEqual([
          pathOf(earlier.ref),
          earlier.policyId,
          earlier.anchorPageId,
        ]);
      }
    }
  }
}

describe('AC-9: inheritance and placement', () => {
  beforeAll(async () => {
    const [manager, other] = [await makeUser(crowi), await makeUser(crowi)];
    managerHex = hexOf(manager._id) as LowercaseObjectIdHex;
    otherHex = hexOf(other._id) as LowercaseObjectIdHex;
  });

  afterEach(async () => {
    await clearCollections('pages');
    await resetNonRootPolicies();
  });

  it('inherits across missing intermediate pages, stops at a different access and never treats /b as above /bc', async () => {
    await placeAndVerify([
      { path: '/imp/', want: 'a', root: true, own: true },
      { path: '/imp/x/y', want: 'a', own: false, from: '/imp/' },
      { path: '/imp/b', want: 'b', own: true },
      { path: '/imp/bc', want: 'a', own: false, from: '/imp/' },
      { path: '/imp/b/c', want: 'b', own: false, from: '/imp/b' },
      { path: '/imp/b/d', want: 'a', own: true },
      { path: '/imp/b/d/e', want: 'a', own: false, from: '/imp/b/d' },
    ]);
  });

  it('places portal and ordinary pairs, equal and differing', async () => {
    await placeAndVerify([
      { path: '/imp/', want: 'a', root: true, own: true },
      // Both equal the outer access.
      { path: '/imp/s', want: 'a', own: false, from: '/imp/' },
      { path: '/imp/s/', want: 'a', own: false, from: '/imp/' },
      { path: '/imp/s/child', want: 'a', own: false, from: '/imp/' },
      // The ordinary page differs, so the portal holds the outer access itself.
      { path: '/imp/t', want: 'b', own: true },
      { path: '/imp/t/', want: 'a', own: true },
      { path: '/imp/t/child', want: 'a', own: false, from: '/imp/t/' },
      // The portal differs and the ordinary page follows it.
      { path: '/imp/u', want: 'b', own: false, from: '/imp/u/' },
      { path: '/imp/u/', want: 'b', own: true },
      { path: '/imp/u/child', want: 'b', own: false, from: '/imp/u/' },
      // The portal differs and the ordinary page keeps the outer access.
      { path: '/imp/v', want: 'a', own: true },
      { path: '/imp/v/', want: 'b', own: true },
      { path: '/imp/v/child', want: 'b', own: false, from: '/imp/v/' },
    ]);
  });

  it.each(['a', 'b'] as const)('gives the portal twin of an ordinary root its own policy (portal wants %s)', async (portal) => {
    await placeAndVerify([
      { path: '/a', want: 'a', root: true, own: true },
      { path: '/a/', want: portal, own: true },
      { path: '/a/child', want: portal, own: false, from: '/a/' },
    ]);
  });

  it('lets the ordinary twin of a portal root follow it, or hold its own access', async () => {
    await placeAndVerify([
      { path: '/r/', want: 'a', root: true, own: true },
      { path: '/r', want: 'a', own: false, from: '/r/' },
    ]);
    await clearCollections('pages');
    await resetNonRootPolicies();
    await placeAndVerify([
      { path: '/r/', want: 'a', root: true, own: true },
      { path: '/r', want: 'b', own: true },
    ]);
  });

  it('reports each own policy with its canonical bindings and slot, in placement order whatever the input order', () => {
    const pages = inputFor([
      { path: '/imp/b', want: 'b', own: true },
      { path: '/imp/', want: 'a', root: true, own: true },
    ]);
    const plan = allocateExplicitImportPolicies({ pages });
    expect(plan.pages.map((page) => page.ref)).toEqual([pages[1].ref, pages[0].ref]);
    expect(plan.explicitPolicies[0]).toEqual({
      ...pages[1].slot,
      bindingCount: 1,
      bindings: canonicalizeBindings(pages[1].bindings).sorted,
      bindingDigest: canonicalizeBindings(pages[1].bindings).digest,
    });
    expect(allocateExplicitImportPolicies({ pages: [...pages].reverse() })).toEqual(plan);
  });

  it('resolves a planned owner as the portal before the page, at the deepest level', () => {
    const owner = (id: string) => ({ pageId: id, policyId: id, bindingDigest: canonicalizeBindings([]).digest });
    const owners = new Map([
      ['/a', owner('1')],
      ['/a/', owner('2')],
      ['/a/b', owner('3')],
    ]);
    expect(resolvePlannedInheritedPolicy('/a/x', owners)?.policyId).toBe('2');
    expect(resolvePlannedInheritedPolicy('/a/b/c', owners)?.policyId).toBe('3');
    expect(resolvePlannedInheritedPolicy('/ab', owners)).toBeNull();
  });
});
