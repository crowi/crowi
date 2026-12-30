/**
 * What one import run does with each step of its accepted plan: the providers the leaves compare against, the dispatch
 * to them, the read-back of what is stored and the check a resume starts from. The claim, the authority and the order of
 * the steps are `maintenance.ts`'s.
 */
import { type ImportDiagnostic, type LinkRecord } from '@crowi/import-contract';
import type { ImportPeopleRolesRepository } from 'src/repository/import-people-roles-repository';
import type { ImportRunTargetReader, RegionOccupant } from 'src/repository/import-plan-target-repository';
import { type StoredAccessFacts } from './access-verification';
import { executeAttachmentStep, type PlannedAttachment } from './attachments';
import { assertImportResumeRead, type CoreImportSessionInput, type ImportAuthority, type PlannedStep } from './authority';
import { matchesPreparedBody, type PreparedImportedRevision, prepareImportedRevision } from './body-preparation';
import { createBodyInputBuilder } from './body-provider';
import type { CurrentImportPageEvidence } from './import-finish-checks';
import type { ImportRecordIndex } from './import-record-index';
import {
  actorTimelines,
  createImportAccessProjection,
  type ImportAccessProjection,
  type ImportStepProjection,
  type PlannedPageVerify,
  type PlannedRunVerify,
  plannedAttachmentStep,
  plannedMembershipStep,
  plannedPageStep,
  plannedPersonCreate,
  plannedRevisionStep,
  plannedRoleStep,
  projectPageAccessCoverage,
} from './import-run-projection';
import type { ImportRunCode } from './maintenance';
import { checkRevisionAppendResume, executeRevisionAppendStep, type PlannedRevisionAppend } from './ordered-history';
import {
  checkPageCreationResume,
  executePageCreationStep,
  ImportCreationTargetError,
  type ImportResumeOwnedRows,
  type PlannedPageCreation,
  readImportResumeOwnedRows,
} from './page-publication';
import {
  executeMembershipStep,
  executePersonStep,
  executeRoleStep,
  type ImportStepCode,
  type ImportStepMode,
  type ImportStepResult,
  type PersonIdentity,
  type PlannedMembership,
  type PlannedPerson,
  type PlannedRole,
  readPeopleRolesResumeOwnedRows,
} from './people-roles';
import { verifyStoredImportAccess } from './plan-access-stored';
import { collectAllocatedIdentities, importTextDigest, personUserId } from './plan-allocation';
import { ImportPlanError } from './plan-file';
import { IMPORT_PLAN_LIMITS, type ImportPlan, type LinkPlan, type MappedPersonIdentity, type PlanRef, type TargetId } from './plan-types';
import { checkImportFixedTarget, findMissingImportPages, importPathTwins, judgeImportOccupants } from './target-check';

export { projectImportSteps, projectPageAccessCoverage, projectPageCreationAccess } from './import-run-projection';
export type { PlannedPageVerify, PlannedRunVerify };

export type ImportRunSession = Readonly<{
  plan: Readonly<ImportPlan>;
  target: ImportRunTargetReader;
  authorityInput: CoreImportSessionInput;
  collectStoredImportAccessFacts: () => Promise<StoredAccessFacts>;
  stopSignal?: AbortSignal;
}>;

/** A stopped step also names the step it stopped at, when there is one. */
export type RunStepResult = ImportStepResult & { stopIndex?: number };

type Stopped = Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }> & { stopIndex?: number };

const isStopped = (result: ImportStepResult): result is Extract<ImportStepResult, { kind: 'conflict' | 'recovery-required' }> =>
  result.kind === 'conflict' || result.kind === 'recovery-required';

/** A charge over one session's plan indexes; exceeding it ends the run as a bad input. */
export function createImportWorkingCharge(limit: number = IMPORT_PLAN_LIMITS.planWorkingBytes): (bytes: number) => void {
  let used = 0;
  return (bytes) => {
    used += bytes;
    if (used > limit) throw new ImportPlanError('import.bound.exceeded', 'limit', { field: 'planWorkingBytes', limit, observed: used });
  };
}

// ---------------------------------------------------------------------------------------------
// Session projections
// ---------------------------------------------------------------------------------------------

type PeopleResolver = Readonly<{
  /** Mapped accounts whose stored identity was already matched against the plan, by user id. */
  resolved: Map<TargetId, PersonIdentity>;
  mapped: ReadonlyMap<TargetId, Readonly<{ expected: MappedPersonIdentity }>>;
  revisionAuthor: (index: number) => TargetId | null;
}>;

const resolvers = new WeakMap<CoreImportSessionInput['readAcceptedStep'], PeopleResolver>();

/** The versions that are prepared again most: a write re-reads its own, and an append reads the ones around it. */
const PREPARED_KEPT = 3;

type ProjectionInput = Readonly<{
  plan: Readonly<ImportPlan>;
  steps: ImportStepProjection;
  records: ImportRecordIndex;
  manifestSource: CoreImportSessionInput['bundle']['manifest']['source'];
  target: ImportRunTargetReader;
}>;

export function buildImportSessionProjections({ plan, steps, records, manifestSource, target }: ProjectionInput) {
  const access: ImportAccessProjection = createImportAccessProjection(plan, steps);
  const revisionPlans = new Map(plan.revisions.flatMap((revision) => (revision.selected === true ? [[revision.ref, revision] as const] : [])));
  const contributions = new Map(plan.preparation.revisions.map((contribution) => [contribution.ref, contribution]));
  const linksByRevision = new Map<string, LinkPlan[]>();
  for (const link of plan.links) {
    const list = linksByRevision.get(link.revision);
    if (list) list.push(link);
    else linksByRevision.set(link.revision, [link]);
  }
  const personEntries = new Map(plan.people.map((entry) => [personUserId(entry), entry]));
  // By Role, not by step: several source Roles may be mapped to one, and any of their steps tells what it has to be.
  const roleSteps = new Map<TargetId, PlannedRole>();
  for (const slot of steps.slots) {
    if (slot.kind === 'role') roleSteps.set(slot.step.targetId, plannedRoleStep(slot.entry, slot.step.index, plan.runId));
  }
  const explicitPolicies = new Set(plan.permissions.value.explicitPolicies.map((policy) => policy.policyId));
  const actorAt = actorTimelines(steps);

  const resolver: PeopleResolver = {
    resolved: new Map(),
    mapped: new Map(plan.people.flatMap((entry) => (entry.step.kind === 'person.map' ? [[entry.step.expected.userId, entry.step] as const] : []))),
    revisionAuthor: (index) => {
      const slot = steps.slots[index];
      return slot?.kind === 'revision' ? slot.revision.authorId : null;
    },
  };

  const mappedStep = (userId: TargetId, index: number): PlannedPerson | null => {
    const expected = resolver.resolved.get(userId);
    return expected ? { index, runId: plan.runId, kind: 'person.map', expected } : null;
  };

  const personIndex = new Map(steps.slots.flatMap((slot) => (slot.kind === 'person' ? [[slot.step.targetId, slot.step.index] as const] : [])));
  const personStepOf = (userId: TargetId): PlannedPerson | null => {
    const entry = personEntries.get(userId);
    if (!entry) return null;
    const index = personIndex.get(userId) ?? -1;
    return plannedPersonCreate(entry, index, plan.runId) ?? mappedStep(userId, index);
  };
  const memo = new Map<number, PlannedStep>();
  const stepAt = (index: number): PlannedStep | null => {
    const found = memo.get(index);
    if (found) return found;
    const slot = steps.slots[index];
    if (!slot) return null;
    let step: PlannedStep | null = null;
    switch (slot.kind) {
      case 'person':
        step = plannedPersonCreate(slot.entry, index, plan.runId) ?? mappedStep(slot.step.targetId, index);
        break;
      case 'role':
        step = plannedRoleStep(slot.entry, index, plan.runId);
        break;
      case 'membership':
        step = plannedMembershipStep(slot.entry, index, plan.runId);
        break;
      case 'attachment':
        step = plannedAttachmentStep(slot.attachment, index, plan.runId);
        break;
      case 'page':
        step = plannedPageStep(access, slot.page, slot.seed, contributions.get(slot.seed.ref)!, index, plan.runId);
        break;
      case 'revision':
        step = plannedRevisionStep(slot.page, slot.revision, contributions.get(slot.revision.ref)!, index, plan.runId);
        break;
    }
    if (step) memo.set(index, step);
    return step;
  };
  const readAcceptedStep = async (index: number) => stepAt(index);
  resolvers.set(readAcceptedStep, resolver);

  let build: ReturnType<typeof createBodyInputBuilder> | null = null;
  const builder = () =>
    (build ??= createBodyInputBuilder({
      source: manifestSource,
      bundleDigest: plan.bundleDigest,
      pages: plan.pages,
      people: plan.people,
      attachments: plan.attachments,
      links: plan.links,
      decisions: plan.decisions,
      sourceAddressText: plan.sourceAddressText,
      targetOrigins: plan.target.origins,
      backlinkOrigins: plan.target.originInputs.backlinkOrigins,
      includeLoopback: plan.target.originInputs.loopbackInternal,
    }));

  const prepare = async (ref: PlanRef): Promise<PreparedImportedRevision | null> => {
    const revisionPlan = revisionPlans.get(ref);
    const contribution = contributions.get(ref);
    if (!revisionPlan || !contribution) return null;
    // The helper page's first version has no record in the bundle.
    const record = ref === 'helper/revision/root' ? null : await records.revision(ref);
    if (ref !== 'helper/revision/root' && !record) return null;
    const links: readonly LinkRecord[] = record ? await records.links(ref) : [];
    const diagnostics: ImportDiagnostic[] = [];
    for (const link of links) {
      if (link.classification.type !== 'unresolved') continue;
      const diagnostic = await records.diagnostic(link.classification.diagnostic);
      if (diagnostic) diagnostics.push({ ...diagnostic, message: '' });
    }
    const fragments = new Map(contribution.fragments.map(({ link, anchorId, targetRevision }) => [link, { anchorId, targetRevision }] as const));
    const prepared = await prepareImportedRevision(builder()({ revision: record, revisionPlan, links, diagnostics, fragments }));
    if (prepared.kind !== 'prepared') return null;
    return matchesPreparedBody(prepared.revision, contribution, linksByRevision.get(ref) ?? []) ? prepared.revision : null;
  };

  const preparedCache = new Map<PlanRef, Promise<PreparedImportedRevision | null>>();
  const readPreparedRevision = (ref: PlanRef): Promise<PreparedImportedRevision | null> => {
    let prepared = preparedCache.get(ref);
    if (prepared) preparedCache.delete(ref);
    else {
      prepared = prepare(ref);
      // A failed read is not remembered as the answer for this version.
      prepared.catch(() => preparedCache.delete(ref));
    }
    preparedCache.set(ref, prepared);
    while (preparedCache.size > PREPARED_KEPT) preparedCache.delete(preparedCache.keys().next().value as PlanRef);
    return prepared;
  };

  let coverage: { pageId: TargetId; value: ReturnType<typeof projectPageAccessCoverage> } | null = null;

  return {
    readAcceptedStep,
    expectedActorAt: async (index: number, userId: string) => actorAt(index, userId),
    expectedPerson: async (userId: string) => personStepOf(userId),
    expectedRole: async (roleId: string) => roleSteps.get(roleId) ?? null,
    isPlannedNewPolicy: (policyId: string) => explicitPolicies.has(policyId),
    readAcceptedLinks: async (ref: PlanRef) => linksByRevision.get(ref) ?? [],
    readPreparedRevision,
    async readPageExpectedProgress(pageId: string, completedSteps: number) {
      const versions = steps.versions.get(pageId);
      if (!versions) throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'pages' });
      // How many versions are done; a Page may have very many of them.
      let done = 0;
      let high = versions.length;
      while (done < high) {
        const middle = (done + high) >> 1;
        if (versions[middle].index < completedSteps) done = middle + 1;
        else high = middle;
      }
      const next = versions[done];
      const inFlight = next?.index === completedSteps && steps.slots[next.index].kind === 'revision';
      return { latestCompleted: (versions[done - 1] ?? versions[0]).revision, nextInFlight: inFlight ? next.revision : null };
    },
    async readPageAccessCoverage(pageId: string) {
      if (coverage?.pageId !== pageId) coverage = { pageId, value: projectPageAccessCoverage(access, pageId) };
      return coverage.value;
    },
    async assertCreationTarget(step: PlannedPageCreation, completedSteps: number) {
      const fixed = await checkImportFixedTarget(plan, target);
      if (fixed.kind === 'refused') throw new ImportCreationTargetError(fixed.code as ImportStepCode);
      const occupants = await target.readPathOccupants(importPathTwins(step.page.path));
      if (judgeImportOccupants(plan, completedSteps, occupants).kind === 'refused') throw new ImportCreationTargetError('page-path-conflict');
    },
  } satisfies Partial<CoreImportSessionInput>;
}

// ---------------------------------------------------------------------------------------------
// Role uses
// ---------------------------------------------------------------------------------------------

const roleUseCaches = new WeakMap<ImportPeopleRolesRepository, { uses: Map<string, unknown[]> | null }>();

/** The same repository and store, whose Role policy uses can be read once per Role while a whole read-back runs. */
export function cachingRoleUses(repository: ImportPeopleRolesRepository): ImportPeopleRolesRepository {
  const state: { uses: Map<string, unknown[]> | null } = { uses: null };
  const cached: ImportPeopleRolesRepository = Object.freeze({
    ...repository,
    async *readMappedRoleUses(roleId: string) {
      const { uses } = state;
      if (!uses) {
        yield* repository.readMappedRoleUses(roleId);
        return;
      }
      let found = uses.get(roleId);
      if (!found) {
        found = [];
        for await (const use of repository.readMappedRoleUses(roleId)) found.push(use);
        uses.set(roleId, found);
      }
      yield* found as never[];
    },
  });
  roleUseCaches.set(cached, state);
  return cached;
}

async function withRoleUseCache<T>(repository: ImportPeopleRolesRepository, run: () => Promise<T>): Promise<T> {
  const state = roleUseCaches.get(repository);
  if (!state || state.uses) return run();
  state.uses = new Map();
  try {
    return await run();
  } finally {
    state.uses = null;
  }
}

// ---------------------------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------------------------

/** Confirms the mapped accounts a step refers to are the ones the plan saw, before the leaf is given their values. */
async function resolveImportPeople(index: number, session: ImportRunSession): Promise<Stopped | null> {
  const resolver = resolvers.get(session.authorityInput.readAcceptedStep);
  if (!resolver) return null;
  const step = session.plan.steps[index];
  const userId =
    step.kind === 'person.map' || step.kind === 'membership.add' ? step.targetId : step.kind === 'revision.append' ? resolver.revisionAuthor(index) : null;
  if (!userId || resolver.resolved.has(userId)) return null;
  const mapped = resolver.mapped.get(userId);
  if (!mapped) return null;

  const read = await session.target.readPeople([userId], [], []);
  const person = read.people.find((found) => found.userId === userId);
  const stop = (code: ImportStepCode): Stopped => ({ kind: 'conflict', code, targetId: userId });
  if (!person) return stop('target-missing');
  const { emailDigest, ...expected } = mapped.expected;
  if (read.ineligibleIds.includes(userId) || importTextDigest(person.email) !== emailDigest) return stop('target-changed');
  resolver.resolved.set(userId, { ...expected, email: person.email });
  return null;
}

const executeStep = (step: PlannedStep, mode: ImportStepMode, authority: ImportAuthority): Promise<ImportStepResult> => {
  switch (step.kind) {
    case 'person.create':
    case 'person.map':
      return executePersonStep(step as PlannedPerson, authority, mode);
    case 'role.create':
    case 'role.map':
      return executeRoleStep(step as PlannedRole, authority, mode);
    case 'membership.add':
      return executeMembershipStep(step as PlannedMembership, authority, mode);
    case 'attachment.store':
      return executeAttachmentStep(step as PlannedAttachment, authority, mode);
    case 'page.create':
      return executePageCreationStep(step as PlannedPageCreation, authority, mode);
    case 'revision.append':
      return executeRevisionAppendStep(step as PlannedRevisionAppend, authority, mode);
  }
};

export async function dispatchImportStep(index: number, mode: ImportStepMode, authority: ImportAuthority, session: ImportRunSession): Promise<RunStepResult> {
  const planned = session.plan.steps[index];
  if (!planned) throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'steps' });
  if (planned.kind === 'page.verify') return verifyImportPageBlock(planned.targetId, authority, session);
  if (planned.kind === 'run.verify') return verifyImportSteps(authority, session);

  const refused = await resolveImportPeople(index, session);
  if (refused) return { ...refused, stopIndex: index };
  const step = await session.authorityInput.readAcceptedStep(index);
  if (!step) throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'steps' });
  const result = await executeStep(step, mode, authority);
  return isStopped(result) ? { ...result, stopIndex: index } : result;
}

type PageBlocks = Readonly<{
  /** The first step of each Page's block and the `page.verify` that ends it. */
  blocks: ReadonlyMap<TargetId, Readonly<{ first: number; end: number }>>;
  pages: ReadonlyMap<TargetId, ImportPlan['pages'][number]>;
}>;

const pageBlocks = new WeakMap<Readonly<ImportPlan>, PageBlocks>();

/** Built once per plan: a block or a Page is asked for while the steps run, and must not walk the whole plan. */
function pageBlocksOf(plan: Readonly<ImportPlan>): PageBlocks {
  let found = pageBlocks.get(plan);
  if (!found) {
    const blocks = new Map<TargetId, { first: number; end: number }>();
    let first: number | null = null;
    for (const { index, kind, targetId } of plan.steps) {
      if (kind === 'attachment.store' || kind === 'page.create' || kind === 'revision.append') first ??= index;
      else if (kind === 'page.verify') {
        blocks.set(targetId, { first: first ?? index, end: index });
        first = null;
      }
    }
    found = { blocks, pages: new Map(plan.pages.map((page) => [page.pageId, page])) };
    pageBlocks.set(plan, found);
  }
  return found;
}

/** Reads back every write of one Page's block: its files, its creation and its later versions. */
export async function verifyImportPageBlock(pageId: TargetId, authority: ImportAuthority, session: ImportRunSession): Promise<RunStepResult> {
  const block = pageBlocksOf(session.plan).blocks.get(pageId);
  if (!block) throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'steps' });
  for (let at = block.first; at < block.end; at++) {
    session.stopSignal?.throwIfAborted();
    const result = await dispatchImportStep(at, 'verify', authority, session);
    if (isStopped(result)) return result;
  }
  return { kind: 'already-applied', targetId: pageId };
}

/** Reads back every write of the steps before `end`, in order. A verification step writes nothing to read back. */
async function readBackSteps(
  end: number,
  authority: ImportAuthority,
  session: ImportRunSession,
  onVerified?: (index: number) => Promise<void>,
): Promise<RunStepResult | null> {
  for (let index = 0; index < end; index++) {
    const { kind } = session.plan.steps[index];
    if (kind === 'page.verify' || kind === 'run.verify') continue;
    session.stopSignal?.throwIfAborted();
    const result = await dispatchImportStep(index, 'verify', authority, session);
    if (isStopped(result)) return result;
    await onVerified?.(index);
  }
  return null;
}

/** The evidence of the current version of a Page, once its leaf has proved the stored rows equal what was prepared. */
async function currentPageEvidence(index: number, session: ImportRunSession): Promise<CurrentImportPageEvidence | null> {
  const step = session.plan.steps[index];
  if (step.kind !== 'page.create' && step.kind !== 'revision.append') return null;
  const planned = (await session.authorityInput.readAcceptedStep(index)) as PlannedPageCreation | PlannedRevisionAppend;
  const revision = planned.kind === 'page.create' ? planned.seed : planned.revision;
  const pageId = planned.kind === 'page.create' ? planned.page.pageId : planned.pageId;
  const page = pageBlocksOf(session.plan).pages.get(pageId);
  if (!page || page.currentRevisionId !== revision.revisionId) return null;
  const prepared = await session.authorityInput.readPreparedRevision(revision.ref);
  if (!prepared) return null;
  return {
    page,
    currentRevisionId: revision.revisionId,
    body: prepared.body,
    meta: prepared.meta,
    links: await session.authorityInput.readAcceptedLinks(revision.ref),
    fragments: planned.body.fragments,
  };
}

const NO_ROWS: ImportResumeOwnedRows = Object.freeze({ pageIds: Object.freeze([]), operationIds: Object.freeze([]) });

async function scanAll(target: ImportRunTargetReader, prefix: string): Promise<RegionOccupant[]> {
  const occupants: RegionOccupant[] = [];
  for await (const occupant of target.scanRegion(prefix)) occupants.push(occupant);
  return occupants;
}

/** The region holds exactly the planned Pages of the first `completedSteps` steps, and nothing else. */
function judgeRegion(
  plan: Readonly<ImportPlan>,
  completedSteps: number,
  occupants: readonly RegionOccupant[],
): Readonly<{ code: 'page-path-conflict' | 'target-missing'; targetId: TargetId }> | null {
  const judged = judgeImportOccupants(plan, completedSteps, occupants);
  if (judged.kind === 'refused') return { code: judged.code, targetId: judged.targetId };
  const [missing] = findMissingImportPages(plan, completedSteps, occupants);
  return missing ? { code: 'target-missing', targetId: missing.targetId } : null;
}

const pageStepIndex = (plan: Readonly<ImportPlan>, pageId: TargetId): number | undefined =>
  plan.steps.find((step) => step.kind === 'page.create' && step.targetId === pageId)?.index;

/**
 * Reads back every write of the run and then what no single write can see: the region, the ancestors, unfinished work
 * and everyone's access. Writes nothing.
 */
export async function verifyWrittenImport(
  session: ImportRunSession,
  authority: ImportAuthority,
  onCurrentPage?: (evidence: CurrentImportPageEvidence) => Promise<void>,
): Promise<RunStepResult> {
  const { plan, target, stopSignal } = session;
  await target.assertNoPendingImportMigration();
  return withRoleUseCache(session.authorityInput.repository, async (): Promise<RunStepResult> => {
    const stopped = await readBackSteps(
      plan.steps.length,
      authority,
      session,
      onCurrentPage &&
        (async (index) => {
          const evidence = await currentPageEvidence(index, session);
          // What the callback finds is the caller's to record; it never changes what this read-back answers.
          if (evidence) await onCurrentPage(evidence).catch(() => undefined);
        }),
    );
    if (stopped) return stopped;
    stopSignal?.throwIfAborted();

    const refused = (code: ImportStepCode, targetId: TargetId, stopIndex?: number): RunStepResult => ({
      kind: 'conflict',
      code,
      targetId,
      ...(stopIndex !== undefined && { stopIndex }),
    });
    const fixed = await checkImportFixedTarget(plan, target);
    if (fixed.kind === 'refused') return refused(fixed.code as ImportStepCode, plan.runId);
    const region = judgeRegion(plan, plan.steps.length, await scanAll(target, plan.prefix));
    if (region) return refused(region.code, region.targetId, pageStepIndex(plan, region.targetId));
    await target.assertResumePending(await assertImportResumeRead(authority), NO_ROWS);
    const access = verifyStoredImportAccess(plan as ImportPlan, await session.collectStoredImportAccessFacts());
    if (access.kind === 'changed') {
      const id = access.issues[0].targetIds[0] ?? plan.runId;
      return refused('target-changed', id, pageStepIndex(plan, id));
    }
    return { kind: 'already-applied', targetId: plan.runId };
  });
}

export const verifyImportSteps = (authority: ImportAuthority, session: ImportRunSession): Promise<RunStepResult> => verifyWrittenImport(session, authority);

// ---------------------------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------------------------

export type ImportResumeCheck = Readonly<{ kind: 'matches' } | { kind: 'refused'; code: ImportRunCode; stepIndex: number | null }>;

const refusedAt = (code: ImportRunCode, stepIndex: number | null): ImportResumeCheck => ({ kind: 'refused', code, stepIndex });

/** The values reserved for steps the run has not reached are still free. */
async function checkReserved(plan: Readonly<ImportPlan>, completedSteps: number, target: ImportRunTargetReader): Promise<ImportRunCode | null> {
  const future = plan.steps.filter((step) => step.index > completedSteps);
  const refs = (kind: string) => new Set(future.filter((step) => step.kind === kind).map((step) => step.ref));
  const personRefs = refs('person.create');
  const people = plan.people.filter((entry) => personRefs.has(entry.ref));
  const roleRefs = refs('role.create');
  const roles = plan.roles.filter((entry) => roleRefs.has(entry.ref));
  const membershipRefs = refs('membership.add');
  const memberships = plan.memberships.filter((entry) => membershipRefs.has(entry.ref));
  const pageRefs = refs('page.create');
  const pages = plan.pages.filter((page) => pageRefs.has(page.ref));
  const revisionRefs = refs('revision.append');
  const revisions = plan.revisions.filter(
    (revision) => revisionRefs.has(revision.ref) || (revision.selected === true && revision.sequence === 1 && pageRefs.has(revision.pageRef)),
  );
  const attachmentRefs = refs('attachment.store');
  const attachments = plan.attachments.filter((attachment) => attachmentRefs.has(attachment.ref));

  const usernames = people.flatMap(({ step }) => (step.kind === 'person.create' ? [step.username] : []));
  const emails = people.flatMap((entry) => entry.syntheticEmail ?? []);
  if (usernames.length > 0 || emails.length > 0) {
    const read = await target.readPeople([], usernames, emails);
    if (read.usernameConflicts.length > 0 || read.emailConflicts.length > 0) return 'identity-taken';
  }
  const names = roles.flatMap(({ step }) => (step.kind === 'role.create' ? [step.normalizedName] : []));
  if (names.length > 0 && (await target.readRoles([], names)).occupiedNormalizedNames.length > 0) return 'role-name-taken';

  const identities = collectAllocatedIdentities({
    runId: plan.runId,
    people,
    roles,
    memberships,
    pages,
    revisions,
    policySlots: plan.permissions.value.explicitPolicies.filter((policy) => pageRefs.has(policy.pageRef)),
    attachments,
  });
  return identities.length > 0 && (await target.checkAllocatedIds(identities)).length > 0 ? 'target-changed' : null;
}

/** What the leaf of the current step's Page write finds of it, after the accounts it refers to were confirmed. */
async function checkPageStepResume(index: number, authority: ImportAuthority, session: ImportRunSession) {
  const step = await session.authorityInput.readAcceptedStep(index);
  const refused = await resolveImportPeople(index, session);
  if (refused) return refused;
  return step?.kind === 'page.create' ? checkPageCreationResume(step, authority) : checkRevisionAppendResume(step as PlannedRevisionAppend, authority);
}

/** Whether a resume (or a read-back of an unfinished run) may start from what the target holds now. Writes nothing. */
export async function checkImportResumeTarget(
  session: ImportRunSession,
  authority: ImportAuthority,
  completedSteps: number,
  target: ImportRunTargetReader,
): Promise<ImportResumeCheck> {
  const { plan } = session;
  const fixed = await checkImportFixedTarget(plan, target);
  if (fixed.kind === 'refused') return refusedAt(fixed.code, null);

  const current = plan.steps[completedSteps];
  const currentStep = current && current.kind !== 'page.verify' && current.kind !== 'run.verify' ? current : null;
  let owned: ImportResumeOwnedRows = NO_ROWS;
  if (currentStep && ['page.create', 'role.create', 'membership.add'].includes(currentStep.kind)) {
    const step = await session.authorityInput.readAcceptedStep(completedSteps);
    const read =
      step?.kind === 'page.create'
        ? await readImportResumeOwnedRows(step, authority)
        : await readPeopleRolesResumeOwnedRows(step as PlannedRole | PlannedMembership, authority);
    if (read.kind !== 'owned') return refusedAt(read.code, completedSteps);
    owned = read.owned;
  }
  await target.assertResumePending(await assertImportResumeRead(authority), owned);

  const occupants = await scanAll(target, plan.prefix);
  const region = judgeRegion(plan, completedSteps, occupants);
  if (region) return refusedAt(region.code, pageStepIndex(plan, region.targetId) ?? null);

  if (currentStep?.kind === 'page.create' || currentStep?.kind === 'revision.append') {
    const checked = await checkPageStepResume(completedSteps, authority, session);
    if (checked.kind === 'conflict' || checked.kind === 'recovery-required') return refusedAt(checked.code, completedSteps);
  }

  const reserved = await checkReserved(plan, completedSteps, target);
  return reserved ? refusedAt(reserved, null) : { kind: 'matches' };
}

/**
 * The read-back of a run that has not finished: the step it stands at, then every step before it. `viewAuthority` counts
 * the current step done, for the case where its write had finished before the progress was recorded.
 */
export async function verifyUnfinishedImport(
  session: ImportRunSession,
  authority: ImportAuthority,
  completedSteps: number,
  viewAuthority: () => ImportAuthority,
): Promise<RunStepResult> {
  const { plan } = session;
  let done = false;
  const current = plan.steps[completedSteps];
  if (current) {
    if (current.kind === 'page.create' || current.kind === 'revision.append') {
      const checked = await checkPageStepResume(completedSteps, authority, session);
      if (checked.kind === 'conflict' || checked.kind === 'recovery-required') return { ...checked, stopIndex: completedSteps };
      done = checked.kind === 'complete';
    } else {
      const result = await dispatchImportStep(completedSteps, 'verify', authority, session);
      // A verification step writes nothing, so it is never half done: only its success lets the run continue.
      const writes = current.kind !== 'page.verify' && current.kind !== 'run.verify';
      const unwritten = writes && result.kind === 'recovery-required' && ['operation-missing', 'target-missing'].includes(result.code);
      if (isStopped(result) && !unwritten) return result;
      done = result.kind === 'already-applied' || result.kind === 'applied';
    }
  }
  // The read-back of the whole run has already covered every step before it.
  if (current?.kind !== 'run.verify') {
    const prior = done ? viewAuthority() : authority;
    const stopped = await withRoleUseCache(session.authorityInput.repository, () => readBackSteps(completedSteps, prior, session));
    if (stopped) return stopped;
  }
  return { kind: 'already-applied', targetId: plan.runId };
}
