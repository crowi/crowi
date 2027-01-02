/**
 * Whether what was read back after an import is the access that was planned: the same actors, Roles, policies and
 * pointers, and the same level for every proven subject. A pure comparison; it issues no authorization handle.
 */
import { type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import type { AccessActorFact, AccessPolicyFact, AccessRoleFact, Level } from './access-types';
import { compareUtf8 } from './plan-allocation';
import type { PlanRef, TargetId } from './plan-types';

export type StoredAccessPage = Readonly<{ ref: PlanRef; pageId: TargetId; policyId: TargetId; own: boolean; anchorPageId: TargetId | null }>;

export type ExpectedStoredAccess = Readonly<{
  actors: readonly AccessActorFact[];
  /** Includes the one `implicit-all` Role: `verifyStoredAccess` throws without it. */
  roles: readonly AccessRoleFact[];
  policies: readonly Readonly<{
    policyId: TargetId;
    headRevision: TargetId;
    anchorPageId: TargetId;
    bindings: readonly CanonicalPageAccessBinding[];
  }>[];
  pages: readonly StoredAccessPage[];
  proofs: readonly Readonly<{
    policyId: TargetId;
    subjects: readonly Readonly<{ userId: TargetId | null; roleIds: readonly TargetId[]; level: Level }>[];
  }>[];
}>;

export type StoredAccessFacts = Readonly<{
  actors: readonly AccessActorFact[];
  roles: readonly AccessRoleFact[];
  policies: readonly AccessPolicyFact[];
  pages: readonly StoredAccessPage[];
}>;

const KINDS = ['actor', 'role', 'policy', 'page', 'level'] as const;
type Mismatch = Readonly<{ kind: (typeof KINDS)[number]; id: TargetId; field: string }>;

export type AccessVerificationResult = Readonly<{ kind: 'matches' }> | Readonly<{ kind: 'changed'; mismatches: readonly Mismatch[] }>;

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
};

export function verifyStoredAccess(expected: ExpectedStoredAccess, actual: StoredAccessFacts): AccessVerificationResult {
  const mismatches = new Map<string, Mismatch>();
  const report = (kind: Mismatch['kind'], id: TargetId, field: string) => mismatches.set(JSON.stringify([kind, id, field]), { kind, id, field });

  /** W-1: both sides name the same ids once each; the pairs are what remains to compare field by field. */
  const pair = <T>(kind: Mismatch['kind'], want: readonly T[], got: readonly T[], idOf: (item: T) => TargetId): [T, T][] => {
    const index = (items: readonly T[]) => {
      const found = new Map<TargetId, T>();
      for (const item of items) {
        const id = idOf(item);
        if (found.has(id)) report(kind, id, 'duplicate');
        found.set(id, item);
      }
      return found;
    };
    const wanted = index(want);
    const stored = index(got);
    for (const id of stored.keys()) if (!wanted.has(id)) report(kind, id, 'unexpected');
    const pairs: [T, T][] = [];
    for (const [id, item] of wanted) {
      const other = stored.get(id);
      if (other === undefined) report(kind, id, 'missing');
      else pairs.push([item, other]);
    }
    return pairs;
  };

  for (const [want, got] of pair('actor', expected.actors, actual.actors, (actor) => actor.userId)) {
    for (const field of ['status', 'generation'] as const) if (want[field] !== got[field]) report('actor', want.userId, field);
    for (const field of ['roleIds', 'claimPageIds'] as const) if (!sameSet(want[field], got[field])) report('actor', want.userId, field);
  }
  for (const [want, got] of pair('role', expected.roles, actual.roles, (role) => role.roleId)) {
    for (const field of ['membership', 'protected'] as const) if (want[field] !== got[field]) report('role', want.roleId, field);
  }

  const storedPolicies = new Map(actual.policies.map((policy) => [policy.policyId, policy]));
  pair<Readonly<{ policyId: TargetId }>>('policy', expected.policies, actual.policies, (policy) => policy.policyId);
  for (const want of expected.policies) {
    const got = storedPolicies.get(want.policyId);
    if (!got) continue;
    if (got.headRevision !== want.headRevision) report('policy', want.policyId, 'headRevision');
    if (got.anchorPageId !== want.anchorPageId) report('policy', want.policyId, 'anchorPageId');
    if (got.authorizationEpoch !== 1) report('policy', want.policyId, 'authorizationEpoch');
    const storedDigest = canonicalizeBindings(got.bindings).digest;
    if (storedDigest !== got.digest) report('policy', want.policyId, 'digest');
    if (storedDigest !== canonicalizeBindings(want.bindings).digest) report('policy', want.policyId, 'bindings');
  }

  for (const [want, got] of pair('page', expected.pages, actual.pages, (page) => page.pageId)) {
    for (const field of ['policyId', 'own', 'anchorPageId'] as const) if (want[field] !== got[field]) report('page', want.pageId, field);
    if (got.own && got.anchorPageId !== got.pageId) report('page', want.pageId, 'anchorPageId');
  }

  // W-4: every proven subject, evaluated again on the stored bindings and the stored memberships.
  const everyoneIds = expected.roles.filter((role) => role.membership === 'implicit-all').map((role) => role.roleId);
  if (everyoneIds.length !== 1) throw new Error('import access: exactly one Role must hold everyone');
  const storedActors = new Map(actual.actors.map((actor) => [actor.userId, actor]));
  for (const { policyId, subjects } of expected.proofs) {
    const policy = storedPolicies.get(policyId);
    for (const subject of subjects) {
      const stored = subject.userId === null ? undefined : storedActors.get(subject.userId);
      const roleIds = stored ? [...stored.roleIds, ...everyoneIds] : subject.roleIds;
      const level = policy ? evaluateBindingLevel({ userId: subject.userId, roleIds: new Set(roleIds), claimPageIds: new Set() }, policy.bindings, null) : null;
      if (level !== subject.level) report('level', policyId, stored ? stored.userId : `roles:${[...subject.roleIds].sort(compareUtf8).join(',')}`);
    }
  }

  if (mismatches.size === 0) return { kind: 'matches' };
  return {
    kind: 'changed',
    mismatches: [...mismatches.values()].sort(
      (a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || compareUtf8(a.id, b.id) || compareUtf8(a.field, b.field),
    ),
  };
}
