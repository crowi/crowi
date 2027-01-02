/**
 * What the access check reads: the permission records of the sealed bundle and the authorization facts of the target,
 * and the universe of actors and Roles the computation runs over. Bodies and evidence are never held.
 */

import { UserPublicStatus } from '@crowi/api-contract';
import {
  type BundleRef,
  type Coverage,
  canonicalJson,
  type HistoryAccess,
  ImportBundleError,
  type ImportExpectedAccess,
  type ImportPermissionBinding,
  IndexBudget,
  indexEntryCharge,
  type JsonValue,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
} from '@crowi/import-contract';
import type { ExistingAccessPage, ImportAccessTargetReader } from 'src/repository/import-access-target-repository';
import { hasRecordedSignedInAccess } from './access-computation';
import type { AccessActorFact, AccessRoleFact, AccessUniverse, SourceAccess } from './access-types';
import type { AccessFacts, ExistingAccessScope } from './plan-access-types';
import { compareUtf8, importIssue, personUserId, roleIdOf, sortByRef } from './plan-allocation';
import { type BundleInput, IMPORT_PLAN_LIMITS, type ImportTargetDraft, type PlanIssue, type PlanRef, type TargetId } from './plan-types';

export type AccessLimits = Readonly<{ planBytes?: number; planJsonNodes?: number; planWorkingBytes?: number }>;

const jsonNodes = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) return 1;
  if (Array.isArray(value)) return value.reduce((total: number, item) => total + jsonNodes(item), 1);
  return Object.values(value).reduce((total: number, item) => total + 1 + jsonNodes(item), 1);
};

/**
 * The working memory the access check holds, and the size its contribution would take in the plan. A contribution over
 * the plan's bounds stops the check before the remaining pages are computed.
 */
export class AccessBudget {
  private readonly working: IndexBudget;
  private readonly workingLimit: number;
  private readonly planBytes: number;
  private readonly planJsonNodes: number;
  private bytes = 0;
  private nodes = 0;

  constructor(limits: AccessLimits = {}) {
    this.workingLimit = limits.planWorkingBytes ?? IMPORT_PLAN_LIMITS.planWorkingBytes;
    this.planBytes = limits.planBytes ?? IMPORT_PLAN_LIMITS.planBytes;
    this.planJsonNodes = limits.planJsonNodes ?? IMPORT_PLAN_LIMITS.planJsonNodes;
    this.working = new IndexBudget(this.workingLimit);
  }

  hold(...strings: string[]): void {
    try {
      this.working.charge(indexEntryCharge(...strings));
    } catch {
      throw new ImportBundleError('import.bound.exceeded', { field: 'planWorkingBytes', limit: this.workingLimit });
    }
  }

  /** A value that goes into the contribution. */
  contribute(value: unknown): void {
    const bytes = canonicalJson(value as JsonValue, this.planBytes, this.planJsonNodes).length;
    this.bytes += bytes + 1;
    this.nodes += jsonNodes(value);
    if (this.bytes > this.planBytes) throw new ImportBundleError('import.bound.exceeded', { field: 'planBytes', limit: this.planBytes });
    if (this.nodes > this.planJsonNodes) throw new ImportBundleError('import.bound.exceeded', { field: 'planJsonNodes', limit: this.planJsonNodes });
    this.hold(typeof value === 'string' ? value : '');
  }
}

export const protectName = (name: string): string => (name.includes('@') ? '' : name);

// ---------------------------------------------------------------------------------------------
// The bundle
// ---------------------------------------------------------------------------------------------

export type AttachmentSource = Readonly<{ ref: BundleRef<'attachment'>; access: SourceAccess }>;
export type RevisionSource = Readonly<{ ref: BundleRef<'revision'>; current: boolean; hasRecord: boolean; access: SourceAccess }>;

export type PageSource = Readonly<{
  ref: BundleRef<'page'>;
  title: string;
  historyAccess: HistoryAccess;
  access: SourceAccess;
  attachments: AttachmentSource[];
  revisions: RevisionSource[];
}>;

export type AccessSources = Readonly<{
  pages: ReadonlyMap<BundleRef<'page'>, PageSource>;
  attachments: ReadonlyMap<BundleRef<'attachment'>, BundleRef<'page'>>;
  sourceRoles: ReadonlyMap<BundleRef<'person'>, readonly BundleRef<'role'>[]>;
  recordedAccessEligible: boolean;
  historyAvailable: boolean;
}>;

type PolicyValue = Readonly<{ coverage: Coverage; expectedAccess: ImportExpectedAccess | null; bindings: readonly ImportPermissionBinding[] }>;

const COVERAGE_RANK: Record<Coverage, number> = { absent: 0, partial: 1, complete: 2 };
const weaker = (a: Coverage, b: Coverage): Coverage => (COVERAGE_RANK[a] <= COVERAGE_RANK[b] ? a : b);
const NO_ACCESS: SourceAccess = { coverage: 'absent', expectedAccess: null, bindings: [] };

export async function readAccessSources(bundle: BundleInput, budget: AccessBudget): Promise<AccessSources> {
  const { dir, manifest, signal } = bundle;
  const stream = <K extends StreamKind>(kind: K) =>
    readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as (typeof manifest.streams)[number] & { kind: K }, signal);
  const held = (...strings: string[]) => {
    signal?.throwIfAborted();
    budget.hold(...strings);
  };

  const policies = new Map<BundleRef, PolicyValue>();
  for await (const { subject, coverage, expectedAccess, bindings } of stream('policy')) {
    held(subject);
    for (const binding of bindings) held(binding.principal);
    for (const principal of expectedAccess?.principals ?? []) held(principal.ref);
    policies.set(subject, { coverage, expectedAccess, bindings });
  }

  const pages = new Map<BundleRef<'page'>, PageSource>();
  for await (const { ref, title, historyAccess } of stream('page')) {
    held(ref, title);
    const policy = policies.get(ref);
    pages.set(ref, { ref, title, historyAccess, access: policy ?? NO_ACCESS, attachments: [], revisions: [] });
  }
  for await (const { ref, page, current, historicalAccess } of stream('revision')) {
    held(ref);
    const access = historicalAccess ? { coverage: historicalAccess.coverage, expectedAccess: historicalAccess.expectedAccess, bindings: [] } : NO_ACCESS;
    pages.get(page)?.revisions.push({ ref, current, hasRecord: !!historicalAccess, access });
  }
  const attachments = new Map<BundleRef<'attachment'>, BundleRef<'page'>>();
  for await (const { ref, page, accessCoverage } of stream('attachment')) {
    held(ref);
    const policy = policies.get(ref);
    const access: SourceAccess = policy
      ? { coverage: weaker(policy.coverage, accessCoverage), expectedAccess: policy.expectedAccess, bindings: policy.bindings }
      : NO_ACCESS;
    pages.get(page)?.attachments.push({ ref, access });
    attachments.set(ref, page);
  }
  const sourceRoles = new Map<BundleRef<'person'>, BundleRef<'role'>[]>();
  for await (const { person, role } of stream('roleMembership')) {
    held(person, role);
    const roles = sourceRoles.get(person);
    if (roles) roles.push(role);
    else sourceRoles.set(person, [role]);
  }

  return {
    pages,
    attachments,
    sourceRoles,
    recordedAccessEligible: hasRecordedSignedInAccess(manifest),
    historyAvailable: manifest.capabilities.pages.history === 'available',
  };
}

// ---------------------------------------------------------------------------------------------
// The target
// ---------------------------------------------------------------------------------------------

export type AccessDraft = Pick<ImportTargetDraft, 'people' | 'roles' | 'memberships'>;

/** The facts of the target as the plan keeps them, or the issues that stop the check. */
export async function readAccessFacts(
  reader: ImportAccessTargetReader,
  draft: AccessDraft,
  stewardRoleId: TargetId,
  budget: AccessBudget,
  signal?: AbortSignal,
): Promise<{ kind: 'facts'; facts: AccessFacts } | { kind: 'issues'; issues: PlanIssue[] }> {
  const adds = draft.memberships.filter((entry) => entry.step.mappedRole);
  const claimants = new Set(adds.flatMap(({ step }) => (step.disposition === 'add' && step.existingPolicyUses.length > 0 ? [step.userId] : [])));

  const actors: AccessActorFact[] = [];
  for await (const actor of reader.readAccessActors()) {
    signal?.throwIfAborted();
    budget.hold(actor.userId, actor.name, ...actor.roleIds, ...actor.claimPageIds);
    const name = protectName(actor.name);
    actors.push({
      userId: actor.userId,
      name,
      status: actor.status,
      generation: actor.generation,
      roleIds: [...new Set(actor.roleIds)].sort(compareUtf8),
      claimPageIds: claimants.has(actor.userId) ? [...new Set(actor.claimPageIds)].sort(compareUtf8) : [],
    });
  }
  const roles: AccessRoleFact[] = [];
  for await (const role of reader.readAccessRoles()) {
    signal?.throwIfAborted();
    budget.hold(role.roleId, role.name);
    roles.push({ ...role, name: protectName(role.name) });
  }
  const witnesses = new Set<TargetId>();
  for await (const userId of reader.scanRoleWitnessStateUserIds(stewardRoleId)) {
    signal?.throwIfAborted();
    if (!witnesses.has(userId)) budget.hold(userId);
    witnesses.add(userId);
  }

  const uses = new Map<TargetId, { headRevision: string; anchorPath: string; roleIds: Set<TargetId> }>();
  for (const { step, existingPolicyPaths } of adds) {
    step.existingPolicyUses.forEach((use, i) => {
      const found = uses.get(use.policyId) ?? { headRevision: use.headRevision, anchorPath: existingPolicyPaths[i], roleIds: new Set<TargetId>() };
      found.roleIds.add(step.roleId);
      uses.set(use.policyId, found);
    });
  }
  const existingScopes: ExistingAccessScope[] = [];
  for (const policyId of [...uses.keys()].sort(compareUtf8)) {
    signal?.throwIfAborted();
    const use = uses.get(policyId) as NonNullable<ReturnType<typeof uses.get>>;
    const policy = await reader.readAccessPolicy(policyId);
    if (policy.headRevision !== use.headRevision) {
      return { kind: 'issues', issues: [importIssue('target-changed', { field: 'existingPolicyUses', targetIds: [policyId] })] };
    }
    const pages: ExistingAccessPage[] = [];
    for await (const page of reader.scanAccessScopePages(policyId)) {
      signal?.throwIfAborted();
      budget.hold(page.pageId, page.path);
      pages.push({
        pageId: page.pageId,
        path: page.path,
        status: page.status,
        creatorId: page.creatorId,
        ...(page.homeOwnerId ? { homeOwnerId: page.homeOwnerId } : {}),
      });
    }
    existingScopes.push({
      policy: {
        policyId: policy.policyId,
        headRevision: policy.headRevision,
        authorizationEpoch: policy.authorizationEpoch,
        anchorPageId: policy.anchorPageId,
        digest: policy.digest,
        bindings: policy.bindings,
      },
      anchorPath: use.anchorPath,
      roleIds: [...use.roleIds].sort(compareUtf8),
      pages: pages.sort((a, b) => compareUtf8(a.pageId, b.pageId)),
    });
  }
  return {
    kind: 'facts',
    facts: {
      actors: actors.sort((a, b) => compareUtf8(a.userId, b.userId)),
      roles: roles.sort((a, b) => compareUtf8(a.roleId, b.roleId)),
      stewardStateUserIds: [...witnesses].sort(compareUtf8),
      existingScopes,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The universe
// ---------------------------------------------------------------------------------------------

export type PrincipalInfo = Readonly<{ name: string; ref: PlanRef | null; status: number | null }>;

export type AccessWorld = Readonly<{
  universe: AccessUniverse;
  /** Every actor, by user id. */
  people: ReadonlyMap<TargetId, PrincipalInfo>;
  /** Every Role of the universe and every synthetic Role the draft plans. */
  roles: ReadonlyMap<TargetId, PrincipalInfo>;
  /** The Roles an existing target Role is mapped onto by the source. */
  mappedRoleIds: ReadonlySet<TargetId>;
  /** The users a source person is mapped onto or created as. */
  plannedUserIds: ReadonlySet<TargetId>;
}>;

const isHelperPerson = (ref: PlanRef): boolean => ref.startsWith('helper/person/');
export const isSyntheticRef = (ref: PlanRef): boolean => ref.startsWith('helper/role/');

export function buildAccessWorld(
  draft: AccessDraft,
  facts: AccessFacts,
  sources: AccessSources,
  everyoneRoleId: TargetId,
  stewardRoleId: TargetId,
): { kind: 'world'; world: AccessWorld } | { kind: 'issues'; issues: PlanIssue[] } {
  const actorFacts = new Map(facts.actors.map((actor) => [actor.userId, actor]));
  const roleFacts = new Map(facts.roles.map((role) => [role.roleId, role]));
  const issues: PlanIssue[] = [];

  const personRefs = new Map<TargetId, BundleRef<'person'>[]>();
  const created = new Map<TargetId, string>();
  const plannedUserIds = new Set<TargetId>();
  for (const entry of sortByRef(draft.people)) {
    if (isHelperPerson(entry.ref)) continue;
    const userId = personUserId(entry);
    plannedUserIds.add(userId);
    const refs = personRefs.get(userId) ?? [];
    refs.push(entry.ref as BundleRef<'person'>);
    personRefs.set(userId, refs);
    if (entry.step.kind === 'person.create') created.set(userId, protectName(entry.step.name));
    else if (!actorFacts.has(userId)) issues.push(importIssue('mapped-person-unusable', { refs: [entry.ref], targetIds: [userId] }));
  }

  const roleRefs = new Map<TargetId, PlanRef[]>();
  const createdRoles = new Map<TargetId, string>();
  const mappedRoleIds = new Set<TargetId>();
  const syntheticIds = new Set<TargetId>();
  const roles = new Map<TargetId, PrincipalInfo>();
  for (const entry of sortByRef(draft.roles)) {
    const roleId = roleIdOf(entry);
    const refs = roleRefs.get(roleId) ?? [];
    refs.push(entry.ref);
    roleRefs.set(roleId, refs);
    if (entry.step.kind === 'role.create') {
      const name = protectName(entry.step.displayName);
      if (isSyntheticRef(entry.ref)) {
        syntheticIds.add(roleId);
        roles.set(roleId, { name, ref: entry.ref, status: null });
      } else createdRoles.set(roleId, name);
    } else {
      mappedRoleIds.add(roleId);
      if (!roleFacts.has(roleId)) issues.push(importIssue('mapped-role-unusable', { refs: [entry.ref], targetIds: [roleId] }));
    }
  }
  if (issues.length > 0) return { kind: 'issues', issues };

  const universeRoles: AccessUniverse['roles'][number][] = [];
  const addRole = (roleId: TargetId, name: string) => {
    const refs = roleRefs.get(roleId) ?? [];
    universeRoles.push({ roleId, sourceRefs: refs.filter((ref) => !isSyntheticRef(ref)) as BundleRef<'role'>[] });
    roles.set(roleId, { name, ref: refs[0] ?? null, status: null });
  };
  for (const role of facts.roles) if (role.roleId !== everyoneRoleId) addRole(role.roleId, role.name);
  for (const [roleId, name] of createdRoles) if (!roleFacts.has(roleId)) addRole(roleId, name);
  const universeRoleIds = new Set(universeRoles.map((role) => role.roleId));

  const added = new Map<TargetId, Set<TargetId>>();
  for (const { step } of draft.memberships) {
    if (syntheticIds.has(step.roleId)) continue;
    const held = added.get(step.userId) ?? new Set<TargetId>();
    held.add(step.roleId);
    added.set(step.userId, held);
  }

  const people = new Map<TargetId, PrincipalInfo>();
  const actors: AccessUniverse['actors'][number][] = [];
  const addActor = (userId: TargetId, active: boolean, current: readonly TargetId[]) => {
    const held = new Set([...current, ...(added.get(userId) ?? [])]);
    held.delete(everyoneRoleId);
    const roleIds = [...held].filter((roleId) => universeRoleIds.has(roleId)).sort(compareUtf8);
    actors.push({ userId, active, roleIds, sourceRefs: personRefs.get(userId) ?? [] });
  };
  for (const actor of facts.actors) {
    addActor(actor.userId, actor.status === UserPublicStatus.ACTIVE, actor.roleIds);
    people.set(actor.userId, { name: actor.name, ref: personRefs.get(actor.userId)?.[0] ?? null, status: actor.status });
  }
  for (const [userId, name] of created) {
    if (actorFacts.has(userId)) continue;
    addActor(userId, false, []);
    people.set(userId, { name, ref: personRefs.get(userId)?.[0] ?? null, status: UserPublicStatus.SUSPENDED });
  }

  const candidates = new Set(facts.stewardStateUserIds);
  for (const { step } of draft.memberships) if (step.roleId === stewardRoleId) candidates.add(step.userId);

  return {
    kind: 'world',
    world: {
      universe: {
        everyoneRoleId,
        stewardRoleId,
        recordedAccessEligible: sources.recordedAccessEligible,
        historyAvailable: sources.historyAvailable,
        actors,
        roles: universeRoles,
        sourceRoles: sources.sourceRoles,
        stewardCandidateUserIds: [...candidates].sort(compareUtf8),
      },
      people,
      roles,
      mappedRoleIds,
      plannedUserIds,
    },
  };
}
