/**
 * The accepted plan read as the steps and expectations the leaves compare with. The plan is indexed once per session;
 * a step is read from that index and nothing here reads the database.
 */
import { UserPublicStatus } from '@crowi/api-contract';
import { indexEntryCharge } from '@crowi/import-contract';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { anchorCandidatePaths } from 'src/service/page-access/anchor-resolver';
import type { PlannedCreationPolicy, PlannedCreationScope } from 'src/service/page-access/import-creation';
import type { PlannedAttachment } from './attachments';
import type { PlannedRevisionAppend } from './ordered-history';
import type { ImportPageAccessCoverage, PlannedPageCreation } from './page-publication';
import type { ActorRoles, ImportStepIdentity, PlannedMembership, PlannedPerson, PlannedRole, RoleIdentity } from './people-roles';
import { LEVEL_CODES, parseAccessDetails } from './plan-access-codec';
import type { AccessDetails } from './plan-access-types';
import { personUserId, roleIdOf } from './plan-allocation';
import { ImportPlanError } from './plan-file';
import {
  type AttachmentPlan,
  decodeRoleOrder,
  type ImportPlan,
  type ImportPlanStep,
  type MembershipPlanEntry,
  type PagePlan,
  type PersonPlanEntry,
  type PlannedRoleIdentity,
  type PlanRef,
  type RolePlanEntry,
  type SelectedRevisionPlan,
  type TargetId,
} from './plan-types';

export type PlannedPageVerify = ImportStepIdentity & Readonly<{ kind: 'page.verify'; pageId: TargetId }>;
export type PlannedRunVerify = ImportStepIdentity & Readonly<{ kind: 'run.verify' }>;

type StepSlot = Readonly<{ step: ImportPlanStep }> &
  (
    | Readonly<{ kind: 'person'; entry: PersonPlanEntry }>
    | Readonly<{ kind: 'role'; entry: RolePlanEntry }>
    | Readonly<{ kind: 'membership'; entry: MembershipPlanEntry }>
    | Readonly<{ kind: 'attachment'; attachment: AttachmentPlan }>
    | Readonly<{ kind: 'page'; page: PagePlan; seed: SelectedRevisionPlan }>
    | Readonly<{ kind: 'revision'; page: PagePlan; revision: SelectedRevisionPlan }>
    | Readonly<{ kind: 'page-verify'; pageId: TargetId }>
    | Readonly<{ kind: 'run-verify' }>
  );

export type ImportStepProjection = Readonly<{
  slots: readonly StepSlot[];
  /** The `page.create` index of each planned Page. */
  pageCreate: ReadonlyMap<TargetId, number>;
  /** The published versions of each Page in step order. */
  versions: ReadonlyMap<TargetId, readonly Readonly<{ index: number; revision: SelectedRevisionPlan }>[]>;
}>;

const invalid = () => new ImportPlanError('plan-io-invalid', 'relation', { field: 'steps' });

function byRef<T extends { ref: string }>(entries: readonly T[], charge: (bytes: number) => void): Map<string, T> {
  const found = new Map<string, T>();
  for (const entry of entries) {
    if (found.has(entry.ref)) throw invalid();
    charge(indexEntryCharge(entry.ref));
    found.set(entry.ref, entry);
  }
  return found;
}

const required = <T>(value: T | undefined): T => {
  if (value === undefined) throw invalid();
  return value;
};

/** Joins the plan's steps with its lists by reference, keeping the step index. */
export function projectImportSteps(plan: Readonly<ImportPlan>, charge: (bytes: number) => void): ImportStepProjection {
  const people = byRef(plan.people, charge);
  const roles = byRef(plan.roles, charge);
  const memberships = byRef(plan.memberships, charge);
  const attachments = byRef(plan.attachments, charge);
  const pages = byRef(plan.pages, charge);
  const revisions = byRef(plan.revisions, charge);

  const slots: StepSlot[] = [];
  const pageCreate = new Map<TargetId, number>();
  const versions = new Map<TargetId, { index: number; revision: SelectedRevisionPlan }[]>();
  const used = new Set<string>();
  const addVersion = (pageId: TargetId, index: number, revision: SelectedRevisionPlan) => {
    const list = versions.get(pageId);
    if (list) list.push({ index, revision });
    else {
      charge(indexEntryCharge(pageId));
      versions.set(pageId, [{ index, revision }]);
    }
  };
  const selected = (ref: PlanRef): SelectedRevisionPlan => {
    const revision = required(revisions.get(ref));
    if (revision.selected !== true) throw invalid();
    return revision;
  };
  const seeds = new Map<PlanRef, SelectedRevisionPlan>();
  for (const revision of plan.revisions) if (revision.selected === true && revision.sequence === 1) seeds.set(revision.pageRef, revision);

  for (const [index, step] of plan.steps.entries()) {
    const key = `${step.kind}\0${step.ref}`;
    if (step.index !== index || used.has(key)) throw invalid();
    used.add(key);
    charge(indexEntryCharge(step.ref));
    switch (step.kind) {
      case 'person.create':
      case 'person.map': {
        const entry = required(people.get(step.ref));
        if (entry.step.kind !== step.kind || personUserId(entry) !== step.targetId) throw invalid();
        slots.push({ step, kind: 'person', entry });
        break;
      }
      case 'role.create':
      case 'role.map': {
        const entry = required(roles.get(step.ref));
        if (entry.step.kind !== step.kind || roleIdOf(entry) !== step.targetId) throw invalid();
        slots.push({ step, kind: 'role', entry });
        break;
      }
      case 'membership.add': {
        const entry = required(memberships.get(step.ref));
        if (entry.step.userId !== step.targetId) throw invalid();
        slots.push({ step, kind: 'membership', entry });
        break;
      }
      case 'attachment.store': {
        const attachment = required(attachments.get(step.ref));
        if (attachment.attachmentId !== step.targetId) throw invalid();
        slots.push({ step, kind: 'attachment', attachment });
        break;
      }
      case 'page.create': {
        const page = required(pages.get(step.ref));
        if (page.pageId !== step.targetId) throw invalid();
        const seed = required(seeds.get(page.ref));
        slots.push({ step, kind: 'page', page, seed });
        pageCreate.set(page.pageId, index);
        addVersion(page.pageId, index, seed);
        break;
      }
      case 'revision.append': {
        const revision = selected(step.ref);
        const page = required(pages.get(revision.pageRef));
        if (revision.revisionId !== step.targetId) throw invalid();
        slots.push({ step, kind: 'revision', page, revision });
        addVersion(page.pageId, index, revision);
        break;
      }
      case 'page.verify':
        slots.push({ step, kind: 'page-verify', pageId: step.targetId });
        break;
      case 'run.verify':
        slots.push({ step, kind: 'run-verify' });
        break;
    }
  }
  return Object.freeze({ slots, pageCreate, versions });
}

// ---------------------------------------------------------------------------------------------
// People, Roles, memberships
// ---------------------------------------------------------------------------------------------

export const roleIdentityOf = (identity: PlannedRoleIdentity): RoleIdentity => ({ ...identity, order: decodeRoleOrder(identity.order) });

export function plannedRoleStep(entry: RolePlanEntry, index: number, runId: string): PlannedRole {
  const { step } = entry;
  if (step.kind === 'role.map') return { index, runId, kind: 'role.map', expected: roleIdentityOf(step.expected) };
  return { index, runId, ...step, order: decodeRoleOrder(step.order) };
}

export function plannedMembershipStep(entry: MembershipPlanEntry, index: number, runId: string): PlannedMembership {
  return { index, runId, ...entry.step, role: roleIdentityOf(entry.step.role) };
}

/** The roles of every user after each of its planned additions, for `expectedActorAt`. */
export function actorTimelines(projection: ImportStepProjection) {
  const timelines = new Map<TargetId, { before: ActorRoles; adds: { index: number; after: ActorRoles }[] }>();
  for (const slot of projection.slots) {
    if (slot.kind !== 'membership') continue;
    const { userId, before, after, disposition } = slot.entry.step;
    let timeline = timelines.get(userId);
    if (!timeline) {
      timeline = { before, adds: [] };
      timelines.set(userId, timeline);
    }
    if (disposition === 'add') timeline.adds.push({ index: slot.step.index, after });
  }
  return (index: number, userId: TargetId): ActorRoles => {
    const timeline = timelines.get(userId);
    if (!timeline) return { generation: 0, roleIds: [], createdAt: null };
    const { adds, before } = timeline;
    let low = 0;
    let high = adds.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (adds[middle].index <= index) low = middle + 1;
      else high = middle;
    }
    return low === 0 ? before : adds[low - 1].after;
  };
}

export function plannedPersonCreate(entry: PersonPlanEntry, index: number, runId: string): PlannedPerson | null {
  return entry.step.kind === 'person.create' ? { index, runId, ...entry.step } : null;
}

export const plannedAttachmentStep = (attachment: AttachmentPlan, index: number, runId: string): PlannedAttachment => ({
  index,
  runId,
  kind: 'attachment.store',
  attachment,
});

export const plannedRevisionStep = (
  page: PagePlan,
  revision: SelectedRevisionPlan,
  body: PlannedRevisionAppend['body'],
  index: number,
  runId: string,
): PlannedRevisionAppend => ({ index, runId, kind: 'revision.append', pageId: page.pageId, creationId: page.creationId, revision, body });

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

type Final = Extract<AccessDetails, { stage: 'final' }>;
type ActorState = { status: number; generation: number; roleIds: readonly string[] };

export type ImportAccessProjection = Readonly<{
  plan: Readonly<ImportPlan>;
  details: Final;
  /** Planned Pages by path, with the step that publishes each. */
  pathIndex: ReadonlyMap<string, Readonly<{ pageId: TargetId; index: number; own: boolean; policyId: TargetId }>>;
  pageByRef: ReadonlyMap<string, Final['pages'][number]>;
  pageById: ReadonlyMap<TargetId, Final['pages'][number]>;
  policyById: ReadonlyMap<TargetId, Final['policies'][number]>;
  allocationById: ReadonlyMap<TargetId, ImportPlan['permissions']['value']['explicitPolicies'][number]>;
  ancestors: ReadonlyMap<string, ImportPlan['target']['ancestors'][number]>;
  proofByDigest: ReadonlyMap<string, Final['proofs'][number]>;
  /** The final state of every account a proof names, after the planned memberships. */
  actors: ReadonlyMap<TargetId, ActorState>;
  pathOf: ReadonlyMap<string, PagePlan>;
}>;

const LEVEL_OF = new Map(Object.entries(LEVEL_CODES).map(([level, code]) => [code as string, level as PagePermissionLevel]));

/** Parses the plan's access details once for a session. */
export function createImportAccessProjection(plan: Readonly<ImportPlan>, projection: ImportStepProjection): ImportAccessProjection {
  const details = parseAccessDetails(plan.permissions.value.details);
  if (details.stage !== 'final') throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'permissions' });
  const pageByRef = new Map(details.pages.map((page) => [page.page as string, page]));
  const pathIndex = new Map<string, { pageId: TargetId; index: number; own: boolean; policyId: TargetId }>();
  for (const page of plan.pages) {
    const placed = required(pageByRef.get(page.ref));
    pathIndex.set(page.path, { pageId: page.pageId, index: required(projection.pageCreate.get(page.pageId)), own: placed.own, policyId: placed.policyId });
  }

  const actors = new Map<TargetId, ActorState>(
    details.facts.actors.map((actor) => [actor.userId, { status: actor.status, generation: actor.generation, roleIds: actor.roleIds }]),
  );
  for (const entry of plan.people) {
    if (entry.step.kind === 'person.create') actors.set(personUserId(entry), { status: UserPublicStatus.SUSPENDED, generation: 0, roleIds: [] });
  }
  for (const slot of projection.slots) {
    if (slot.kind !== 'membership') continue;
    const { userId, after } = slot.entry.step;
    const actor = actors.get(userId);
    if (actor) actors.set(userId, { status: actor.status, generation: after.generation, roleIds: after.roleIds });
  }

  return Object.freeze({
    plan,
    details,
    pathIndex,
    pageByRef,
    pageById: new Map(details.pages.map((page) => [page.pageId, page])),
    policyById: new Map(details.policies.map((policy) => [policy.policyId, policy])),
    allocationById: new Map(plan.permissions.value.explicitPolicies.map((policy) => [policy.policyId, policy])),
    ancestors: new Map(plan.target.ancestors.map((ancestor) => [ancestor.path, ancestor])),
    proofByDigest: new Map(details.proofs.map((proof) => [proof.digest, proof])),
    actors,
    pathOf: new Map(plan.pages.map((page) => [page.ref, page])),
  });
}

/** The scope a Page's path resolves to as it is created: the nearest earlier own Page, or what stood there already. */
function parentScopeOfPage(access: ImportAccessProjection, page: PagePlan, index: number): PlannedCreationScope {
  for (const candidate of anchorCandidatePaths(page.path)) {
    const planned = access.pathIndex.get(candidate);
    if (planned && planned.pageId !== page.pageId && planned.index < index) {
      if (!planned.own) continue;
      const allocation = required(access.allocationById.get(planned.policyId));
      return {
        anchorPageId: planned.pageId,
        policyId: planned.policyId,
        headRevision: allocation.headRevision,
        authorizationEpoch: 1,
        manifestDigest: required(access.policyById.get(planned.policyId)).bindingDigest,
      };
    }
    const ancestor = access.ancestors.get(candidate);
    const head = ancestor?.ownedPolicy;
    if (ancestor && head && ancestor.redirectTo === null && ancestor.status !== 'deleted' && ancestor.effectiveAccessPolicyId === head.policyId) {
      return {
        anchorPageId: ancestor.id,
        policyId: head.policyId,
        headRevision: head.headRevision,
        authorizationEpoch: head.epoch,
        manifestDigest: head.digest,
      };
    }
  }
  const { root } = access.plan.target;
  return { anchorPageId: null, policyId: root.policyId, headRevision: root.headRevision, authorizationEpoch: root.epoch, manifestDigest: root.digest };
}

export function projectPageCreationAccess(
  access: ImportAccessProjection,
  pageRef: PlanRef,
): Readonly<{ parentScope: PlannedCreationScope; policy: PlannedCreationPolicy }> {
  const page = required(access.pathOf.get(pageRef));
  const placed = required(access.pageByRef.get(pageRef));
  const parentScope = parentScopeOfPage(access, page, required(access.pathIndex.get(page.path)).index);
  if (!placed.own) {
    if (parentScope.policyId !== placed.policyId) throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'permissions' });
    return { parentScope, policy: { kind: 'inherit', scope: parentScope } };
  }
  const { bindingCount: _bindingCount, ...allocation } = required(access.allocationById.get(placed.policyId));
  const policy = required(access.policyById.get(placed.policyId));
  return { parentScope, policy: { kind: 'own', allocation, bindings: policy.bindings, digest: policy.bindingDigest, managerlessConfirmed: false } };
}

export function projectPageAccessCoverage(access: ImportAccessProjection, pageId: TargetId): ImportPageAccessCoverage {
  const placed = required(access.pageById.get(pageId));
  const page = required(access.pathOf.get(placed.page));
  const proof = required(access.proofByDigest.get(placed.proofDigest));
  const level = (i: number): PagePermissionLevel => required(LEVEL_OF.get(proof.levels[i]));
  const { roleIds, userIds } = access.details.proofSubjects;
  const policyDigest = placed.own
    ? required(access.policyById.get(placed.policyId)).bindingDigest
    : parentScopeOfPage(access, page, required(access.pathIndex.get(page.path)).index).manifestDigest;

  const principals: ImportPageAccessCoverage['principals'][number][] = [];
  userIds.forEach((userId, i) => {
    const actor = access.actors.get(userId);
    if (!actor) return;
    const mode = actor.status === UserPublicStatus.ACTIVE ? 'active' : actor.status === UserPublicStatus.SUSPENDED ? 'future-active' : null;
    if (!mode) return;
    principals.push({
      userId,
      expectedGeneration: actor.generation,
      expectedRoleIds: actor.roleIds,
      expectedLevel: level(1 + roleIds.length + i),
      mode,
    });
  });
  return { policyDigest, principals, everyoneLevel: level(0) };
}

export function plannedPageStep(
  access: ImportAccessProjection,
  page: PagePlan,
  seed: SelectedRevisionPlan,
  body: PlannedPageCreation['body'],
  index: number,
  runId: string,
): PlannedPageCreation {
  return { index, runId, kind: 'page.create', page, seed, body, ...projectPageCreationAccess(access, page.ref) };
}
