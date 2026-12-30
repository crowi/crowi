/**
 * The page access provider of the data import: it reads the sealed permission records and the target's authorization
 * facts, expands the operator's choices, computes and proves every page's access and places the policies. The rules of
 * access are in the computation, inheritance and verification modules; nothing here writes.
 */
import { UserPublicStatus } from '@crowi/api-contract';
import type { BundleRef, DiagnosticId, Digest, ImportExpectedAccess } from '@crowi/import-contract';
import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import { maxLevel } from 'src/models/page-permission-level';
import type { ImportAccessTargetReader } from 'src/repository/import-access-target-repository';
import { MAX_BINDINGS_PER_POLICY } from 'src/service/page-access/policy-bindings';
import {
  collectSyntheticAccessRoles,
  computeExpectedAccess,
  computePageAccess,
  type ExpectedPageAccess,
  type PageAccessProofResult,
  provePageAccess,
} from './access-computation';
import { allocateExplicitImportPolicies } from './access-inheritance';
import type { AccessKind, AccessRoleFact, AccessUniverse, ExpandedPageDecisions, Level, PageAccessInput, PageAccessSource } from './access-types';
import {
  accessDiagnostics,
  accessDigest,
  decisionScopeDigest,
  LEVEL_CODES,
  parseAccessContribution,
  parseAccessDetails,
  verifyAccessContribution,
} from './plan-access-codec';
import {
  AccessBudget,
  type AccessLimits,
  type AccessSources,
  type AccessWorld,
  buildAccessWorld,
  type PageSource,
  readAccessFacts,
  readAccessSources,
} from './plan-access-input';
import { ACCESS_KINDS, createAccessExpander, type PageChoices, parseImportAccessMapping } from './plan-access-mapping';
import { type AfterPrincipal, isRecordedSet, pageAfter, pageRows, type ResolvedComputation, type RowDraft, readable } from './plan-access-rows';
import { accessGroups, existingIncreasesOf, existingRoleAccessOf, levelDifferencesOf, type ProvenAccess, type ProvenPage } from './plan-access-summary';
import type {
  AccessChangeNote,
  AccessDecision,
  AccessDetails,
  AccessDiagnostic,
  AccessFacts,
  AccessLevelDifference,
  AccessPageResult,
  AccessPolicyRow,
  AccessProof,
  AccessReason,
  AccessReport,
  ExistingAccessIncrease,
  ImportAccessMapping,
  ReportPage,
} from './plan-access-types';
import { compareUtf8, importIssue, roleIdOf, sortByRef } from './plan-allocation';
import {
  type AccessAfter,
  type AccessChange,
  type AccessContribution,
  type AccessInput,
  type AccessRecheckInput,
  type AccessValue,
  type Contribution,
  type HistorySelection,
  type ImportPlanProviders,
  type ImportTargetDraft,
  type PlanIssue,
  type PlanRef,
  type PolicyAllocation,
  type TargetId,
} from './plan-types';

export { parseAccessContribution } from './plan-access-codec';
export { parseImportAccessMapping } from './plan-access-mapping';
export { verifyStoredImportAccess } from './plan-access-stored';

type Answer = Contribution<AccessContribution> & Readonly<{ report?: AccessReport }>;

type PlacedPage = Readonly<{ ref: PlanRef; pageId: TargetId; path: string; root: boolean; slot: PolicyAllocation }>;

type Evaluation = Readonly<{
  bundleDigest: Digest;
  sources: AccessSources;
  world: AccessWorld;
  facts: AccessFacts;
  steward: AccessRoleFact;
  draft: Pick<ImportTargetDraft, 'roles' | 'memberships'>;
  pages: readonly PlacedPage[];
  choicesOf: (page: BundleRef<'page'>) => PageChoices;
  diagnostics: readonly AccessDiagnostic[];
  /** The exceptions of the mapping, which have to have decided something. */
  exceptions: ImportAccessMapping['except'];
  unlistedDiagnostics: readonly DiagnosticId[];
  syntheticNames: ReadonlyMap<PlanRef, string>;
  budget: AccessBudget;
  signal?: AbortSignal;
}>;

const issues = (list: readonly PlanIssue[], report?: AccessReport): Answer => ({
  kind: 'issues',
  issues: list,
  complete: true,
  ...(report && { report }),
});

const unfinished = (list: readonly PlanIssue[]): Answer => ({ kind: 'issues', issues: list, complete: false });

const changed = (field = 'permissions'): PlanIssue => importIssue('target-changed', { field });

// ---------------------------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------------------------

type Expansion = Readonly<{
  pagePermission: ReadonlyMap<BundleRef<'page'>, readonly DiagnosticId[]>;
  attachmentPermission: ReadonlyMap<BundleRef<'attachment'>, readonly DiagnosticId[]>;
  history: ReadonlyMap<BundleRef<'page'>, readonly DiagnosticId[]>;
  unmatched: readonly DiagnosticId[];
}>;

function expandDiagnostics(diagnostics: readonly AccessDiagnostic[], sources: AccessSources): Expansion {
  const pagePermission = new Map<BundleRef<'page'>, DiagnosticId[]>();
  const attachmentPermission = new Map<BundleRef<'attachment'>, DiagnosticId[]>();
  const history = new Map<BundleRef<'page'>, DiagnosticId[]>();
  const unmatched: DiagnosticId[] = [];
  const add = <K>(map: Map<K, DiagnosticId[]>, key: K, id: DiagnosticId) => {
    const ids = map.get(key);
    if (ids) ids.push(id);
    else map.set(key, [id]);
  };
  for (const { id, subject, scope, sourceRef } of diagnostics) {
    const page = sourceRef as BundleRef<'page'> | null;
    const attachment = sourceRef as BundleRef<'attachment'> | null;
    if (subject === 'history-access') {
      if (page !== null && sources.pages.has(page)) add(history, page, id);
      else unmatched.push(id);
    } else if (scope === 'selection') {
      if (sources.pages.size === 0 && sources.attachments.size === 0) unmatched.push(id);
      for (const ref of sources.pages.keys()) add(pagePermission, ref, id);
      for (const ref of sources.attachments.keys()) add(attachmentPermission, ref, id);
    } else if (page !== null && sources.pages.has(page)) add(pagePermission, page, id);
    else if (attachment !== null && sources.attachments.has(attachment)) add(attachmentPermission, attachment, id);
    else unmatched.push(id);
  }
  return { pagePermission, attachmentPermission, history, unmatched };
}

// ---------------------------------------------------------------------------------------------
// The evaluation shared by plan and re-check
// ---------------------------------------------------------------------------------------------

function inputOf(source: PageSource, decisions: ExpandedPageDecisions, expansion: Expansion): PageAccessSource {
  return {
    page: source.ref,
    access: source.access,
    permissionLoss: expansion.pagePermission.has(source.ref),
    historyAccess: source.historyAccess,
    historyDiagnostic: expansion.history.has(source.ref),
    attachments: source.attachments.map(({ ref, access }) => ({ ref, access, permissionLoss: expansion.attachmentPermission.has(ref) })),
    pastRevisions: source.revisions.filter((revision) => !revision.current).map(({ ref, access }) => ({ ref, access })),
    decisions,
  };
}

/** What is kept of one proof: the subjects it evaluated are dropped, and only a refusal keeps who it named. */
type Proof =
  | Readonly<{ kind: 'proven'; access: ProvenAccess; proofDigest: Digest }>
  | Readonly<{ kind: 'binding-limit'; observed: number }>
  | Readonly<{ kind: 'steward-unusable' }>
  | Readonly<{ kind: 'mismatch'; userIds: readonly TargetId[] }>;

/** The key under which two pages give the same proof: the grants, levels, and what the check for unexplained reads sees. */
function proofKey(computation: ResolvedComputation, isRoot: boolean): string {
  const { expected, applied } = computation;
  const likeSubjects = (kind: AccessKind) => applied.filter((entry) => entry.kind === kind && entry.choice === 'like-page').flatMap((entry) => entry.subjects);
  const likeFiles = new Set<string>(likeSubjects('differentFiles'));
  const likeHistory = likeSubjects('differentHistory').length > 0;
  const targets = expected.sources.filter(({ subject }) => {
    if (subject.startsWith('attachment/')) return !likeFiles.has(subject);
    if (subject.startsWith('revision/')) return expected.historyChoice === 'all' && !likeHistory;
    return true;
  });
  const reads = computation.levels.map((_, i) => (targets.every((target) => readable(target.values[i].lo)) ? '1' : '0')).join('');
  return JSON.stringify([
    computation.everyone,
    computation.roles,
    computation.individuals,
    computation.synthetic.map(({ ref, level }) => [ref, level]),
    computation.levels,
    computation.activationIncreases.map((entry) => entry.userId),
    isRoot,
    expected.replaced,
    reads,
  ]);
}

type PageOutcome = Readonly<{
  page: PlacedPage;
  report: ReportPage;
  proof: Extract<Proof, { kind: 'proven' }>;
  rows: readonly RowDraft[];
  after: Digest;
}>;

type SyntheticMembers = ReturnType<typeof collectSyntheticAccessRoles>[number] & Readonly<{ userIds: readonly TargetId[] }>;

/** Keeps of a proof what the plan and the report read, sharing the bindings of pages that hold the same ones. */
function keptProof(
  result: PageAccessProofResult,
  computation: ResolvedComputation,
  sharedBindings: Map<string, readonly CanonicalPageAccessBinding[]>,
  budget: AccessBudget,
): Proof {
  if (result.kind === 'binding-limit' || result.kind === 'steward-unusable') return result;
  if (result.kind === 'mismatch') {
    return { kind: 'mismatch', userIds: result.subjects.flatMap((subject) => (subject.userId === null ? [] : [subject.userId])) };
  }
  let bindings = sharedBindings.get(result.bindingDigest);
  if (!bindings) {
    bindings = result.bindings;
    budget.hold(...bindings.map((binding) => String(binding.principalId)));
    sharedBindings.set(result.bindingDigest, bindings);
  }
  const levelString = result.subjects.map((subject) => LEVEL_CODES[subject.level]).join('');
  budget.hold(levelString, computation.levels.join(''));
  return {
    kind: 'proven',
    proofDigest: accessDigest([result.bindingDigest, levelString]),
    access: {
      bindings,
      bindingDigest: result.bindingDigest,
      levelString,
      everyone: computation.everyone,
      levels: computation.levels,
      synthetic: computation.synthetic.map(({ ref, level }) => ({ ref, level })),
    },
  };
}

/** The values of each descriptor on the page before any narrowing decision took readers away. */
function valuesBeforeNarrowing(universe: AccessUniverse, page: PageAccessSource): NonNullable<ExpectedPageAccess['values']> {
  const decisions: ExpandedPageDecisions = { ...page.decisions, differentFiles: 'like-page', differentHistory: 'like-page' };
  const { values } = computeExpectedAccess(universe, { ...page, decisions });
  if (!values) throw new Error('import access: a decided page has no values before narrowing');
  return values;
}

/**
 * Runs the whole access computation over the planned pages, in either mode. A page at a time: the results are dropped
 * as soon as their rows, levels and summary are kept.
 */
function evaluate(input: Evaluation): Answer {
  const { bundleDigest, sources, world, facts, steward, draft, pages, choicesOf, diagnostics, budget, signal } = input;
  const { universe } = world;
  const expansion = expandDiagnostics(diagnostics, sources);
  if (expansion.unmatched.length > 0) {
    return issues(expansion.unmatched.map((diagnosticId) => importIssue('preparation-rejected', { reason: 'access-diagnostic-unmatched', diagnosticId })));
  }

  const inputFor = (page: PlacedPage): { value: PageAccessInput; source: PageSource | null; choices: PageChoices | null } => {
    if (page.ref === 'helper/root') return { value: { page: 'helper/root' }, source: null, choices: null };
    const source = sources.pages.get(page.ref as BundleRef<'page'>);
    if (!source) throw new Error('import access: a planned page is not in the bundle');
    const choices = choicesOf(source.ref);
    return { value: inputOf(source, choices.decisions, expansion), source, choices };
  };
  const compute = (page: PlacedPage) => {
    signal?.throwIfAborted();
    const prepared = inputFor(page);
    return { ...prepared, computation: computePageAccess(universe, prepared.value) };
  };

  // The synthetic Roles of every page, before any page is proven. One entry per set of people is all that is kept.
  const synthetic = new Map<PlanRef, SyntheticMembers>();
  for (const page of pages) {
    const { computation } = compute(page);
    if (computation.kind !== 'resolved') continue;
    for (const role of collectSyntheticAccessRoles([computation])) {
      if (synthetic.has(role.ref)) continue;
      const userIds = computation.synthetic.find((found) => found.ref === role.ref)?.userIds ?? [];
      budget.hold(role.ref, ...role.people, ...userIds);
      synthetic.set(role.ref, { ...role, userIds });
    }
  }
  const syntheticRoles = sortByRef([...synthetic.values()]);
  const planned = new Map<PlanRef, TargetId>(draft.roles.map((entry) => [entry.ref, roleIdOf(entry)]));
  if (syntheticRoles.some((role) => !planned.has(role.ref))) return discovery(input, syntheticRoles, expansion);

  const syntheticIds = new Map<PlanRef, TargetId>(syntheticRoles.map((role) => [role.ref, planned.get(role.ref) as TargetId]));
  const members = syntheticRoles.map((role) => ({ roleId: syntheticIds.get(role.ref) as TargetId, userIds: role.userIds }));
  const membersById = new Map(members.map((role) => [role.roleId, role.userIds]));

  const sortedRoles = [...universe.roles].sort((a, b) => compareUtf8(a.roleId, b.roleId));
  const sortedActors = [...universe.actors].sort((a, b) => compareUtf8(a.userId, b.userId));
  const proofRoleIds = [...sortedRoles.map((role) => role.roleId), ...members.map((role) => role.roleId)].sort(compareUtf8);
  const proofUserIds = sortedActors.map((actor) => actor.userId);
  const roleIndex = new Map(sortedRoles.map((role, i) => [role.roleId, 1 + i]));
  const actorsAt = 1 + sortedRoles.length;

  const proofCache = new Map<Digest, Proof>();
  const sharedBindings = new Map<string, readonly CanonicalPageAccessBinding[]>();
  const afterCache = new Map<string, Digest>();
  const afters = new Map<Digest, AccessAfter>();
  /** The ones a row names, which alone go into the contribution. */
  const usedAfters = new Set<Digest>();
  const befores = new Map<Digest, ImportExpectedAccess>();
  const beforeDigests = new WeakMap<ImportExpectedAccess, Digest>();
  const proofs = new Map<Digest, AccessProof>();
  const outcomes: PageOutcome[] = [];
  const historySelections: HistorySelection[] = [];
  const decisions: AccessDecision[] = [];
  const pending: AccessReport['pending'][number][] = [];
  const levelDifferences: AccessLevelDifference[] = [];
  const unresolved = new Set<DiagnosticId>();
  const used = new Set<string>();
  const failures: PlanIssue[] = [];
  const stewardPages: PlanRef[] = [];
  const mismatchPages: PlanRef[] = [];
  const mismatchUsers = new Set<TargetId>();
  let unresolvedPages = 0;
  let unlisted = false;

  const principalsOf = (computation: ResolvedComputation): AfterPrincipal[] => {
    const found = new Map<TargetId, AfterPrincipal>();
    const addRole = (roleId: TargetId) => {
      const index = roleIndex.get(roleId);
      if (index === undefined) return;
      const info = world.roles.get(roleId);
      found.set(roleId, { principal: 'role', targetId: roleId, level: computation.levels[index], name: info?.name ?? '', ref: info?.ref ?? null });
    };
    if (universe.stewardRoleId !== universe.everyoneRoleId) addRole(universe.stewardRoleId);
    for (const role of sortedRoles) if (role.sourceRefs.length > 0) addRole(role.roleId);
    for (const role of computation.expected.replacement?.roles ?? []) addRole(role.id);
    for (const role of computation.synthetic) {
      const roleId = syntheticIds.get(role.ref) as TargetId;
      found.set(roleId, {
        principal: 'role',
        targetId: roleId,
        level: maxLevel(computation.everyone, role.level),
        name: world.roles.get(roleId)?.name ?? '',
        ref: role.ref,
      });
    }
    sortedActors.forEach((actor, offset) => {
      if (actor.sourceRefs.length === 0) return;
      const info = world.people.get(actor.userId);
      found.set(actor.userId, {
        principal: 'person',
        targetId: actor.userId,
        level: computation.levels[actorsAt + offset],
        name: info?.name ?? '',
        ref: info?.ref ?? null,
      });
    });
    return [...found.values()];
  };

  const beforeDigest = (value: ImportExpectedAccess): Digest => {
    let found = beforeDigests.get(value);
    if (found === undefined) {
      found = accessDigest(value);
      beforeDigests.set(value, found);
      if (!befores.has(found)) {
        befores.set(found, value);
        budget.contribute({ digest: found, value });
      }
    }
    return found;
  };

  const changeOf = (row: RowDraft, after: Digest, targetPolicyId: TargetId): AccessChange => ({
    subject: row.subject,
    page: row.page,
    action: row.action,
    diagnosticIds: row.diagnosticIds,
    before: row.before === null ? null : beforeDigest(row.before),
    after,
    targetPolicyId,
  });
  const noteOf = (row: RowDraft): AccessChangeNote => ({
    subject: row.subject,
    action: row.action,
    reasons: row.reasons,
    ...(row.activationIncreases && { activationIncreases: row.activationIncreases }),
  });

  for (const page of pages) {
    const { value, source, choices, computation } = compute(page);
    const applied = computation.kind === 'resolved' ? computation.applied : computation.expected.applied;
    const report: ReportPage = { ref: page.ref, path: page.path, title: source?.title ?? null };
    const historyIds = (source && expansion.history.get(source.ref)) ?? [];
    const pageIds = (source && expansion.pagePermission.get(source.ref)) ?? [];

    let pageSignedIn = false;
    if (source) {
      const choiceOf = (kind: AccessKind) => applied.find((entry) => entry.kind === kind);
      for (const { kind } of [...applied, ...(computation.kind === 'unresolved' ? computation.missing : [])]) {
        const winner = (choices as PageChoices).winners.get(kind);
        if (winner !== undefined) used.add(`${winner}\0${kind}`);
      }
      if (!choiceOf('unknownPages')) for (const id of pageIds) unresolved.add(id);
      const files = new Set<string>(choiceOf('differentFiles')?.subjects ?? []);
      for (const attachment of source.attachments) {
        if (!files.has(attachment.ref)) for (const id of expansion.attachmentPermission.get(attachment.ref) ?? []) unresolved.add(id);
      }
      if (!choiceOf('differentHistory')) for (const id of historyIds) unresolved.add(id);

      // A bundle with unlisted people is warned about once a recorded set is, or can be, adopted.
      if (input.unlistedDiagnostics.length > 0) {
        const entry = computation.expected.sources[0];
        pageSignedIn = isRecordedSet(source.access, entry?.values ?? [], sources.recordedAccessEligible);
        const missing = computation.kind === 'unresolved' && computation.missing.some((found) => found.kind === 'unknownPages');
        // An unrecorded anonymous or link level does not keep the recorded set from being adopted; a recorded one does.
        const publicReaders = readable(source.access.expectedAccess?.anonymous ?? null) || readable(source.access.expectedAccess?.linkClaimant ?? null);
        const recorded = choiceOf('unknownPages')?.choice === 'use-recorded-access';
        const narrowedFiles = choiceOf('differentFiles')?.choice === 'narrow-page';
        const undecidedFiles = computation.kind === 'unresolved' && computation.missing.some((found) => found.kind === 'differentFiles');
        const attachmentSets = source.attachments.some((attachment) => {
          const found = computation.expected.sources.find((candidate) => candidate.subject === attachment.ref);
          return !!found && isRecordedSet(attachment.access, found.values, sources.recordedAccessEligible);
        });
        if (recorded || (missing && pageSignedIn && !publicReaders) || (attachmentSets && (narrowedFiles || undecidedFiles))) unlisted = true;
      }
    }

    // The history choice of every bundle page, whatever the page's own state.
    let selection: HistorySelection | null = null;
    if (source) {
      const past = source.revisions.some((revision) => !revision.current);
      const choice = computation.expected.historyChoice;
      const history = applied.find((entry) => entry.kind === 'differentHistory')?.choice;
      const approval: HistorySelection['approval'] =
        choice === 'current-only'
          ? past || historyIds.length > 0
            ? 'exclude-history'
            : 'none'
          : history === 'like-page'
            ? 'expose-history'
            : history === 'narrow-page'
              ? 'narrow-page'
              : 'none';
      selection = { page: source.ref, choice, approval, diagnosticIds: [...historyIds].sort(compareUtf8) };
      budget.contribute(selection);
      historySelections.push(selection);
    }

    if (computation.kind === 'unresolved') {
      unresolvedPages++;
      const ref = (source as PageSource).ref;
      for (const missing of computation.missing) {
        const targets = missing.kind === 'cannotExpress' ? computation.problems.map((problem) => problem.descriptor) : [];
        const targetIds = [
          ...new Set(
            targets.flatMap((descriptor) => (descriptor.kind === 'role' ? [descriptor.roleId] : descriptor.kind === 'actor' ? [descriptor.userId] : [])),
          ),
        ].sort(compareUtf8);
        failures.push(importIssue('decision-missing', { field: missing.kind, reason: missing.reason, refs: [...missing.subjects], targetIds }));
      }
      const subjects = [...new Set(computation.missing.flatMap((missing) => missing.subjects))].sort(compareUtf8);
      budget.hold(ref, ...subjects);
      pending.push({
        page: ref,
        subjects,
        kinds: ACCESS_KINDS.filter((kind) => computation.missing.some((missing) => missing.kind === kind)),
        diagnosticIds: [...new Set([...pageIds, ...historyIds])].sort(compareUtf8),
      });
      for (const difference of levelDifferencesOf(source as PageSource, computation, world, budget)) levelDifferences.push(difference);
      continue;
    }

    const isRoot = page.ref === 'helper/root';
    const key = accessDigest(proofKey(computation, isRoot));
    let proof = proofCache.get(key);
    if (!proof) {
      proof = keptProof(provePageAccess(universe, value, computation, members, syntheticIds), computation, sharedBindings, budget);
      budget.hold(key);
      proofCache.set(key, proof);
    }
    if (proof.kind === 'binding-limit') {
      failures.push(importIssue('role-limit', { field: 'bindings', refs: [page.ref], observed: proof.observed, limit: MAX_BINDINGS_PER_POLICY }));
      continue;
    }
    if (proof.kind === 'steward-unusable') {
      stewardPages.push(page.ref);
      continue;
    }
    if (proof.kind === 'mismatch') {
      mismatchPages.push(page.ref);
      for (const userId of proof.userIds) mismatchUsers.add(userId);
      continue;
    }
    if (!proofs.has(proof.proofDigest)) {
      const entry = { digest: proof.proofDigest, policyBindingDigest: proof.access.bindingDigest, levels: proof.access.levelString };
      proofs.set(entry.digest, entry);
      budget.contribute(entry);
    }

    const afterKey = `${key}\0${computation.expected.replacement?.roles?.map((role) => role.id).join(',') ?? ''}`;
    let after = afterCache.get(afterKey);
    if (after === undefined) {
      const afterValue = pageAfter(computation.everyone, principalsOf(computation));
      after = accessDigest(afterValue);
      if (!afters.has(after)) {
        afters.set(after, afterValue);
        budget.hold(after, ...afterValue.principals.map(({ name }) => name));
      }
      afterCache.set(afterKey, after);
    }

    const rows: RowDraft[] = [];
    if (source && selection) {
      const mappedRoleLevels = sortedRoles.flatMap((role, i) => (world.mappedRoleIds.has(role.roleId) ? [computation.levels[1 + i]] : []));
      const attachmentIds = new Map(source.attachments.map(({ ref }) => [ref, [...(expansion.attachmentPermission.get(ref) ?? [])].sort(compareUtf8)]));
      for (const row of pageRows({
        source,
        computation,
        selection,
        diagnosticIds: { permission: pageIds, history: [...historyIds].sort(compareUtf8), attachments: attachmentIds },
        mappedRoleLevels,
        everyone: computation.levels[0],
        recordedEligible: sources.recordedAccessEligible,
        beforeNarrowing: () => valuesBeforeNarrowing(universe, value as PageAccessSource),
      })) {
        if (!usedAfters.has(after)) {
          usedAfters.add(after);
          budget.contribute({ digest: after, value: afters.get(after) });
        }
        budget.contribute(changeOf(row, after, page.slot.policyId));
        budget.contribute(noteOf(row));
        rows.push(row);
      }
      for (const entry of computation.applied) {
        const { kind } = entry;
        const ids =
          kind === 'unknownPages'
            ? pageIds
            : kind === 'differentFiles'
              ? entry.subjects.flatMap((ref) => expansion.attachmentPermission.get(ref as BundleRef<'attachment'>) ?? [])
              : kind === 'differentHistory'
                ? historyIds
                : [];
        const record = {
          page: source.ref,
          kind,
          choice: entry.choice,
          ...(kind === 'unknownPages' && { from: (choices as PageChoices).decisions.unknownPages?.from }),
          subjects: entry.subjects,
          diagnosticIds: [...new Set(ids)].sort(compareUtf8),
        } satisfies Omit<AccessDecision, 'scopeDigest'>;
        const decision = { ...record, scopeDigest: decisionScopeDigest(bundleDigest, record) };
        budget.contribute(decision);
        decisions.push(decision);
      }
    }
    const placed = { page: page.ref, pageId: page.pageId, policyId: page.slot.policyId, own: true, anchorPageId: page.pageId, proofDigest: proof.proofDigest };
    budget.contribute(placed);
    outcomes.push({ page, report, proof, rows, after });
  }

  if (mismatchPages.length > 0) {
    failures.push(
      importIssue('preparation-rejected', { reason: 'access-proof-mismatch', refs: mismatchPages, targetIds: [...mismatchUsers].sort(compareUtf8) }),
    );
  }
  if (stewardPages.length > 0) failures.push(importIssue('preparation-rejected', { reason: 'access-steward-unusable', refs: stewardPages }));

  if (unresolvedPages === 0 && failures.length === 0) {
    input.exceptions?.forEach((exception, i) => {
      for (const kind of ACCESS_KINDS) {
        if (exception[kind] !== undefined && !used.has(`${i}\0${kind}`)) {
          failures.push(importIssue('decision-invalid', { field: `access.except.${i}`, reason: 'unused' }));
        }
      }
    });
  }
  const unsettled = diagnostics.filter((diagnostic) => unresolved.has(diagnostic.id));
  for (const diagnostic of unsettled) {
    failures.push(importIssue('decision-missing', { diagnosticId: diagnostic.id, refs: diagnostic.sourceRef ? [diagnostic.sourceRef] : [] }));
  }

  // Placement needs every page; a report of an unfinished plan shows each page under a policy of its own.
  const placement =
    failures.length === 0
      ? allocateExplicitImportPolicies({
          pages: outcomes.map(({ page, proof }) => ({
            ref: page.ref,
            pageId: page.pageId,
            path: page.path,
            root: page.root,
            bindings: proof.access.bindings,
            slot: page.slot,
          })),
        })
      : null;
  const placedByRef = new Map(placement?.pages.map((page) => [page.ref, page]) ?? []);

  const changes: (AccessChange & { reasons: readonly AccessReason[] })[] = [];
  const notes: AccessChangeNote[] = [];
  for (const { page, rows, after } of outcomes) {
    const targetPolicyId = placedByRef.get(page.ref)?.policyId ?? page.slot.policyId;
    for (const row of rows) {
      changes.push({ ...changeOf(row, after, targetPolicyId), reasons: row.reasons });
      notes.push(noteOf(row));
    }
  }
  const rowOrder = (a: { subject: string; action: string }, b: { subject: string; action: string }) =>
    compareUtf8(a.subject, b.subject) || compareUtf8(a.action, b.action);
  changes.sort(rowOrder);
  notes.sort(rowOrder);
  const accessChanges = changes.map(({ reasons: _reasons, ...change }) => change);
  const byDigest = <T>(values: ReadonlyMap<Digest, T>, usedDigests: ReadonlySet<Digest>): AccessValue<T>[] =>
    [...values]
      .filter(([digest]) => usedDigests.has(digest))
      .sort(([a], [b]) => compareUtf8(a, b))
      .map(([digest, value]) => ({ digest, value }));
  const accessBefores = byDigest(befores, new Set(accessChanges.flatMap((change) => (change.before === null ? [] : [change.before]))));
  const accessAfters = byDigest(afters, usedAfters);

  const existingIncreases = existingIncreasesOf(draft.memberships, facts, world.people, universe.everyoneRoleId, budget);

  const proven: ProvenPage[] = outcomes.map(({ report, proof }) => ({ page: report, access: proof.access }));
  const report = buildReport({
    input,
    proven,
    outcomes,
    changes,
    accessBefores,
    accessAfters,
    decisions,
    syntheticRoles: syntheticRoles.map(({ ref, name, people }) => ({ ref, name, people, roleId: syntheticIds.get(ref) as TargetId })),
    membersById,
    existingIncreases,
    pending,
    levelDifferences,
    unlisted,
  });
  if (failures.length > 0 || !placement) return issues(failures, report);

  const proofByRef = new Map(outcomes.map((outcome) => [outcome.page.ref, outcome.proof.proofDigest]));
  const detailPages: AccessPageResult[] = sortByRef(placement.pages).map(({ ref, pageId, policyId, own, anchorPageId }) => ({
    page: ref,
    pageId,
    policyId,
    own,
    anchorPageId,
    proofDigest: proofByRef.get(ref) as Digest,
  }));
  const explicit = sortByRef(placement.explicitPolicies.map((policy) => ({ ...policy, ref: policy.pageRef })));
  const policies: AccessPolicyRow[] = explicit
    .map(({ policyId, bindings, bindingDigest }) => ({ policyId, bindings, bindingDigest }))
    .sort((a, b) => compareUtf8(a.policyId, b.policyId));
  const explicitPolicies = explicit.map(({ ref: _ref, bindings: _bindings, bindingDigest: _digest, ...slot }) => slot);
  for (const policy of policies) budget.contribute(policy);
  for (const policy of explicitPolicies) budget.contribute(policy);

  const details: AccessDetails = {
    stage: 'final',
    steward,
    diagnostics: [...diagnostics],
    decisions: decisions.sort((a, b) => compareUtf8(a.page, b.page) || ACCESS_KINDS.indexOf(a.kind) - ACCESS_KINDS.indexOf(b.kind)),
    facts,
    syntheticRoles: syntheticRoles.map(({ ref, name, people }) => ({ ref, name: input.syntheticNames.get(ref) ?? name, people })),
    pages: detailPages,
    policies,
    proofSubjects: { roleIds: proofRoleIds, userIds: proofUserIds },
    proofs: [...proofs.values()].sort((a, b) => compareUtf8(a.digest, b.digest)),
    notes,
    existingIncreases,
  };
  for (const fact of [...facts.actors, ...facts.roles, ...facts.existingScopes, ...diagnostics]) budget.contribute(fact);

  const value: AccessContribution = {
    selectedRevisionRefs: selectedRevisionsOf(sources, historySelections, pages),
    syntheticRoles: syntheticRoles.map((role) => ({ ref: role.ref, name: input.syntheticNames.get(role.ref) ?? role.name })),
    syntheticMemberships: syntheticRoles.flatMap((role) => role.people.map((person) => ({ person, role: role.ref }))),
    resolvedDecisionIds: diagnostics.map((diagnostic) => diagnostic.id).sort(compareUtf8),
    historySelections: sortByRef(historySelections.map((selection) => ({ ...selection, ref: selection.page }))).map(({ ref: _ref, ...selection }) => selection),
    accessChanges,
    accessBefores,
    accessAfters,
    explicitPolicies,
    details: details as unknown as AccessContribution['details'],
  };
  budget.contribute([value.selectedRevisionRefs, value.syntheticRoles, value.syntheticMemberships, value.resolvedDecisionIds]);
  budget.contribute([steward, details.syntheticRoles, details.proofSubjects, facts.stewardStateUserIds]);
  return { kind: 'complete', value, report };
}

function selectedRevisionsOf(sources: AccessSources, selections: readonly HistorySelection[], pages: readonly PlacedPage[]): PlanRef[] {
  const choices = new Map(selections.map((selection) => [selection.page, selection.choice]));
  const selected: PlanRef[] = [];
  for (const source of sources.pages.values()) {
    const all = choices.get(source.ref) === 'all';
    for (const revision of source.revisions) if (all || revision.current) selected.push(revision.ref);
  }
  if (pages.some((page) => page.ref === 'helper/root')) selected.push('helper/revision/root');
  return selected.sort(compareUtf8);
}

/** The pages with no synthetic Role planned yet: the Roles to plan, and nothing that depends on them. */
function discovery(input: Evaluation, syntheticRoles: ReturnType<typeof collectSyntheticAccessRoles>, expansion: Expansion): Answer {
  const { sources, pages, budget } = input;
  const historySelections: HistorySelection[] = [];
  for (const source of sortByRef([...sources.pages.values()])) {
    const past = source.revisions.some((revision) => !revision.current);
    const ids = [...(expansion.history.get(source.ref) ?? [])].sort(compareUtf8);
    const selection: HistorySelection = {
      page: source.ref,
      choice: 'current-only',
      approval: past || ids.length > 0 ? 'exclude-history' : 'none',
      diagnosticIds: ids,
    };
    budget.contribute(selection);
    historySelections.push(selection);
  }
  const value: AccessContribution = {
    selectedRevisionRefs: selectedRevisionsOf(sources, historySelections, pages),
    syntheticRoles: syntheticRoles.map((role) => ({ ref: role.ref, name: role.name })),
    syntheticMemberships: syntheticRoles.flatMap((role) => role.people.map((person) => ({ person, role: role.ref }))),
    resolvedDecisionIds: [],
    historySelections,
    accessChanges: [],
    accessBefores: [],
    accessAfters: [],
    explicitPolicies: [],
    details: { stage: 'discovery' },
  };
  for (const membership of value.syntheticMemberships) budget.contribute(membership);
  return { kind: 'complete', value };
}

type ReportInput = Readonly<{
  input: Evaluation;
  proven: readonly ProvenPage[];
  outcomes: readonly PageOutcome[];
  changes: AccessReport['changes'];
  accessBefores: AccessReport['accessBefores'];
  accessAfters: AccessReport['accessAfters'];
  decisions: readonly AccessDecision[];
  syntheticRoles: NonNullable<AccessReport['summary']>['syntheticRoles'];
  membersById: ReadonlyMap<TargetId, readonly TargetId[]>;
  existingIncreases: readonly ExistingAccessIncrease[];
  pending: AccessReport['pending'];
  levelDifferences: AccessReport['levelDifferences'];
  unlisted: boolean;
}>;

function buildReport(report: ReportInput): AccessReport {
  const { input, proven, outcomes } = report;
  const { world, facts, steward, budget } = input;
  const activations = new Map<TargetId, (ReportPage & { before: Level; after: Level })[]>();
  // Allowing an increase always makes a page row, which carries it.
  for (const { report: page, rows } of outcomes) {
    for (const { userId, before, after } of rows.flatMap((row) => row.activationIncreases ?? [])) {
      budget.hold(userId, page.ref);
      const pages = activations.get(userId) ?? [];
      pages.push({ ...page, before, after });
      activations.set(userId, pages);
    }
  }
  const invitedUserIds = facts.actors.filter((actor) => actor.name === '' && actor.status === UserPublicStatus.INVITED).map((actor) => actor.userId);
  return {
    summary: {
      steward,
      groups: accessGroups(proven, world, report.membersById, budget),
      decisions: report.decisions,
      syntheticRoles: report.syntheticRoles,
      existingIncreases: report.existingIncreases,
    },
    changes: report.changes,
    accessBefores: report.accessBefores,
    accessAfters: report.accessAfters,
    activationIncreases: [...activations.keys()].sort(compareUtf8).map((userId) => ({
      userId,
      name: world.people.get(userId)?.name ?? '',
      pages: sortByRef(activations.get(userId) as (ReportPage & { before: Level; after: Level })[]),
    })),
    pending: report.pending,
    levelDifferences: report.levelDifferences,
    existingRoleAccess: existingRoleAccessOf(proven, world, facts, budget),
    ...(report.unlisted && { unlistedPeopleWarning: true as const }),
    ...(invitedUserIds.length > 0 && { invitedUserIds }),
  };
}

// ---------------------------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------------------------

const unlistedDiagnosticsOf = (input: AccessInput | AccessRecheckInput, eligible: boolean): DiagnosticId[] =>
  eligible
    ? input.requiredDecisions
        .filter((found) => found.code === 'import.confluence.unlisted_people' && found.subject === 'permission' && found.scope === 'selection')
        .map((found) => found.id)
    : [];

const activeMember = (facts: AccessFacts, stewardRoleId: TargetId, everyoneRoleId: TargetId): boolean =>
  facts.actors.some((actor) => actor.status === UserPublicStatus.ACTIVE && (stewardRoleId === everyoneRoleId || actor.roleIds.includes(stewardRoleId)));

/** The ReaderSets of a mapping name existing active Roles other than everyone. */
function checkReaderSets(mapping: ImportAccessMapping, facts: AccessFacts, everyoneRoleId: TargetId): PlanIssue[] {
  const active = new Set(facts.roles.map((role) => role.roleId));
  const found: PlanIssue[] = [];
  const check = (value: unknown, field: string) => {
    if (typeof value !== 'object' || value === null) return;
    for (const { id } of (value as { roles?: { id: TargetId }[] }).roles ?? []) {
      if (id === everyoneRoleId) found.push(importIssue('mapping-invalid', { reason: 'schema', field }));
      else if (!active.has(id)) found.push(importIssue('mapping-invalid', { reason: 'role', field }));
    }
  };
  check(mapping.unknownPages, 'access.unknownPages');
  check(mapping.publicPages, 'access.publicPages');
  mapping.except?.forEach((exception, i) => {
    check(exception.unknownPages, `access.except.${i}.unknownPages`);
    check(exception.publicPages, `access.except.${i}.publicPages`);
  });
  return found;
}

const placedOf = (
  pages: readonly Readonly<{ ref: PlanRef; pageId: TargetId; path: string; reason: string }>[],
  slotOf: (ref: PlanRef, i: number) => PolicyAllocation,
): PlacedPage[] =>
  pages.map((page, i) => ({
    ref: page.ref,
    pageId: page.pageId,
    path: page.path,
    root: page.reason === 'root' || page.reason === 'helper',
    slot: slotOf(page.ref, i),
  }));

export function createImportAccessProvider({
  reader,
  limits,
}: Readonly<{ reader: ImportAccessTargetReader; limits?: AccessLimits }>): NonNullable<ImportPlanProviders['access']> {
  async function planMode(input: AccessInput): Promise<Answer> {
    const parsed = parseImportAccessMapping(input.mappingAccess);
    if (parsed.kind === 'issues') return { ...parsed };
    const mapping = parsed.value;
    const { draft, bundle } = input;
    const everyoneRoleId = draft.target.everyoneId;
    const budget = new AccessBudget(limits);
    const sources = await readAccessSources(bundle, budget);

    const unknownExceptions = (mapping.except ?? []).flatMap((exception, i) =>
      sources.pages.has(exception.page) ? [] : [importIssue('decision-invalid', { field: `access.except.${i}`, reason: 'page' })],
    );
    if (unknownExceptions.length > 0) return issues(unknownExceptions);

    const read = await readAccessFacts(reader, draft, mapping.steward, budget, bundle.signal);
    if (read.kind === 'issues') return unfinished(read.issues);
    const { facts } = read;
    const readerSets = checkReaderSets(mapping, facts, everyoneRoleId);
    if (readerSets.length > 0) return issues(readerSets);
    const steward = facts.roles.find((role) => role.roleId === mapping.steward);
    if (!steward) return issues([importIssue('mapped-role-unusable', { targetIds: [mapping.steward], field: 'access.steward' })]);
    if (!activeMember(facts, mapping.steward, everyoneRoleId)) {
      return issues([importIssue('preparation-rejected', { reason: 'access-steward-unusable', targetIds: [mapping.steward] })]);
    }
    const world = buildAccessWorld(draft, facts, sources, everyoneRoleId, mapping.steward);
    if (world.kind === 'issues') return issues(world.issues);

    const slots = new Map<PlanRef, PolicyAllocation>(draft.pages.map((page) => [page.ref, page.policySlots[0]]));
    const pages = placedOf(draft.pages, (ref) => slots.get(ref) as PolicyAllocation);
    const parents = new Map<PlanRef, PlanRef | null>(draft.pages.map((page) => [page.ref, page.parent]));
    return evaluate({
      bundleDigest: bundle.bundleDigest,
      sources,
      world: world.world,
      facts,
      steward,
      draft,
      pages,
      choicesOf: createAccessExpander(mapping, parents),
      diagnostics: accessDiagnostics(input.requiredDecisions),
      exceptions: mapping.except,
      unlistedDiagnostics: unlistedDiagnosticsOf(input, sources.recordedAccessEligible),
      syntheticNames: new Map(),
      budget,
      signal: bundle.signal,
    });
  }

  async function recheckMode(input: AccessRecheckInput): Promise<Answer> {
    const { accepted, access, bundle } = input;
    const details = parseAccessDetails(access.details);
    if (details.stage !== 'final') return { kind: 'issues', issues: [changed()], complete: true };
    const everyoneRoleId = accepted.target.everyoneId;
    const budget = new AccessBudget(limits);
    const sources = await readAccessSources(bundle, budget);
    const read = await readAccessFacts(reader, accepted, details.steward.roleId, budget, bundle.signal);
    if (read.kind === 'issues') return unfinished(read.issues);
    const { facts } = read;
    if (accessDigest(facts) !== accessDigest(details.facts)) return unfinished([changed()]);
    const steward = facts.roles.find((role) => role.roleId === details.steward.roleId);
    if (!steward || accessDigest(steward) !== accessDigest(details.steward)) return unfinished([changed()]);
    const world = buildAccessWorld(accepted, facts, sources, everyoneRoleId, steward.roleId);
    if (world.kind === 'issues') return unfinished(world.issues);

    const slots = new Map<PlanRef, PolicyAllocation>(access.explicitPolicies.map(({ bindingCount: _bindingCount, ...slot }) => [slot.pageRef, slot]));
    const template = slots.values().next().value;
    if (!template && accepted.pages.length > 0) return unfinished([changed()]);
    // A page without a policy of its own only needs a placeholder, which must not turn out to own one.
    const dummies = new Set<TargetId>();
    const pages = placedOf(accepted.pages, (ref, i) => {
      const slot = slots.get(ref);
      if (slot) return slot;
      const policyId = `ffffff${i.toString(16).padStart(18, '0')}`;
      dummies.add(policyId);
      return { ...(template as PolicyAllocation), pageRef: ref, policyId };
    });
    const chosen = new Map<PlanRef, ExpandedPageDecisions>();
    for (const decision of details.decisions) {
      chosen.set(decision.page, {
        ...chosen.get(decision.page),
        [decision.kind]: decision.kind === 'unknownPages' ? { choice: decision.choice, from: decision.from } : decision.choice,
      });
    }
    const answer = evaluate({
      bundleDigest: bundle.bundleDigest,
      sources,
      world: world.world,
      facts,
      steward,
      draft: accepted,
      pages,
      choicesOf: (page) => ({ decisions: chosen.get(page) ?? {}, winners: new Map() }),
      diagnostics: accessDiagnostics(input.requiredDecisions),
      exceptions: [],
      unlistedDiagnostics: [],
      syntheticNames: new Map(accepted.permissions.value.syntheticRoles.map((role) => [role.ref, role.name])),
      budget,
      signal: bundle.signal,
    });
    if (answer.kind === 'issues') return { kind: 'issues', issues: answer.issues, complete: answer.complete };
    if (answer.value.explicitPolicies.some((policy) => dummies.has(policy.policyId))) return { kind: 'issues', issues: [changed()], complete: true };
    return { kind: 'complete', value: answer.value };
  }

  return {
    plan: (input) => (input.mode === 'recheck' ? recheckMode(input) : planMode(input)),
    parse: parseAccessContribution,
    verify: verifyAccessContribution,
  };
}
