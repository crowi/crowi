/**
 * Which pages of an import get a page access policy of their own and which inherit one, from the bindings each page
 * should hold. A pure function: the slots it assigns are the ones the caller allocated.
 */
import { type CanonicalBindingDigest, type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import { anchorCandidatePaths, segmentBase } from 'src/service/page-access/anchor-resolver';
import { compareUtf8 } from './plan-allocation';
import type { PlanRef, PolicyAllocation, TargetId } from './plan-types';

type InheritancePage = Readonly<{
  ref: PlanRef;
  pageId: TargetId;
  path: string;
  /** A chosen root: it holds its own policy, so nothing outside the import is inherited. */
  root: boolean;
  bindings: readonly CanonicalPageAccessBinding[];
  slot: PolicyAllocation;
}>;

type PolicyOwner = Readonly<{ pageId: TargetId; policyId: TargetId; bindingDigest: CanonicalBindingDigest }>;

type PlacedPage = Readonly<{ ref: PlanRef; pageId: TargetId; policyId: TargetId; own: boolean; anchorPageId: TargetId }>;

type ExplicitPolicy = PolicyAllocation &
  Readonly<{ bindingCount: number; bindings: readonly CanonicalPageAccessBinding[]; bindingDigest: CanonicalBindingDigest }>;

/** The policy a path inherits from the planned owners, resolved as `resolveNearestAnchor` resolves anchors. */
export function resolvePlannedInheritedPolicy(path: string, owners: ReadonlyMap<string, PolicyOwner>): PolicyOwner | null {
  for (const candidate of anchorCandidatePaths(path)) {
    const owner = owners.get(candidate);
    if (owner) return owner;
  }
  return null;
}

const depthOf = (path: string): number => segmentBase(path).split('/').length - 1;
const isPortal = (path: string): boolean => path.endsWith('/');

export function allocateExplicitImportPolicies(input: Readonly<{ pages: readonly InheritancePage[] }>): {
  pages: PlacedPage[];
  explicitPolicies: ExplicitPolicy[];
} {
  const ordered = input.pages
    .map((page) => ({ page, ...canonicalizeBindings(page.bindings) }))
    .sort(
      (a, b) =>
        depthOf(a.page.path) - depthOf(b.page.path) ||
        compareUtf8(segmentBase(a.page.path), segmentBase(b.page.path)) ||
        Number(isPortal(b.page.path)) - Number(isPortal(a.page.path)),
    );
  const byPath = new Map<string, (typeof ordered)[number]>();
  for (const entry of ordered) {
    const { path, slot, ref } = entry.page;
    if (segmentBase(path) === '') throw new Error('import access: the top page follows the default access');
    if (byPath.has(path)) throw new Error('import access: two pages share a path');
    if (slot.pageRef !== ref) throw new Error('import access: a policy slot belongs to another page');
    byPath.set(path, entry);
  }
  const rootBases = new Set(ordered.filter(({ page }) => page.root).map(({ page }) => segmentBase(page.path)));

  const owners = new Map<string, PolicyOwner>();
  const placed: PlacedPage[] = [];
  const explicitPolicies: ExplicitPolicy[] = [];
  for (const { page, sorted, digest } of ordered) {
    const { ref, pageId, path, slot } = page;
    const inherited = resolvePlannedInheritedPolicy(path, owners);
    const ordinaryTwin = isPortal(path) ? byPath.get(segmentBase(path)) : undefined;
    const own =
      page.root ||
      (isPortal(path) && rootBases.has(segmentBase(path))) ||
      inherited?.bindingDigest !== digest ||
      (ordinaryTwin !== undefined && ordinaryTwin.digest !== digest);
    if (own) {
      owners.set(path, { pageId, policyId: slot.policyId, bindingDigest: digest });
      explicitPolicies.push({ ...slot, bindingCount: sorted.length, bindings: sorted, bindingDigest: digest });
      placed.push({ ref, pageId, policyId: slot.policyId, own: true, anchorPageId: pageId });
    } else {
      const owner = inherited as PolicyOwner;
      placed.push({ ref, pageId, policyId: owner.policyId, own: false, anchorPageId: owner.pageId });
    }
  }

  // Re-resolved against the finished set: an own policy placed later must not change what an earlier page inherits.
  placed.forEach((result, index) => {
    if (result.own) return;
    const { page, digest } = ordered[index];
    const resolved = resolvePlannedInheritedPolicy(page.path, owners);
    if (resolved?.policyId !== result.policyId || resolved.bindingDigest !== digest) {
      throw new Error('import access: an inherited policy does not resolve to the planned one');
    }
  });
  return { pages: placed, explicitPolicies };
}
