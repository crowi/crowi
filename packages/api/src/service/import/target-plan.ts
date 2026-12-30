/**
 * Builds the target plan of a sealed bundle, and re-checks an accepted plan right before it is applied. Only reads: the
 * bundle, the mapping file, the target through its read-only port and the providers.
 */

import { UserPublicStatus } from '@crowi/api-contract';
import {
  type BundleManifest,
  type BundleRef,
  type DiagnosticId,
  type Digest,
  enumerateBodyRewriteSites,
  ImportBundleError,
  type ImportExpectedAccess,
  IndexBudget,
  indexEntryCharge,
  type LinkRecord,
  readManifest,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
  type ValidationDiagnosticSummary,
  validateBundle,
} from '@crowi/import-contract';
import { MAX_ACTIVE_ROLES } from 'src/models/role';
import { MAX_ROLES_PER_USER } from 'src/models/user-authorization-state';
import type { AncestorFact, ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import { pointsAtLeftOut } from './attachment-preparation';
import { secretSpellings } from './body-rewrite';
import type { AccessReport } from './plan-access-types';
import {
  allocateImportIdentifiers,
  applyImportRevisionSelection,
  assertAllocatedIdsAbsent,
  buildImportSteps,
  classifyImportBody,
  collectAllocatedIdentities,
  compareUtf8,
  createImportIdSource,
  groupBy,
  type ImportDatedPage,
  type ImportIdentifiers,
  type ImportIdSource,
  importIssue,
  importTextDigest,
  orderImportPages,
  personUserId,
  planRevisionDates,
  roleIdOf,
  sameStrings,
  sortById,
  sortByRef,
} from './plan-allocation';
import { validHistorySelections } from './plan-bundle-check';
import {
  authorRow,
  expandPlanDecisions,
  extractionRows,
  type Item,
  isZeroWork,
  itemRows,
  linkDiagnosticRevisions,
  linkRow,
  listItems,
  loadSourceBundle,
  planBytes,
  revisionRow,
  Selectors,
  type SourceBundle,
  samePlanValue,
  selectedRevisions,
} from './plan-decisions';
import {
  type AccessValues,
  assertCompletePlan,
  assertMappingSelectorsUsed,
  checkMappingRefs,
  deriveExcludedRevisionDecisions,
  digestImportPlan,
  ImportPlanError,
  planBundleMismatches,
  readImportPlan,
  readMappingFile,
  resolveAccessValues,
} from './plan-file';
import { calculatePlanCounts, collectPlanIssues, type PlanCountFacts, projectValidationReport } from './plan-report';
import {
  type AccessAfter,
  type AccessChange,
  type AccessContribution,
  type AccessValue,
  type AttachmentContribution,
  type AttachmentPreparation,
  type BodyContribution,
  type BundleInput,
  type Contribution,
  type DraftAttachment,
  type DraftPage,
  type DraftRevision,
  digestLinkDestination,
  IMPORT_PLAN_LIMITS,
  type ImportMappingFile,
  type ImportPlan,
  type ImportPlanInput,
  type ImportPlanProviders,
  type ImportPlanReport,
  type ImportTargetDraft,
  type IssueSubject,
  type LinkItem,
  type LinkPlan,
  LinkPlanSchema,
  type MembershipPlanEntry,
  type MembershipUseReport,
  type MissingAuthor,
  type NameReport,
  type PersonPlanEntry,
  type PlanCode,
  type PlanDecision,
  type PlanIssue,
  type PlanLoss,
  type PlanRef,
  type PlanResult,
  type PolicyAllocation,
  type RefusedAttachmentReport,
  type RolePlanEntry,
  type TargetFacts,
  type TargetId,
} from './plan-types';
import {
  MISSING_AUTHOR_HELPER_REF,
  planImportMemberships,
  planImportPeople,
  planImportRoles,
  resolveImportAuthor,
  toPlannedRoleIdentity,
} from './target-identities';
import { deriveImportPaths, IMPORT_ROOT_HELPER_BODY, type ImportPathResult, validateImportPrefix } from './target-paths';

export { expandPlanDecisions } from './plan-decisions';

export type ImportPlanOptions = Readonly<{ ids?: ImportIdSource; planWorkingBytes?: number }>;

const UNUSABLE_CODES: ReadonlySet<PlanCode> = new Set(['target-not-ready', 'prefix-occupied', 'preparation-rejected', 'import.bound.exceeded']);
const UNSETTLED_AUTHOR = '0'.repeat(24);

const hashOf = (value: unknown): string => sha256Hex(planBytes(value));
const unique = <T>(values: readonly T[]): boolean => new Set(values).size === values.length;

/** Appends without spreading, which overflows the call stack on the lists of a large bundle. */
function append<T>(target: T[], source: readonly T[]): void {
  for (const item of source) target.push(item);
}

// ---------------------------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------------------------

class BudgetExceeded extends Error {
  constructor(
    readonly limit: number,
    readonly observed: number,
  ) {
    super('plan working budget exceeded');
  }
}

function createCharge(limit: number): (bytes: number) => void {
  const budget = new IndexBudget(limit);
  let total = 0;
  return (bytes) => {
    try {
      budget.charge(bytes);
    } catch {
      throw new BudgetExceeded(limit, total + bytes);
    }
    total += bytes;
  };
}

/** The issue of a failure a planning step or a port met; an abort and a damaged file are thrown. */
function failureIssue(error: unknown, signal?: AbortSignal): PlanIssue {
  if (signal?.aborted) throw error;
  if (error instanceof BudgetExceeded) {
    return importIssue('import.bound.exceeded', { field: 'planWorkingBytes', limit: error.limit, observed: error.observed });
  }
  if (error instanceof ImportPlanError) {
    if (error.code === 'plan-io-invalid') throw error;
    const { field, limit, observed } = error.context;
    return importIssue(error.code, {
      reason: error.reason,
      ...(field !== undefined && { field }),
      ...(limit !== undefined && { limit }),
      ...(observed !== undefined && { observed }),
    });
  }
  if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') {
    return importIssue('import.bound.exceeded', {
      reason: 'limit',
      ...(error.context.field !== undefined && { field: error.context.field }),
      ...(error.context.limit !== undefined && { limit: error.context.limit }),
    });
  }
  return importIssue('target-not-ready', { reason: 'read-failure' });
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

const hasAt = (value: string): boolean => value.includes('@');

const personName = (entry: PersonPlanEntry): string => (entry.step.kind === 'person.create' ? entry.step.name : entry.step.expected.name);

/** The text a link shows when it is safe to repeat: never the address itself or part of it. */
export function linkItemText(record: LinkRecord): string | null {
  const length = record.expectedText.length;
  const sites = enumerateBodyRewriteSites(record.expectedText).sites.filter(
    ({ destination }) => destination.location.start === 0 && destination.location.end === length,
  );
  if (sites.length !== 1) return null;
  const { label } = sites[0];
  const raw = record.destination.raw;
  if (label === null || label === '' || label === raw || label.includes('://') || hasAt(label)) return null;
  if (label.includes('/') && raw.includes(label)) return null;
  return secretSpellings(record).some((spelling) => label.includes(spelling)) ? null : label;
}

/** The order of the report: kind, then what the row is about, so that the order of records and answers cannot show. */
const compareLosses = (a: PlanLoss, b: PlanLoss): number =>
  compareUtf8(a.kind, b.kind) ||
  compareUtf8(a.ref ?? '', b.ref ?? '') ||
  compareUtf8(a.diagnosticId ?? '', b.diagnosticId ?? '') ||
  compareUtf8(a.action, b.action);

type Facts = {
  -readonly [K in keyof PlanCountFacts]: PlanCountFacts[K];
};

/** Everything the report shows, filled in as the plan is built. */
class Progress {
  readonly issues: PlanIssue[] = [];
  complete = true;
  prefix: string | null = null;
  origins: readonly string[] = [];
  facts: Facts | null = null;
  existingRoleUses: readonly MembershipUseReport[] = [];
  accessChanges: readonly AccessChange[] = [];
  accessBefores: readonly AccessValue<ImportExpectedAccess>[] = [];
  accessAfters: readonly AccessValue<AccessAfter>[] = [];
  access: AccessReport | undefined;
  decisions: readonly PlanDecision[] = [];
  names: readonly NameReport[] = [];
  losses: readonly PlanLoss[] = [];
  emailMatches: ImportPlanReport['emailMatches'] = [];
  /** Set as soon as the attachment provider answered, whether or not the files are left out. */
  refusedAttachments: readonly RefusedAttachmentReport[] = [];
  linkItems: readonly LinkItem[] = [];
  bundle: SourceBundle | null = null;
  paths: ReadonlyMap<PlanRef, ImportPathResult> = new Map();
  people: ReadonlyMap<PlanRef, PersonPlanEntry> = new Map();
  private sourceNames: Readonly<{
    people: ReadonlyMap<PlanRef, string>;
    roles: ReadonlyMap<PlanRef, string>;
    memberships: ReadonlyMap<PlanRef, SourceBundle['memberships'][number]>;
  }> | null = null;

  /** The records named by ref, indexed once: a report names many of them. */
  private indexed(bundle: SourceBundle) {
    this.sourceNames ??= {
      people: new Map(bundle.persons.map((person) => [person.ref, person.displayName])),
      roles: new Map(bundle.roles.map((role) => [role.ref, role.name])),
      memberships: new Map(bundle.memberships.map((membership) => [membership.ref, membership])),
    };
    return this.sourceNames;
  }

  add(...issues: PlanIssue[]): void {
    this.addAll(issues);
  }

  /** As `add`, for a list too long to pass as arguments. */
  addAll(issues: readonly PlanIssue[]): void {
    append(this.issues, issues);
  }

  /** The value of a complete result; otherwise null, after recording its issues. */
  take<T>(contribution: Contribution<T>): T | null {
    if (contribution.kind === 'complete') return contribution.value;
    this.addAll(contribution.issues);
    this.complete &&= contribution.complete;
    return null;
  }

  pageSubject(ref: PlanRef, path?: string | null): IssueSubject {
    const title = this.bundle?.pages.get(ref as BundleRef<'page'>)?.title ?? null;
    return { kind: 'page', ref, path: path ?? this.paths.get(ref)?.path ?? null, title, name: null };
  }

  personSubject(ref: PlanRef, name?: string | null): IssueSubject {
    const entry = this.people.get(ref);
    const source = this.bundle ? this.indexed(this.bundle).people.get(ref) : undefined;
    const value = name ?? (entry ? personName(entry) : (source ?? null));
    return { kind: 'person', ref, path: null, title: null, name: value === null || hasAt(value) ? null : value };
  }

  roleSubject(ref: PlanRef, name?: string | null): IssueSubject {
    const value = name ?? (this.bundle ? this.indexed(this.bundle).roles.get(ref) : undefined) ?? null;
    return { kind: 'role', ref, path: null, title: null, name: value === null || hasAt(value) ? null : value };
  }

  /** The page a revision, attachment or link belongs to, and what a person or Role is called. */
  subjectsOfRef(ref: PlanRef): IssueSubject[] {
    const bundle = this.bundle;
    if (ref === 'helper/root' || ref === 'helper/revision/root') return [this.pageSubject('helper/root')];
    if (bundle) {
      const kind = bundle.refs.get(ref as BundleRef);
      if (kind === 'page') return [this.pageSubject(ref)];
      if (kind === 'revision') return [this.pageSubject((bundle.revisions.get(ref as BundleRef<'revision'>) as { page: PlanRef }).page)];
      if (kind === 'attachment') return [this.pageSubject((bundle.attachments.get(ref as BundleRef<'attachment'>) as { page: PlanRef }).page)];
      if (kind === 'link') {
        const revision = bundle.revisions.get((bundle.links.get(ref as BundleRef<'link'>) as LinkRecord).revision as BundleRef<'revision'>);
        return revision ? [this.pageSubject(revision.page)] : [];
      }
      if (kind === 'person') return [this.personSubject(ref)];
      if (kind === 'role') return [this.roleSubject(ref)];
      if (kind === 'roleMembership') {
        const membership = this.indexed(bundle).memberships.get(ref);
        return membership ? [this.personSubject(membership.person), this.roleSubject(membership.role)] : [];
      }
    }
    if (ref.startsWith('helper/person/')) return [this.personSubject(ref)];
    if (ref.startsWith('helper/role/')) return [this.roleSubject(ref)];
    return [{ kind: 'unresolved', ref, path: null, title: null, name: null }];
  }

  private subjectsOf = (issue: PlanIssue): IssueSubject[] => {
    if (issue.subjects.length > 0) {
      return issue.subjects.map((subject) => {
        if (subject.kind === 'page' && subject.ref !== null) return this.pageSubject(subject.ref, subject.path);
        if (subject.name !== null && hasAt(subject.name)) return { ...subject, name: null };
        return subject;
      });
    }
    const refs = issue.refs.length > 0 ? issue.refs : this.diagnosticRefs(issue.diagnosticId);
    return refs.flatMap((ref) => this.subjectsOfRef(ref));
  };

  private diagnosticRefs(id: DiagnosticId | undefined): PlanRef[] {
    const source = id === undefined ? undefined : this.bundle?.diagnostics.get(id)?.sourceRef;
    return source === undefined ? [] : [source as PlanRef];
  }

  collected(): PlanIssue[] {
    return collectPlanIssues(this.issues, this.subjectsOf);
  }

  report(state: ImportPlanReport['state'], planDigest: string | null): ImportPlanReport {
    const referenced = new Set<string>([...this.names.map((name) => name.ref as string), ...this.accessChanges.map((change) => change.page as string)]);
    const pages = [...referenced]
      .filter((ref) => ref.startsWith('page/') || ref === 'helper/root')
      .sort(compareUtf8)
      .map((ref) => this.pageSubject(ref as PlanRef));
    return {
      state,
      issues: this.collected(),
      complete: this.complete,
      counts: this.facts ? calculatePlanCounts(this.facts) : null,
      prefix: this.prefix,
      origins: this.origins,
      names: sortByRef(this.names),
      existingRoleUses: this.existingRoleUses,
      accessChanges: this.accessChanges,
      accessBefores: this.accessBefores,
      // A principal's name that looks like an address stays out, as any other name does. The digest keeps naming the value.
      accessAfters: this.accessAfters.map(({ digest, value }) => ({
        digest,
        value: { ...value, principals: value.principals.map((principal) => (hasAt(principal.name) ? { ...principal, name: '' } : principal)) },
      })),
      ...(this.access && { access: this.access }),
      decisions: this.decisions,
      losses: [...this.losses].sort(compareLosses),
      emailMatches: this.emailMatches,
      planDigest,
      linkItems: this.linkItems,
      pages,
      ...(this.refusedAttachments.length > 0 && { refusedAttachments: this.refusedAttachments }),
    };
  }

  /** The state of a plan that is not ready; `pending` names what the providers have not done. */
  state(pending: 'permissions-pending' | 'preparation-pending' | 'ready' = 'ready'): ImportPlanReport['state'] {
    if (this.issues.some((issue) => UNUSABLE_CODES.has(issue.code))) return 'target-unusable';
    return this.issues.length > 0 || pending === 'ready' ? 'decisions-missing' : pending;
  }

  blocked(): PlanResult {
    const state = this.state();
    return { kind: state === 'target-unusable' ? 'target-unusable' : 'decisions-missing', report: this.report(state, null) };
  }
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

type Run = {
  input: ImportPlanInput;
  providers: ImportPlanProviders;
  ids: ImportIdSource;
  charge: (bytes: number) => void;
  progress: Progress;
  mapping: ImportMappingFile;
  mappingDigest: string;
  manifest: BundleManifest;
  bundleDigest: string;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  executionAt: string;
  runId: TargetId;
};

/** What was settled before any provider is called. */
type Base = {
  bundle: SourceBundle;
  bundleInput: BundleInput;
  target: TargetFacts;
  items: readonly Item[];
  selectors: Selectors;
  decisions: PlanDecision[];
  sourceIdentityDigest: string;
  migrationIdentity: string;
  helper: boolean;
  people: PersonPlanEntry[];
  userIds: ReadonlyMap<PlanRef, TargetId>;
  roles: RolePlanEntry[];
  memberships: MembershipPlanEntry[];
  paths: readonly ImportPathResult[];
  dated: readonly ImportDatedPage[];
  identifiers: ImportIdentifiers;
  /** The decided author of each record that has none, when it is decided. */
  authors: ReadonlyMap<PlanRef, MissingAuthor>;
  helperAuthor: MissingAuthor | undefined;
};

export async function planImportTarget(input: ImportPlanInput, providers: ImportPlanProviders = {}, options: ImportPlanOptions = {}): Promise<PlanResult> {
  const { bundleDir, mappingFile, signal } = input;
  signal?.throwIfAborted();
  const ids = options.ids ?? createImportIdSource();
  const executionAt = ids.now();
  const runId = ids.objectId();
  const { mapping, mappingDigest } = await readMappingFile(mappingFile, signal);

  const validation = await validateBundle({ kind: 'sealed', dir: bundleDir, signal });
  if (validation.status !== 'valid' || validation.phase !== 'whole') return { kind: 'bundle-invalid', validation: projectValidationReport(validation) };
  const { manifest, bundleDigest } = await readManifest(bundleDir, signal);
  if (bundleDigest !== validation.bundleDigest) throw new ImportPlanError('plan-io-invalid', 'bundle');

  const run: Run = {
    input,
    providers,
    ids,
    charge: createCharge(options.planWorkingBytes ?? IMPORT_PLAN_LIMITS.planWorkingBytes),
    progress: new Progress(),
    mapping,
    mappingDigest,
    manifest,
    bundleDigest,
    requiredDecisions: validation.requiredDecisions,
    executionAt,
    runId,
  };
  try {
    return await plan(run);
  } catch (error) {
    const issue = failureIssue(error, signal);
    if (issue.code === 'import.bound.exceeded') {
      // Only the bound is reported, without what had been collected.
      const progress = new Progress();
      progress.complete = false;
      progress.add(issue);
      return { kind: 'target-unusable', report: progress.report('target-unusable', null) };
    }
    run.progress.complete = false;
    run.progress.add(issue);
    return run.progress.blocked();
  }
}

const sourceCounts = (manifest: BundleManifest): Record<StreamKind, number> =>
  Object.fromEntries(STREAM_KINDS.map((kind, i) => [kind, manifest.streams[i].count])) as Record<StreamKind, number>;

async function plan(run: Run): Promise<PlanResult> {
  const { progress, mapping, manifest, input } = run;
  const { signal } = input;
  progress.facts = { source: sourceCounts(manifest), uniqueBundleBlobBytes: manifest.blobs.reduce((total, blob) => total + blob.size, 0) };
  progress.prefix = mapping.prefix;
  if (mapping.bundleDigest !== run.bundleDigest) {
    progress.add(importIssue('mapping-bundle-mismatch', { field: 'bundleDigest' }));
    return progress.blocked();
  }

  const target = await readTarget(run);
  if (!target) return progress.blocked();
  signal?.throwIfAborted();

  const bundle = await loadSourceBundle(input.bundleDir, manifest, run.bundleDigest, run.charge, signal);
  progress.bundle = bundle;
  try {
    checkMappingRefs(mapping, bundle.refs);
  } catch (error) {
    progress.add(mappingRefIssue(error, mapping));
    return progress.blocked();
  }
  progress.facts.sourceBodyBytes = [...bundle.revisions.values()].reduce((total, revision) => total + revision.sourceBodyBytes, 0);
  if (bundle.attachments.size > 0 && target.storage === null) progress.add(importIssue('target-not-ready', { reason: 'storage' }));

  const base = await prepareBase(run, bundle, target);
  if (!base) return progress.blocked();
  signal?.throwIfAborted();

  const draft = buildDraft(run, base);
  if (!run.providers.access) {
    const state = progress.state('permissions-pending');
    if (state !== 'permissions-pending') return progress.blocked();
    return { kind: 'permissions-pending', targetPlan: draft, report: progress.report(state, null) };
  }
  return completeImportPlan(run, base, draft);
}

/** Step 4: the facts and the requested region. Null when no plan identity can be made. */
async function readTarget(run: Run): Promise<TargetFacts | null> {
  const { progress, mapping } = run;
  const { target, signal } = run.input;
  let facts: TargetFacts | null = null;
  try {
    facts = await target.readTargetFacts(mapping.targetOrigins);
    if (facts.origins.length === 0) progress.add(importIssue('target-origin-missing', { field: 'targetOrigins' }));
    progress.origins = facts.origins;
  } catch (error) {
    progress.add(failureIssue(error, signal));
  }
  let ancestors: AncestorFact[] = [];
  try {
    const prefix = validateImportPrefix(mapping.prefix, target);
    if (prefix.kind === 'issues') progress.addAll(prefix.issues);
    else {
      for await (const occupant of target.scanRegion(mapping.prefix)) {
        signal?.throwIfAborted();
        run.charge(indexEntryCharge(occupant.path));
        const subject: IssueSubject = { kind: 'page', ref: null, path: occupant.path, title: null, name: null };
        progress.add(importIssue('prefix-occupied', { field: 'prefix', targetIds: [occupant.id], subjects: [subject] }));
      }
      ancestors = sortAncestors(await target.readAncestors([mapping.prefix]));
    }
  } catch (error) {
    if (error instanceof BudgetExceeded) throw error;
    progress.add(failureIssue(error, signal));
  }
  return facts && { ...facts, ancestors };
}

const sortAncestors = (ancestors: readonly AncestorFact[]): AncestorFact[] =>
  [...ancestors].sort((a, b) => compareUtf8(a.path, b.path) || compareUtf8(a.id, b.id));

/** The issue of a mapping reference that is not in the bundle, naming the value written at that field. */
function mappingRefIssue(error: unknown, mapping: ImportMappingFile): PlanIssue {
  if (!(error instanceof ImportPlanError) || error.context.field === undefined) throw error;
  const { field } = error.context;
  const value = field.split('.').reduce<unknown>((current, key) => (current as Record<string, unknown> | undefined)?.[key], mapping);
  const subjects: IssueSubject[] = typeof value === 'string' ? [{ kind: 'unresolved', ref: value as PlanRef, path: null, title: null, name: null }] : [];
  return importIssue(error.code, { reason: error.reason, field, subjects });
}

/** The items of the addresses an exception keeps or stops for one revision. */
function addressItems(bundle: SourceBundle, mapping: ImportMappingFile): Item[] {
  const refs = new Set<BundleRef<'revision'>>();
  for (const exception of mapping.except ?? []) {
    if (exception.action !== 'keep' && exception.action !== 'stop') continue;
    const revision = bundle.revisions.get(exception.ref as BundleRef<'revision'>);
    if (revision && revision.bodyConversion === 'none') refs.add(revision.ref);
  }
  return [...refs].sort(compareUtf8).map((ref): Item => ({ kind: 'sourceAddresses', ref, diagnostics: [], revision: ref }));
}

/** Steps 6 to 8: the version-independent decisions, then people, Roles, paths, dates, memberships and identifiers. */
async function prepareBase(run: Run, bundle: SourceBundle, target: TargetFacts): Promise<Base | null> {
  const { progress, mapping, ids, runId, executionAt } = run;
  const { signal } = run.input;
  const { source } = run.manifest;
  const sourceIdentityDigest = hashOf([source.kind, source.instance, source.dataset]);
  const migrationIdentity = hashOf(['crowi.import.migration.v1', target.identity, sourceIdentityDigest, mapping.prefix]);
  const origin = { source, sourceIdentityDigest, migrationIdentity };

  const universe = listItems(bundle, target);
  const items = [...universe.items, ...addressItems(bundle, mapping)];
  const selectors = new Selectors(mapping);
  progress.addAll(selectors.check(items, bundle.diagnostics, importIssue));
  for (const diagnostic of universe.unclassified) {
    const refs = diagnostic.sourceRef === undefined ? [] : [diagnostic.sourceRef as PlanRef];
    progress.add(importIssue('decision-missing', { diagnosticId: diagnostic.id, refs, reason: 'unclassified' }));
  }

  const staticItems = items.filter((item) => item.revision === null);
  const expanded = expandPlanDecisions(bundle, selectors, staticItems, importIssue);
  progress.addAll(expanded.issues);
  const decisions = [...expanded.decisions, ...extractionRows(bundle)];
  const authorUnsettled = expanded.pending.some((item) => item.kind === 'missingAuthors');
  const parentsUnsettled = expanded.pending.some((item) => item.kind === 'missingParents');

  // Every record without an author, past revisions included, is needed to know whether the helper person is.
  const authors = new Map<PlanRef, MissingAuthor>();
  for (const item of items) {
    if (item.kind !== 'missingAuthors') continue;
    const resolution = selectors.resolve(item, false);
    if (resolution.state === 'approved') authors.set(item.ref, resolution.value as MissingAuthor);
  }
  const zeroWork = isZeroWork(run.manifest);
  const helper = mapping.rootPage === null && !zeroWork;
  const helperAuthor = helper ? (mapping.helperAuthor ?? mapping.accept?.missingAuthors) : undefined;
  if (helper) {
    if (helperAuthor === undefined) progress.add(importIssue('helper-author-missing', { refs: ['helper/root'], decisionKind: 'missingAuthors' }));
    else decisions.push(authorRow(bundle, 'helper-author', 'helper/root', helperAuthor));
  }
  const missingAuthorHelper = helperAuthor === 'missing-person' || [...authors.values()].includes('missing-person');

  const people = progress.take(
    await planImportPeople({ ...origin, people: bundle.persons, mappings: mapping.people ?? [], missingAuthorHelper }, run.input.target, ids),
  );
  if (people) {
    progress.people = new Map(people.map((entry) => [entry.ref, entry]));
    if (progress.facts) progress.facts.people = people;
    progress.emailMatches = people.flatMap((entry) =>
      entry.claimCollisionUserIds.length > 0 ? [{ person: entry.ref, userIds: entry.claimCollisionUserIds }] : [],
    );
  }
  signal?.throwIfAborted();
  const roles = progress.take(
    await planImportRoles({ ...origin, roles: bundle.roles, mappings: mapping.roles ?? [], rolePrefix: mapping.rolePrefix, runId }, run.input.target, ids),
  );
  if (roles && progress.facts) progress.facts.roles = roles;
  signal?.throwIfAborted();

  const prefixValid = validateImportPrefix(mapping.prefix, run.input.target).kind === 'complete';
  let paths: readonly ImportPathResult[] | null = null;
  if (!parentsUnsettled && prefixValid) {
    paths = progress.take(
      deriveImportPaths(
        {
          pages: [...bundle.pages.values()],
          source,
          sourceIdentityDigest,
          prefix: mapping.prefix,
          rootPage: mapping.rootPage,
          twins: mapping.twins ?? [],
          preservePath: mapping.accept?.missingParents === 'preserve-path',
          zeroWork,
        },
        run.input.target,
      ),
    );
  }
  if (paths) {
    progress.paths = new Map(paths.map((result) => [result.ref, result]));
    if (progress.facts) progress.facts.pages = paths;
  }

  const helperRevision = classifyImportBody(IMPORT_ROOT_HELPER_BODY);
  const dates = progress.take(
    planRevisionDates({
      pages: [
        ...[...bundle.pages.values()].map((page) => ({ ref: page.ref as PlanRef, createdAt: page.createdAt ?? null })),
        ...(helper ? [{ ref: 'helper/root' as PlanRef, createdAt: null }] : []),
      ],
      revisions: [
        ...[...bundle.revisions.values()].map((revision) => ({
          ref: revision.ref as PlanRef,
          page: revision.page as PlanRef,
          ordinal: revision.ordinal,
          date: revision.date,
          dateKnown: revision.dateKnown,
          current: revision.current,
          sourceBodyDigest: revision.sourceBodyDigest,
          sourceBodyBytes: revision.sourceBodyBytes,
          bodyConversion: revision.bodyConversion,
        })),
        ...(helper
          ? [
              {
                ref: 'helper/revision/root' as PlanRef,
                page: 'helper/root' as PlanRef,
                ordinal: 0,
                date: executionAt,
                dateKnown: true,
                current: true,
                ...helperRevision,
                bodyConversion: 'helper' as const,
              },
            ]
          : []),
      ],
      executionAt,
    }),
  );
  if (dates) {
    progress.losses = dates.losses.map((loss) => ({ ...loss, subjects: loss.ref === null ? [] : [progress.pageSubject(loss.ref)] }));
  }

  let memberships: MembershipPlanEntry[] | null = null;
  if (people && roles) {
    const planned = progress.take(
      await planImportMemberships(
        {
          memberships: bundle.memberships.map(({ ref, person, role }) => ({ ref, person, role })),
          people,
          roles,
          explicitPolicies: [],
          runId,
          executionAt,
        },
        run.input.target,
        ids,
      ),
    );
    if (planned) {
      memberships = [...planned.memberships];
      progress.existingRoleUses = planned.uses;
      if (progress.facts) progress.facts.memberships = memberships;
    }
  }
  progress.decisions = sortById(decisions);
  progress.names = nameReport(mapping.prefix, bundle, progress.paths, people ?? [], roles ?? []);
  progress.losses = [...progress.losses, ...pendingLosses(progress, expanded.pending)];
  progress.linkItems = linkItems(progress, [], expanded.pending, new Set());

  if (!people || !roles || !memberships || !paths || !dates || authorUnsettled || (helper && helperAuthor === undefined)) return null;
  const identifiers = allocateImportIdentifiers(
    {
      runId,
      source,
      pages: paths.map((result) => result.ref),
      revisions: dates.pages.flatMap((page) => page.revisions.map((revision) => revision.ref)),
      attachments: [...bundle.attachments.values()].map(({ ref, page, filename }) => ({ ref, pageRef: page, filename })),
    },
    ids,
  );
  progress.names = withPageIds(progress.names, identifiers);
  run.charge(indexEntryCharge() * (identifiers.pages.size + identifiers.revisions.size + identifiers.attachments.size));
  return {
    bundle,
    bundleInput: { dir: run.input.bundleDir, manifest: run.manifest, bundleDigest: run.bundleDigest, signal },
    target,
    items,
    selectors,
    decisions,
    sourceIdentityDigest,
    migrationIdentity,
    helper,
    people: [...people],
    userIds: new Map(people.map((entry) => [entry.ref, personUserId(entry)])),
    roles: [...roles],
    memberships,
    paths,
    dated: dates.pages,
    identifiers,
    authors,
    helperAuthor,
  };
}

/** The planned author of a record: the one it names, or the one decided for a missing one. */
function authorRefOf(base: Base, ref: PlanRef): PlanRef | null {
  if (ref === 'helper/root' || ref === 'helper/revision/root') return resolveImportAuthor(null, base.helperAuthor);
  const page = base.bundle.pages.get(ref as BundleRef<'page'>);
  const owner = base.bundle.revisions.get(ref as BundleRef<'revision'>) ?? base.bundle.attachments.get(ref as BundleRef<'attachment'>);
  const author = page ? page.creator : (owner?.author ?? null);
  return resolveImportAuthor(author, base.authors.get(ref));
}

function userIdOf(base: Base, ref: PlanRef): TargetId | null {
  const person = authorRefOf(base, ref);
  if (person === null) return null;
  return base.userIds.get(person) ?? null;
}

function revisionAuthors(base: Base): Map<PlanRef, TargetId> {
  const authors = new Map<PlanRef, TargetId>();
  for (const page of base.dated) for (const revision of page.revisions) authors.set(revision.ref, userIdOf(base, revision.ref) ?? UNSETTLED_AUTHOR);
  return authors;
}

/** Step 9: the draft the providers read, with every candidate revision and nothing selected yet. */
function buildDraft(run: Run, base: Base): ImportTargetDraft {
  const { bundle, identifiers, paths, dated } = base;
  const pages = paths.map((result): DraftPage => {
    const ids = identifiers.pages.get(result.ref) as NonNullable<ReturnType<ImportIdentifiers['pages']['get']>>;
    return {
      ...result,
      pageId: ids.pageId,
      creatorId: userIdOf(base, result.ref),
      createdAt: null,
      updatedAt: null,
      lastUpdateUserId: null,
      currentRevisionId: null,
      creationId: ids.creationId,
      creationKey: ids.creationKey,
      internalPath: ids.internalPath,
      policySlots: [ids.policy],
    };
  });
  const all = applyImportRevisionSelection({ pages: dated, choices: new Map(), identifiers: identifiers.revisions, authors: revisionAuthors(base) });
  const revisions = all.revisions.map((revision): DraftRevision => {
    if (!revision.selected) return revision;
    return { ...revision, selected: null, authorId: userIdOf(base, revision.ref) };
  });
  const attachments = sortByRef([...bundle.attachments.values()]).map((attachment): DraftAttachment => {
    const ids = identifiers.attachments.get(attachment.ref) as NonNullable<ReturnType<ImportIdentifiers['attachments']['get']>>;
    return {
      ref: attachment.ref,
      pageRef: attachment.page,
      pageId: (identifiers.pages.get(attachment.page) as { pageId: TargetId }).pageId,
      attachmentId: ids.attachmentId,
      authorId: userIdOf(base, attachment.ref) as TargetId,
      originalNameDigest: ids.originalNameDigest,
      fileName: null,
      blobKey: ids.blobKey,
      recordKey: ids.recordKey,
      size: null,
      sha256: null,
      createdAt: run.executionAt,
      derivativeKeys: ids.derivativeKeys,
      effectiveMime: null,
      originalName: null,
    };
  });
  return {
    version: '1.0',
    bundleDigest: run.bundleDigest,
    mappingDigest: run.mappingDigest,
    sourceIdentityDigest: base.sourceIdentityDigest,
    bundleVersion: '1.0',
    contractVersion: '1.0',
    adapter: { name: run.manifest.source.adapter.name, version: run.manifest.source.adapter.version },
    target: base.target,
    migrationIdentity: base.migrationIdentity,
    runId: run.runId,
    executionAt: run.executionAt,
    prefix: run.mapping.prefix,
    rolePrefix: run.mapping.rolePrefix,
    sourceAddressText: run.mapping.accept?.sourceAddresses ?? 'stop',
    people: base.people,
    roles: base.roles,
    memberships: base.memberships,
    pages: sortByRef(pages),
    revisions,
    attachments,
    decisions: sortById(base.decisions),
    links: [],
    permissions: { kind: 'pending' },
    preparation: { kind: 'pending' },
    counts: null,
  };
}

function nameReport(
  prefix: string,
  bundle: SourceBundle,
  paths: ReadonlyMap<PlanRef, ImportPathResult>,
  people: readonly PersonPlanEntry[],
  roles: readonly RolePlanEntry[],
  /** The Roles as the source and the access check name them. */
  namedRoles: readonly Readonly<{ ref: PlanRef; name: string }>[] = bundle.roles,
): NameReport[] {
  const clean = (value: string | undefined): string | null => (value === undefined || hasAt(value) ? null : value);
  const usernames = new Map<PlanRef, string | undefined>(bundle.persons.map((person) => [person.ref, person.username]));
  const roleNames = new Map(namedRoles.map((role) => [role.ref, role.name]));
  const names: NameReport[] = [];
  for (const result of paths.values()) {
    const changed = result.reason === 'collision' || result.reason === 'invalid' || result.reason === 'normalized' || result.parentProjectionChanged;
    const page = bundle.pages.get(result.ref as BundleRef<'page'>);
    if (!changed || !page) continue;
    // Where the page would have gone as the source names it.
    const from = `${prefix}/${page.pathCandidate.join('/')}${result.pageKind === 'portal' ? '/' : ''}`;
    if (from === result.path) continue;
    names.push({ ref: result.ref, from: clean(from), to: result.path, reason: result.reason, targetId: '' });
  }
  for (const entry of people) {
    if (entry.step.kind !== 'person.create' || entry.reason === 'retained' || entry.ref === MISSING_AUTHOR_HELPER_REF) continue;
    names.push({ ref: entry.ref, from: clean(usernames.get(entry.ref)), to: entry.step.username, reason: entry.reason, targetId: entry.step.userId });
  }
  for (const entry of roles) {
    if (entry.step.kind !== 'role.create' || entry.reason !== 'collision') continue;
    names.push({ ref: entry.ref, from: clean(roleNames.get(entry.ref)), to: entry.step.displayName, reason: entry.reason, targetId: entry.step.roleId });
  }
  return names;
}

/** The names of pages carry the planned page id, which is only known once identifiers are allocated. */
const withPageIds = (names: readonly NameReport[], identifiers: ImportIdentifiers): NameReport[] =>
  names.map((name) => (name.targetId === '' ? { ...name, targetId: identifiers.pages.get(name.ref)?.pageId ?? '' } : name));

function pendingLosses(progress: Progress, pending: readonly Item[]): PlanLoss[] {
  return pending.map((item) => ({
    kind: item.kind,
    ref: item.ref,
    diagnosticId: item.diagnostics[0]?.id ?? null,
    // A diagnostic of the whole selection belongs to no record.
    subjects: item.ref === item.diagnostics[0]?.id ? [] : progress.subjectsOfRef((item.diagnostics[0]?.sourceRef ?? item.ref) as PlanRef),
    action: 'pending',
    count: 1,
  }));
}

/** Every link whose decision is missing, or that was made inert or lost its fragment, in the order of the link stream. */
function linkItems(progress: Progress, links: readonly LinkPlan[], pending: readonly Item[], reported: ReadonlySet<string>): LinkItem[] {
  const bundle = progress.bundle as SourceBundle;
  const wanted = new Set<string>(reported);
  for (const item of pending) if (item.kind === 'unresolvedLinks' || item.kind === 'lostFragments') wanted.add(item.ref);
  for (const link of links) if (link.disposition === 'inert' || link.disposition === 'drop-fragment') wanted.add(link.ref);
  const out: LinkItem[] = [];
  for (const record of bundle.links.values()) {
    if (!wanted.has(record.ref)) continue;
    const revision = bundle.revisions.get(record.revision as BundleRef<'revision'>);
    if (!revision) continue;
    out.push({
      ref: record.ref,
      revision: record.revision as BundleRef<'revision'>,
      subject: progress.pageSubject(revision.page),
      location: record.location,
      text: linkItemText(record),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Providers: access
// ---------------------------------------------------------------------------------------------

/** One check of a provider's lists against what the plan already holds. */
type AccessCheck = Readonly<{ reason: 'contribution-incomplete' | null; missing: PlanIssue[] }>;

const incomplete: AccessCheck = { reason: 'contribution-incomplete', missing: [] };

function expectedBefore(base: Base, subject: AccessChange['subject']): unknown {
  const { bundle } = base;
  const revision = bundle.revisions.get(subject as BundleRef<'revision'>);
  if (!revision) return bundle.policies.get(subject) ?? null;
  if (revision.historicalAccess) return revision.historicalAccess.expectedAccess;
  // Without a record of its own, only a past revision that is read like its page takes the page's value.
  const asPage = !revision.current && bundle.pages.get(revision.page)?.historyAccess === 'same-as-page';
  return asPage ? (bundle.policies.get(revision.page) ?? null) : null;
}

function checkAccessChanges(base: Base, draft: ImportTargetDraft, contribution: AccessContribution): boolean {
  const { bundle } = base;
  const { accessChanges, historySelections, explicitPolicies } = contribution;
  let values: AccessValues;
  try {
    values = resolveAccessValues(contribution);
  } catch {
    return false;
  }
  if (!unique(accessChanges.map((change) => `${change.subject}\0${change.action}`))) return false;
  const rows = new Set(accessChanges.map((change) => `${change.page}\0${change.action}`));
  for (const { page, approval } of historySelections) {
    if (approval === 'narrow-page' && !rows.has(`${page}\0narrow-page-access`)) return false;
    if (approval === 'expose-history' && !rows.has(`${page}\0expose-history`)) return false;
  }
  const policies = new Set<string>([
    draft.target.root.policyId,
    ...explicitPolicies.map((policy) => policy.policyId),
    ...draft.target.ancestors.flatMap((ancestor) => [ancestor.effectiveAccessPolicyId, ancestor.ownedPolicy?.policyId].flatMap((id) => id ?? [])),
  ]);
  const principals = new Map<string, Set<PlanRef>>();
  const know = (kind: 'person' | 'role', id: TargetId, ref: PlanRef) => {
    const key = `${kind}\0${id}`;
    principals.set(key, (principals.get(key) ?? new Set()).add(ref));
  };
  for (const entry of draft.people) know('person', personUserId(entry), entry.ref);
  for (const entry of draft.roles) know('role', roleIdOf(entry), entry.ref);

  // Each distinct value is checked once.
  const listed = new Map<string, boolean>();
  const principalsKnown = (digest: string): boolean => {
    let known = listed.get(digest);
    if (known === undefined) {
      const after = values.afters.get(digest) as AccessAfter;
      known =
        unique(after.principals.map((principal) => `${principal.principal}\0${principal.targetId}`)) &&
        after.principals.every((principal) => {
          const planned = principals.get(`${principal.principal}\0${principal.targetId}`);
          return principal.ref === null ? !planned : !!planned?.has(principal.ref);
        });
      listed.set(digest, known);
    }
    return known;
  };

  return accessChanges.every((change) => {
    const { subject, page, targetPolicyId, diagnosticIds, before, after } = change;
    if (!bundle.pages.has(page) || !policies.has(targetPolicyId)) return false;
    const owner =
      subject === page
        ? page
        : (bundle.revisions.get(subject as BundleRef<'revision'>)?.page ?? bundle.attachments.get(subject as BundleRef<'attachment'>)?.page);
    if (owner !== page) return false;
    const knownDiagnostic = (id: DiagnosticId) => {
      const diagnostic = bundle.diagnostics.get(id);
      return !!diagnostic && (diagnostic.sourceRef === undefined || diagnostic.sourceRef === subject || diagnostic.sourceRef === page);
    };
    if (!unique(diagnosticIds) || !diagnosticIds.every(knownDiagnostic)) return false;
    if (!samePlanValue(before === null ? null : (values.befores.get(before) ?? null), expectedBefore(base, subject))) return false;
    return principalsKnown(after);
  });
}

/** Step 9: the C8 table for the access lists. */
function checkAccess(run: Run, base: Base, draft: ImportTargetDraft, contribution: AccessContribution): AccessCheck {
  const { syntheticRoles, syntheticMemberships, resolvedDecisionIds, explicitPolicies, selectedRevisionRefs } = contribution;
  if (!validHistorySelections(base.bundle, run.requiredDecisions, contribution.historySelections)) return incomplete;
  if (!unique(selectedRevisionRefs) || !sameStrings(selectedRevisionRefs, selectedRevisions(base.bundle, contribution.historySelections, base.helper)))
    return incomplete;

  const roleRefs = syntheticRoles.map((role) => role.ref);
  if (!unique(roleRefs) || !roleRefs.every((ref) => ref.startsWith('helper/role/'))) return incomplete;
  const memberships = syntheticMemberships.map(({ person, role }) => `${person}\0${role}`);
  const synthetic = new Set<PlanRef>(roleRefs);
  const people = new Set(draft.people.map((entry) => entry.ref));
  if (!unique(memberships) || !syntheticMemberships.every(({ person, role }) => synthetic.has(role) && people.has(person))) return incomplete;

  const decidable = run.requiredDecisions.filter((diagnostic) => diagnostic.subject === 'permission' || diagnostic.subject === 'history-access');
  const ids = new Set(decidable.map((diagnostic) => diagnostic.id));
  if (!unique(resolvedDecisionIds) || !resolvedDecisionIds.every((id) => ids.has(id))) return incomplete;

  if (!checkAccessChanges(base, draft, contribution)) return incomplete;

  if (!unique(explicitPolicies.map((policy) => policy.pageRef))) return incomplete;
  const slots = new Map<PlanRef, PolicyAllocation>(draft.pages.map((page) => [page.ref, page.policySlots[0]]));
  for (const { bindingCount: _bindingCount, ...policy } of explicitPolicies) {
    const slot = slots.get(policy.pageRef);
    if (!slot || !samePlanValue(policy, slot)) return incomplete;
  }

  const resolved = new Set(resolvedDecisionIds);
  const missing = decidable
    .filter((diagnostic) => !resolved.has(diagnostic.id))
    .map((diagnostic) => importIssue('decision-missing', { diagnosticId: diagnostic.id, refs: diagnostic.sourceRef ? [diagnostic.sourceRef as PlanRef] : [] }));
  return { reason: null, missing };
}

/** An inherited policy must belong to the same page or one created earlier. */
function anchorsOutOfOrder(draft: ImportTargetDraft, contribution: AccessContribution): boolean {
  const order = new Map(orderImportPages(draft.pages).map((page, i) => [page.ref, i]));
  const owners = new Map(contribution.explicitPolicies.map((policy) => [policy.policyId, policy.pageRef]));
  return contribution.accessChanges.some((change) => {
    const owner = owners.get(change.targetPolicyId);
    return owner !== undefined && (order.get(owner) as number) > (order.get(change.page) as number);
  });
}

const rejected = (reason: string, extra: Partial<Omit<PlanIssue, 'code' | 'reason'>> = {}): PlanIssue =>
  importIssue('preparation-rejected', { reason, ...extra });

/** A provider result, or the report to return when it has issues or an unreadable value. */
async function askProvider<T>(progress: Progress, call: () => Promise<Contribution<T>>): Promise<{ value: T } | null> {
  const result = await call();
  if (result.kind === 'complete') return { value: result.value };
  progress.take(result);
  return null;
}

function parsed<T>(progress: Progress, read: () => T): { value: T } | null {
  try {
    return { value: read() };
  } catch {
    progress.add(rejected('contribution-invalid'));
    return null;
  }
}

type Access = { contribution: AccessContribution; draft: ImportTargetDraft; missing: PlanIssue[] };

/** Calls access, adds the synthetic Roles it asks for, and calls it once more. */
async function settleAccess(run: Run, base: Base, first: ImportTargetDraft): Promise<Access | null> {
  const { progress, providers, ids, runId, executionAt } = run;
  const access = providers.access as NonNullable<ImportPlanProviders['access']>;
  const call = async (draft: ImportTargetDraft): Promise<{ value: AccessContribution; missing: PlanIssue[] } | null> => {
    const answered = await askProvider(progress, async () => {
      const result = await access.plan({
        mode: 'plan',
        draft,
        bundle: base.bundleInput,
        mappingAccess: run.mapping.access ?? null,
        requiredDecisions: run.requiredDecisions,
        target: run.input.target,
      });
      if (result.report) progress.access = result.report;
      return result;
    });
    if (!answered || !parsed(progress, () => access.parse(answered.value))) return null;
    const check = checkAccess(run, base, draft, answered.value);
    if (check.reason !== null) {
      progress.add(rejected(check.reason));
      return null;
    }
    return { value: answered.value, missing: check.missing };
  };

  let draft = first;
  let answered = await call(draft);
  if (!answered) return null;
  const known = new Set(draft.roles.map((role) => role.ref));
  if (answered.value.syntheticRoles.some((role) => !known.has(role.ref))) {
    const before = answered.value;
    const replanned = await replanSynthetic(run, base, before);
    if (!replanned) return null;
    base.roles = replanned.roles;
    base.memberships = replanned.memberships;
    draft = { ...draft, roles: replanned.roles, memberships: replanned.memberships };
    answered = await call(draft);
    if (!answered) return null;
    const sorted = (items: readonly unknown[]) => items.map((item) => planBytes(item).toString()).sort(compareUtf8);
    if (
      !samePlanValue(sorted(before.syntheticRoles), sorted(answered.value.syntheticRoles)) ||
      !samePlanValue(sorted(before.syntheticMemberships), sorted(answered.value.syntheticMemberships))
    ) {
      progress.add(rejected('synthetic-changed'));
      return null;
    }
  }
  const contribution = answered.value;

  const bound = await planImportMemberships(
    {
      memberships: membershipInputs(base, contribution),
      people: base.people,
      roles: base.roles,
      explicitPolicies: contribution.explicitPolicies.map(({ policyId, bindingCount }) => ({ policyId, bindingCount })),
      runId,
      executionAt,
    },
    run.input.target,
    ids,
  );
  const planned = progress.take(bound);
  if (!planned) return null;
  base.memberships = restoreOperations(planned.memberships, base.memberships);
  progress.existingRoleUses = planned.uses;
  draft = { ...draft, memberships: base.memberships };
  if (anchorsOutOfOrder(draft, contribution)) {
    progress.add(rejected('anchor-order'));
    return null;
  }
  return { contribution, draft, missing: answered.missing };
}

const membershipInputs = (base: Base, contribution: Pick<AccessContribution, 'syntheticMemberships'>) => [
  ...base.bundle.memberships.map(({ ref, person, role }) => ({
    ref: ref as BundleRef<'roleMembership'> | null,
    person: person as PlanRef,
    role: role as PlanRef,
  })),
  ...contribution.syntheticMemberships.map(({ person, role }) => ({ ref: null, person, role })),
];

/** A replanned membership of the same user and Role keeps its first operation id. */
function restoreOperations(next: readonly MembershipPlanEntry[], previous: readonly MembershipPlanEntry[]): MembershipPlanEntry[] {
  const operations = new Map(previous.map(({ step }) => [`${step.userId}\0${step.roleId}`, step.operationId]));
  return next.map((entry) => {
    const operationId = operations.get(`${entry.step.userId}\0${entry.step.roleId}`);
    return operationId === undefined ? entry : { ...entry, step: { ...entry.step, operationId } };
  });
}

async function replanSynthetic(
  run: Run,
  base: Base,
  contribution: AccessContribution,
): Promise<{ roles: RolePlanEntry[]; memberships: MembershipPlanEntry[] } | null> {
  const { progress, ids, runId, executionAt, mapping } = run;
  const origin = { source: run.manifest.source, sourceIdentityDigest: base.sourceIdentityDigest, migrationIdentity: base.migrationIdentity };
  const roles = progress.take(
    await planImportRoles(
      { ...origin, roles: [...base.bundle.roles, ...contribution.syntheticRoles], mappings: mapping.roles ?? [], rolePrefix: mapping.rolePrefix, runId },
      run.input.target,
      ids,
    ),
  );
  if (!roles) return null;
  const previous = new Map(base.roles.map((entry) => [entry.ref, entry.step]));
  const restored = roles.map((entry): RolePlanEntry => {
    const step = previous.get(entry.ref);
    if (entry.step.kind !== 'role.create' || step?.kind !== 'role.create') return entry;
    const { roleId, stateRevision, operationId, idempotencyKey } = step;
    return { ...entry, step: { ...entry.step, roleId, stateRevision, operationId, idempotencyKey } };
  });
  const memberships = progress.take(
    await planImportMemberships(
      { memberships: membershipInputs(base, contribution), people: base.people, roles: restored, explicitPolicies: [], runId, executionAt },
      run.input.target,
      ids,
    ),
  );
  if (!memberships) return null;
  const entries = restoreOperations(memberships.memberships, base.memberships);
  progress.existingRoleUses = memberships.uses;
  // A synthetic Role can rename a source Role or itself.
  progress.names = withPageIds(
    nameReport(mapping.prefix, base.bundle, progress.paths, base.people, restored, [...base.bundle.roles, ...contribution.syntheticRoles]),
    base.identifiers,
  );
  if (progress.facts) {
    progress.facts.roles = restored;
    progress.facts.memberships = entries;
  }
  return { roles: restored, memberships: entries };
}

// ---------------------------------------------------------------------------------------------
// Providers: selection, links and preparation
// ---------------------------------------------------------------------------------------------

/** The revisions whose original text is kept, and the exceptions naming them or their links that cannot stand. */
function originalRevisions(run: Run, base: Base, selected: ReadonlySet<PlanRef>): Set<BundleRef<'revision'>> {
  const { progress, mapping } = run;
  const { bundle, selectors } = base;
  const originals = new Set<BundleRef<'revision'>>();
  (mapping.except ?? []).forEach((exception, position) => {
    if (exception.action !== 'original') return;
    const revision = bundle.revisions.get(exception.ref as BundleRef<'revision'>);
    if (!revision || !selected.has(revision.ref) || revision.bodyConversion !== 'none') {
      progress.add(importIssue('decision-invalid', { field: `except.${position}`, reason: 'original' }));
      return;
    }
    originals.add(revision.ref);
    selectors.used.add(exception);
  });
  (mapping.except ?? []).forEach((exception, position) => {
    const named = exception.ref;
    if (named === undefined) return;
    const addresses = (exception.action === 'keep' || exception.action === 'stop') && originals.has(named as BundleRef<'revision'>);
    const link = bundle.links.get(named as BundleRef<'link'>);
    const converted = (exception.action === 'text' || exception.action === 'drop') && !!link && originals.has(link.revision as BundleRef<'revision'>);
    if (addresses || converted) progress.add(importIssue('decision-invalid', { field: `except.${position}`, reason: 'original' }));
  });
  return originals;
}

/** The link plan of every link record, in stream order, as the decisions so far make it. */
function draftLinks(base: Base, selected: ReadonlySet<PlanRef>, decisions: readonly PlanDecision[]): LinkPlan[] {
  const inert = new Set(decisions.filter((decision) => decision.action === 'inert-link').map((decision) => decision.ref));
  const dropped = new Set(decisions.filter((decision) => decision.action === 'drop-fragment').map((decision) => decision.ref));
  const unresolvedItems = new Set<PlanRef>(base.items.flatMap((item) => (item.kind === 'unresolvedLinks' ? [item.ref] : [])));
  return [...base.bundle.links.values()].map((record): LinkPlan => {
    const { classification } = record;
    const revision = record.revision as BundleRef<'revision'>;
    let disposition: LinkPlan['disposition'];
    if (!selected.has(revision)) disposition = 'excluded-revision';
    else if (inert.has(record.ref)) disposition = 'inert';
    else if (dropped.has(record.ref)) disposition = 'drop-fragment';
    else if (classification.type === 'unresolved' || unresolvedItems.has(record.ref)) disposition = 'inert';
    else disposition = classification.type === 'external' ? 'retain-external' : 'rewrite';
    return {
      ref: record.ref,
      revision,
      location: record.location,
      classification: classification.type,
      targetRef: classification.type === 'source' ? classification.ref : null,
      disposition,
      diagnosticId: classification.type === 'unresolved' ? classification.diagnostic : null,
      destinationDigest: digestLinkDestination(record),
    };
  });
}

/** Whether a link a provider returned agrees with what the plan decided about it. */
function agreesWithDecisions(planned: LinkPlan, returned: LinkPlan, decided: ReadonlySet<string>): boolean {
  const { disposition: _planned, ...expected } = planned;
  const { disposition, ...actual } = returned;
  if (!samePlanValue(expected, actual)) return false;
  if (disposition === planned.disposition) return true;
  if (disposition === 'inert') return decided.has(`inert-link\0${planned.ref}`);
  return disposition === 'drop-fragment' && decided.has(`drop-fragment\0${planned.ref}`);
}

type Bodies = { revisions: readonly BodyContribution[]; links: readonly LinkPlan[] };

/** Turns what the body provider could not decide into the decisions the mapping file approves. */
function discover(
  base: Base,
  issues: readonly PlanIssue[],
  decisions: PlanDecision[],
): Readonly<{ added: number; contradiction: boolean; pending: Item[]; rest: PlanIssue[] }> {
  let added = 0;
  let contradiction = false;
  const pending: Item[] = [];
  const rest: PlanIssue[] = [];
  const made = new Set(decisions.map((decision) => decision.id));
  for (const issue of issues) {
    const kind = issue.decisionKind;
    const ref = issue.refs[0];
    const link = kind === 'unresolvedLinks' || kind === 'lostFragments' ? base.bundle.links.get(ref as BundleRef<'link'>) : undefined;
    const revision = kind === 'sourceAddresses' ? base.bundle.revisions.get(ref as BundleRef<'revision'>) : undefined;
    if (!link && !revision) {
      rest.push(issue);
      continue;
    }
    const diagnostic = link?.classification.type === 'unresolved' ? base.bundle.diagnostics.get(link.classification.diagnostic) : undefined;
    const item: Item = {
      kind: kind as Item['kind'],
      ref: ref as PlanRef,
      diagnostics: diagnostic ? [diagnostic] : [],
      revision: (link?.revision ?? revision?.ref) as BundleRef<'revision'>,
    };
    const resolution = base.selectors.resolve(item);
    const stopped = resolution.state === 'stopped' || (resolution.state === 'approved' && resolution.value === 'stop');
    if (resolution.state !== 'approved' || stopped) {
      rest.push(stopped ? { ...issue, reason: 'stopped' } : issue);
      pending.push(item);
      continue;
    }
    const rows = itemRows(base.bundle, item, resolution.value);
    if (rows.every((row) => made.has(row.id))) {
      contradiction = true;
      rest.push(issue);
      continue;
    }
    for (const row of rows) {
      made.add(row.id);
      decisions.push(row);
    }
    added++;
  }
  return { added, contradiction, pending, rest };
}

/** Step 11: the body provider, repeated while it finds more to decide, three discovery passes and a final one. */
async function askBodies(
  run: Run,
  base: Base,
  draft: ImportTargetDraft,
  access: AccessContribution,
  decisions: PlanDecision[],
  selected: ReadonlySet<PlanRef>,
): Promise<{ value: Bodies; draft: ImportTargetDraft } | { value: null; pending: Item[]; reported: Set<string> }> {
  const { progress, providers } = run;
  const bodies = providers.bodies as NonNullable<ImportPlanProviders['bodies']>;
  for (let pass = 1; ; pass++) {
    run.input.signal?.throwIfAborted();
    const current: ImportTargetDraft = {
      ...draft,
      decisions: sortById(decisions),
      links: draftLinks(base, selected, decisions),
    };
    const result = await bodies.plan({
      mode: 'plan',
      draft: current,
      bundle: base.bundleInput,
      access: { kind: 'complete', value: access },
      decisions: current.decisions,
      target: run.input.target,
    });
    if (result.kind === 'complete') return { value: result.value, draft: current };
    const found = discover(base, result.issues, decisions);
    if (!found.contradiction && found.added > 0 && pass <= 3) continue;
    progress.addAll(found.rest);
    if (found.contradiction || found.added > 0) progress.add(rejected('provider-failure'));
    progress.complete &&= result.complete;
    const reported = new Set<string>(found.rest.flatMap((issue) => issue.refs.filter((ref) => ref.startsWith('link/'))));
    return { value: null, pending: found.pending, reported };
  }
}

/** Steps 9 to 12: access, the revision selection and its decisions, attachments and bodies, and completion. */
async function completeImportPlan(run: Run, base: Base, first: ImportTargetDraft): Promise<PlanResult> {
  const { progress, providers } = run;
  const { signal, target: reader } = run.input;
  const access = await settleAccess(run, base, first);
  if (!access) return progress.blocked();
  const { contribution } = access;
  signal?.throwIfAborted();
  progress.accessChanges = contribution.accessChanges;
  progress.accessBefores = contribution.accessBefores;
  progress.accessAfters = contribution.accessAfters;
  progress.addAll(access.missing);

  // Step 10: the selection settles which revision-closed items exist.
  const selected = selectedRevisions(base.bundle, contribution.historySelections, base.helper);
  const choices = new Map<PlanRef, 'all' | 'current-only'>(contribution.historySelections.map((selection) => [selection.page, selection.choice]));
  const applied = applyImportRevisionSelection({ pages: base.dated, choices, identifiers: base.identifiers.revisions, authors: revisionAuthors(base) });
  const settled = new Map(applied.pages.map((page) => [page.ref, page]));
  const pages = access.draft.pages.map((page): DraftPage => ({ ...page, ...settled.get(page.ref) }));
  const revisions = applied.revisions.map((revision): DraftRevision => {
    if (!revision.selected || userIdOf(base, revision.ref) !== null) return revision;
    return { ...revision, selected: null, authorId: null };
  });

  const decisions = base.decisions;
  append(
    decisions,
    deriveExcludedRevisionDecisions({
      bundleDigest: run.bundleDigest,
      requiredDecisions: run.requiredDecisions,
      historySelections: contribution.historySelections,
      pages: [...base.bundle.pages.values()],
      revisions: [...base.bundle.revisions.values()],
      linkDiagnostics: linkDiagnosticRevisions(base.bundle),
    }),
  );

  // Attachments are asked before the version-closed decisions are expanded, since a file left out changes them.
  let attachments: readonly AttachmentContribution[] | null = null;
  let leftOut: ReadonlySet<BundleRef> = new Set();
  if (providers.attachments) {
    const provider = providers.attachments;
    const asked: ImportTargetDraft = {
      ...access.draft,
      people: base.people,
      pages,
      revisions,
      decisions: sortById(decisions),
      links: draftLinks(base, selected, decisions),
      permissions: { kind: 'complete', value: contribution },
    };
    const answered = await askProvider<AttachmentPreparation>(progress, () =>
      provider.plan({
        mode: 'plan',
        draft: asked,
        bundle: base.bundleInput,
        access: { kind: 'complete', value: contribution },
        decisions: asked.decisions,
        target: reader,
      }),
    );
    const settled = answered && checkAttachments(run, base, answered.value);
    if (settled) {
      attachments = settled.attachments;
      leftOut = settled.leftOut;
      append(decisions, settled.decisions);
    }
  }
  signal?.throwIfAborted();

  const originals = originalRevisions(run, base, selected);
  const linkRevision = (ref: PlanRef) => base.bundle.links.get(ref as BundleRef<'link'>)?.revision as BundleRef<'revision'> | undefined;
  const versionItems = base.items.filter((item) => {
    if (item.revision === null || !selected.has(item.revision)) return false;
    // An original revision keeps its text: its links are all inert and its addresses stay.
    if (originals.has(item.revision) && (item.kind === 'sourceAddresses' || linkRevision(item.ref) !== undefined)) return false;
    // The whole link to a file left out becomes text, so its heading needs no decision.
    if (item.kind === 'lostFragments' && pointsAtLeftOut(base.bundle.links.get(item.ref as BundleRef<'link'>), leftOut)) return false;
    return true;
  });
  const expanded = expandPlanDecisions(base.bundle, base.selectors, versionItems, importIssue);
  progress.addAll(expanded.issues);
  append(decisions, expanded.decisions);
  for (const ref of originals) decisions.push(revisionRow(base.bundle, 'original-body', ref, 'keep-original'));
  for (const link of base.bundle.links.values()) {
    const revision = link.revision as BundleRef<'revision'>;
    if (originals.has(revision) || (selected.has(revision) && pointsAtLeftOut(link, leftOut))) {
      decisions.push(linkRow(base.bundle, link.ref, 'inert-link'));
    }
  }

  // The helper person is planned only while something imported is written by it.
  const needsHelper = [...selected, ...base.bundle.pages.keys(), ...base.bundle.attachments.keys()].some(
    (ref) => authorRefOf(base, ref as PlanRef) === MISSING_AUTHOR_HELPER_REF,
  );
  if (!needsHelper) {
    base.people = base.people.filter((entry) => entry.ref !== MISSING_AUTHOR_HELPER_REF);
    if (progress.facts) progress.facts.people = base.people;
  }

  const unauthored = revisions.filter((revision) => revision.selected === null);
  const bodiesBlocked =
    unauthored.length > 0 || expanded.pending.some((item) => item.kind === 'emptyBodies' || item.kind === 'unresolvedLinks' || item.kind === 'lostFragments');
  const excludedCount = revisions.filter((revision) => revision.selected === false).length;
  const helperBodyBytes = base.helper ? Buffer.byteLength(IMPORT_ROOT_HELPER_BODY, 'utf8') : 0;
  if (progress.facts) {
    progress.facts.revisionsSelected = revisions.length - excludedCount;
    progress.facts.revisionsExcluded = excludedCount;
    progress.facts.attachments = base.bundle.attachments.size;
    progress.facts.explicitPolicies = contribution.explicitPolicies.length;
    progress.facts.selectedSourceBodyBytes = [...base.bundle.revisions.values()]
      .filter((revision) => selected.has(revision.ref))
      .reduce((total, revision) => total + revision.sourceBodyBytes, helperBodyBytes);
    progress.facts.sourceBodyBytes = (progress.facts.sourceBodyBytes as number) + helperBodyBytes;
  }

  let draft: ImportTargetDraft = {
    ...access.draft,
    people: base.people,
    pages,
    revisions,
    decisions: sortById(decisions),
    links: draftLinks(base, selected, decisions),
    permissions: { kind: 'complete', value: contribution },
  };
  const pending = [...expanded.pending];
  const reported = new Set<string>();

  // Step 11: the values of the files that are imported, then bodies.
  if (attachments) {
    const byRef = new Map(attachments.map((item) => [item.ref, item]));
    draft = {
      ...draft,
      attachments: draft.attachments.flatMap((attachment): DraftAttachment[] => {
        if (leftOut.has(attachment.ref)) return [];
        const value = byRef.get(attachment.ref);
        return value
          ? [
              {
                ...attachment,
                effectiveMime: value.effectiveMime,
                size: value.size,
                sha256: value.sha256,
                fileName: value.fileName,
                originalName: value.originalName,
              },
            ]
          : [attachment];
      }),
    };
    if (progress.facts) {
      progress.facts.attachments = attachments.length;
      progress.facts.targetOriginalBlobBytes = attachments.reduce((total, item) => total + item.size, 0);
    }
  }

  let bodies: Bodies | null = null;
  if (providers.bodies && !bodiesBlocked) {
    const answered = await askBodies(run, base, draft, contribution, decisions, selected);
    if (answered.value === null) {
      append(pending, answered.pending);
      for (const ref of answered.reported) reported.add(ref);
    } else {
      bodies = checkBodies(run, base, answered.draft, decisions, answered.value);
      if (bodies) draft = { ...draft, links: orderLinks(answered.draft.links, bodies.links) };
    }
  }

  const complete = attachments !== null && bodies !== null;
  draft = { ...draft, decisions: sortById(decisions) };
  if (bodies) {
    draft = { ...draft, preparation: { kind: 'complete', attachments: sortByRef(attachments ?? []), revisions: sortByRef(bodies.revisions) } };
    if (progress.facts) progress.facts.preparedBodyBytes = bodies.revisions.reduce((total, item) => total + item.bodyBytes, 0);
  }
  if (!complete) draft = { ...draft, preparation: { kind: 'pending' } };
  run.charge(indexEntryCharge() * (draft.links.length + draft.revisions.length + draft.decisions.length + draft.pages.length));

  progress.decisions = draft.decisions;
  progress.losses = [...progress.losses, ...decisionLosses(progress, base, draft, bodies), ...pendingLosses(progress, pending)];
  progress.linkItems = linkItems(progress, draft.links, pending, reported);

  if (progress.issues.length === 0) {
    const stateRevisions = draft.roles.flatMap(({ step }) => (step.kind === 'role.create' ? [step.stateRevision] : []));
    const taken = await assertAllocatedIdsAbsent(
      collectAllocatedIdentities({
        runId: run.runId,
        people: draft.people,
        roles: draft.roles,
        memberships: draft.memberships,
        pages: draft.pages,
        revisions: draft.revisions.filter((revision): revision is ImportPlan['revisions'][number] => revision.selected !== null),
        policySlots: contribution.explicitPolicies,
        attachments: draft.attachments,
      }),
      reader,
      stateRevisions,
    );
    if (taken) progress.add(taken);
  }
  if (progress.issues.length > 0) return progress.blocked();
  if (!complete) {
    const state = progress.state('preparation-pending');
    return { kind: 'preparation-pending', targetPlan: draft, report: progress.report(state, null) };
  }

  try {
    assertMappingSelectorsUsed(run.mapping, { exceptions: base.selectors.used, helperCreated: base.helper });
  } catch (error) {
    progress.add(failureIssue(error, signal));
    return progress.blocked();
  }
  return finish(run, draft);
}

/** Orders the returned links like the link stream, taking the disposition of the provider's row. */
function orderLinks(planned: readonly LinkPlan[], returned: readonly LinkPlan[]): LinkPlan[] {
  const byRef = new Map(returned.map((link) => [link.ref, link]));
  return planned.map((link) => ({ ...link, disposition: byRef.get(link.ref)?.disposition ?? link.disposition }));
}

type Attachments = { attachments: readonly AttachmentContribution[]; leftOut: ReadonlySet<BundleRef>; decisions: PlanDecision[] };

/** The provider's answer, with every refused file either left out as the mapping file says or waiting for that. */
function checkAttachments(run: Run, base: Base, value: AttachmentPreparation): Attachments | null {
  const { progress, mapping } = run;
  const provider = run.providers.attachments as NonNullable<ImportPlanProviders['attachments']>;
  if (!parsed(progress, () => provider.parse(value.attachments))) return null;
  const refs = [...value.attachments.map((item) => item.ref), ...value.refused.map((item) => item.ref)];
  if (!unique(refs) || !sameStrings(refs, base.bundle.attachments.keys())) {
    progress.add(rejected('contribution-incomplete'));
    return null;
  }
  const accepted = mapping.accept?.refusedFiles === 'leave-out';
  progress.refusedAttachments = sortByRef(value.refused).map(({ scopeDigest: _scopeDigest, ...refused }) => ({
    ...refused,
    page: progress.pageSubject(refused.pageRef),
    accepted,
  }));
  if (value.refused.length > 0 && !accepted) {
    for (const refused of value.refused) {
      for (const reason of refused.reasons) {
        progress.add(
          importIssue('decision-missing', {
            decisionKind: 'refusedFiles',
            reason,
            refs: [refused.ref],
            observed: refused.size,
            limit: refused.maxBytes,
          }),
        );
      }
    }
    return null;
  }
  return {
    attachments: value.attachments,
    leftOut: new Set(value.refused.map((item) => item.ref)),
    decisions: value.refused.map(
      (item): PlanDecision => ({
        id: `attachment:${item.ref}:leave-out`,
        subject: 'attachment',
        ref: item.ref,
        action: 'leave-out',
        scopeDigest: item.scopeDigest,
      }),
    ),
  };
}

function checkBodies(run: Run, base: Base, draft: ImportTargetDraft, decisions: readonly PlanDecision[], value: Bodies): Bodies | null {
  const { progress } = run;
  const provider = run.providers.bodies as NonNullable<ImportPlanProviders['bodies']>;
  if (!parsed(progress, () => [provider.parse(value.revisions), LinkPlanSchema.array().parse(value.links)])) return null;
  const selected = draft.revisions.filter((revision) => revision.selected !== false).map((revision) => revision.ref);
  const planned = new Map(draft.links.filter((link) => link.disposition !== 'excluded-revision').map((link) => [link.ref, link]));
  const revisionRefs = value.revisions.map((item) => item.ref);
  const linkRefs = value.links.map((link) => link.ref);
  const decided = new Set(decisions.map((decision) => `${decision.action}\0${decision.ref}`));
  if (
    !unique(revisionRefs) ||
    !sameStrings(revisionRefs, selected) ||
    !unique(linkRefs) ||
    !sameStrings(linkRefs, planned.keys()) ||
    !value.links.every((link) => agreesWithDecisions(planned.get(link.ref) as LinkPlan, link, decided))
  ) {
    progress.add(rejected('contribution-incomplete'));
    return null;
  }
  return value;
}

/** What the plan decided to lose or to change, one row per unit. */
function decisionLosses(progress: Progress, base: Base, draft: ImportTargetDraft, bodies: Bodies | null): PlanLoss[] {
  const losses: PlanLoss[] = [];
  /** `id` is a decision's id, which names a diagnostic only when the bundle has one by it. */
  const add = (kind: PlanLoss['kind'], ref: PlanRef | null, action: string, count = 1, id: string | null = null) => {
    const diagnostic = id === null ? undefined : base.bundle.diagnostics.get(id);
    const source = ref ?? (diagnostic?.sourceRef as PlanRef | undefined) ?? null;
    losses.push({ kind, ref, diagnosticId: diagnostic?.id ?? null, subjects: source === null ? [] : progress.subjectsOfRef(source), action, count });
  };
  const originals = new Set(draft.decisions.filter((decision) => decision.subject === 'original-body').map((decision) => decision.ref as PlanRef));
  const originalLink = (ref: PlanRef) => originals.has(base.bundle.links.get(ref as BundleRef<'link'>)?.revision as PlanRef);
  // A link to a file left out was not an unresolved one.
  const leftOut = new Set<BundleRef>(draft.decisions.flatMap((decision) => (decision.subject === 'attachment' ? [decision.ref as BundleRef] : [])));
  const contributions = new Map(bodies?.revisions.map((item) => [item.ref, item]) ?? []);
  for (const decision of draft.decisions) {
    const { ref, action, subject, id } = decision;
    if (subject === 'link') {
      if (ref !== null && (originalLink(ref) || pointsAtLeftOut(base.bundle.links.get(ref as BundleRef<'link'>), leftOut))) continue;
      add(action === 'inert-link' ? 'unresolvedLinks' : 'lostFragments', ref, action);
    } else if (subject === 'empty-body') add('emptyBodies', ref, action);
    else if (subject === 'author') add('missingAuthors', ref, action);
    else if (subject === 'extraction') add('extraction', ref, action, 1, id);
    else if (action === 'accept-missing-parent' || action === 'accept-preserve-path') add('missingParents', ref, action, 1, id);
    else if (action === 'exclude-revision') add('historyExcluded', ref, action, 1, id);
    else if (subject === 'diagnostic') {
      add(base.bundle.diagnostics.get(id)?.subject === 'omitted-page-data' ? 'omittedData' : 'conversionLosses', ref, action, 1, id);
    }
  }
  for (const revision of draft.revisions) if (revision.selected === false) add('historyExcluded', revision.ref, 'exclude-history');
  const reported = new Set<PlanRef>();
  for (const { ref, sourceAddressesKept } of contributions.values()) {
    if (originals.has(ref)) {
      add('originalBody', ref, 'keep-original', sourceAddressesKept);
      reported.add(ref);
    } else if (sourceAddressesKept > 0) {
      add('sourceAddresses', ref, 'keep', sourceAddressesKept);
      reported.add(ref);
    }
  }
  for (const ref of originals) if (!reported.has(ref)) add('originalBody', ref, 'keep-original', 0);
  if (!bodies) {
    for (const { ref, action } of draft.decisions.filter((decision) => decision.subject === 'source-address' && decision.action === 'keep')) {
      add('sourceAddresses', ref, action);
    }
  }
  return losses;
}

/** Step 12: the complete plan, its steps and counts. */
function finish(run: Run, draft: ImportTargetDraft): PlanResult {
  const { progress, providers } = run;
  const facts = progress.facts as Facts;
  const contribution = (draft.permissions as Extract<ImportTargetDraft['permissions'], { kind: 'complete' }>).value;
  const preparation = draft.preparation as Extract<ImportTargetDraft['preparation'], { kind: 'complete' }>;
  const pages = draft.pages.map(({ policySlots: _policySlots, ...page }) => page as ImportPlan['pages'][number]);
  const withoutSteps = {
    ...draft,
    pages,
    // A complete preparation has already filled every attachment.
    attachments: draft.attachments as ImportPlan['attachments'],
    revisions: draft.revisions as ImportPlan['revisions'],
    permissions: { kind: 'complete' as const, value: contribution },
    preparation,
    counts: null as unknown as ImportPlan['counts'],
  };
  const steps = buildImportSteps(withoutSteps);
  facts.steps = steps.length;
  const value: ImportPlan = { ...withoutSteps, counts: calculatePlanCounts(facts) as ImportPlan['counts'], steps };
  assertCompletePlan(value, providers);
  const planDigest = digestImportPlan(value);
  return { kind: 'ready', plan: value, report: progress.report('ready', planDigest) };
}

// ---------------------------------------------------------------------------------------------
// Re-check before apply
// ---------------------------------------------------------------------------------------------

/** An accepted plan and its bundle, checked against each other. The target is not looked at. */
export type ValidatedImportInput = Readonly<{
  plan: Readonly<ImportPlan>;
  bundle: BundleInput;
  source: SourceBundle;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
}>;

const notAccepted = (reason: 'bundle' | 'relation', field?: string) => new ImportPlanError('plan-io-invalid', reason, field ? { field } : {});

/** The adapter and the source the plan was made from are the ones the bundle names. */
const isPlanSource = (plan: Readonly<ImportPlan>, { source }: BundleManifest): boolean =>
  samePlanValue(plan.adapter, { name: source.adapter.name, version: source.adapter.version }) &&
  plan.sourceIdentityDigest === hashOf([source.kind, source.instance, source.dataset]);

async function readSealedBundle(bundleDir: string, plan: Readonly<ImportPlan>, signal?: AbortSignal) {
  const validation = await validateBundle({ kind: 'sealed', dir: bundleDir, signal });
  if (validation.status !== 'valid' || validation.phase !== 'whole' || validation.bundleDigest !== plan.bundleDigest) throw notAccepted('bundle');
  const { manifest, bundleDigest } = await readManifest(bundleDir, signal);
  if (bundleDigest !== plan.bundleDigest) throw notAccepted('bundle');
  return { manifest, bundleDigest, requiredDecisions: validation.requiredDecisions };
}

async function checkAcceptedBundle(
  plan: Readonly<ImportPlan>,
  bundleDir: string,
  providers: ImportPlanProviders,
  signal?: AbortSignal,
): Promise<ValidatedImportInput> {
  const { manifest, bundleDigest, requiredDecisions } = await readSealedBundle(bundleDir, plan, signal);
  const source = await loadSourceBundle(bundleDir, manifest, bundleDigest, createCharge(IMPORT_PLAN_LIMITS.planWorkingBytes), signal);
  if (!isPlanSource(plan, manifest)) throw notAccepted('relation', 'source');
  const [mismatch] = planBundleMismatches(plan, source, requiredDecisions);
  if (mismatch) throw notAccepted('relation', mismatch);
  try {
    (providers.access as NonNullable<ImportPlanProviders['access']>).verify(plan.permissions.value, {
      bundleDigest,
      requiredDecisions,
    });
  } catch {
    throw notAccepted('relation', 'permissions');
  }
  if (!samePlanValue(buildImportSteps(plan), plan.steps)) throw notAccepted('relation', 'steps');
  return { plan, bundle: { dir: bundleDir, manifest, bundleDigest, signal }, source, requiredDecisions };
}

/**
 * Checks the accepted plan file and the sealed bundle it names, for the first run and for a resumed one alike. The
 * permissions are only verified, never made again from the current database.
 */
export async function validateAcceptedImportInput(
  input: Readonly<{ bundleDir: string; planFile: string; planDigest: Digest; stopSignal?: AbortSignal }>,
  providers: ImportPlanProviders,
): Promise<ValidatedImportInput> {
  const { bundleDir, planFile, planDigest, stopSignal: signal } = input;
  signal?.throwIfAborted();
  try {
    const plan = await readImportPlan(planFile, planDigest, providers, signal);
    return await checkAcceptedBundle(plan, bundleDir, providers, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ImportPlanError) throw error;
    if (error instanceof BudgetExceeded) {
      throw new ImportPlanError('import.bound.exceeded', 'limit', { field: 'planWorkingBytes', limit: error.limit, observed: error.observed });
    }
    if (error instanceof ImportBundleError) throw notAccepted('bundle');
    throw error;
  }
}

export type ImportPlanRecheckInput = Readonly<{
  bundleDir: string;
  plan: Readonly<ImportPlan>;
  expectedDigest: string;
  target: ImportPlanTargetReader;
  providers: ImportPlanProviders;
  signal?: AbortSignal;
  /** The result of `validateAcceptedImportInput` for the same plan and bundle: they are not checked a second time. */
  validatedInput?: ValidatedImportInput;
}>;

export type ImportPlanRecheckResult = Readonly<{ kind: 'matches' } | { kind: 'changed'; report: ImportPlanReport }>;

const changed = (field: string): PlanIssue => importIssue('target-changed', { field });

/** The planned paths are still creatable, and the region under the prefix is still empty. */
async function recheckRegion(input: ImportPlanRecheckInput, issues: PlanIssue[]): Promise<void> {
  const { plan, target, signal } = input;
  for await (const occupant of target.scanRegion(plan.prefix)) {
    signal?.throwIfAborted();
    const subject: IssueSubject = { kind: 'page', ref: null, path: occupant.path, title: null, name: null };
    issues.push(importIssue('prefix-occupied', { field: 'prefix', targetIds: [occupant.id], subjects: [subject] }));
  }
  const prefix = validateImportPrefix(plan.prefix, target);
  if (prefix.kind === 'issues') append(issues, prefix.issues);
  for (const page of plan.pages) {
    if (!target.isCreatablePath(page.path) || target.decodePath(page.path) !== page.path) {
      issues.push(
        importIssue('path-collision', {
          reason: 'invalid-path',
          refs: [page.ref],
          subjects: [{ kind: 'page', ref: page.ref, path: page.path, title: null, name: null }],
        }),
      );
    }
  }
}

/** Facts read again with the accepted operator origins, compared field by field. */
async function recheckTarget(input: ImportPlanRecheckInput, issues: PlanIssue[]): Promise<void> {
  const { plan, target } = input;
  const read = await target.readTargetFacts(plan.target.originInputs.operator);
  const facts: TargetFacts = { ...read, ancestors: sortAncestors(await target.readAncestors([plan.prefix])) };
  if (facts.buildVersion !== plan.target.buildVersion) issues.push(importIssue('target-not-ready', { reason: 'build' }));
  if (plan.attachments.length > 0 && facts.storage === null) issues.push(importIssue('target-not-ready', { reason: 'storage' }));
  if (samePlanValue(facts, plan.target)) return;
  const before = plan.target as unknown as Record<string, unknown>;
  const after = facts as unknown as Record<string, unknown>;
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (field === 'buildVersion') continue;
    if (!samePlanValue({ value: before[field] ?? null }, { value: after[field] ?? null })) issues.push(changed(field));
  }
}

async function recheckIdentities(input: ImportPlanRecheckInput, issues: PlanIssue[]): Promise<void> {
  const { plan, target, signal } = input;
  const mappedPeople = plan.people.flatMap(({ ref, step }) => (step.kind === 'person.map' ? [{ ref, step }] : []));
  const createdPeople = plan.people.flatMap((entry) => (entry.step.kind === 'person.create' ? [{ ...entry, step: entry.step }] : []));
  const people = await target.readPeople(
    [...new Set(mappedPeople.map((entry) => entry.step.expected.userId))].sort(compareUtf8),
    createdPeople.map((entry) => entry.step.username),
    createdPeople.flatMap((entry) => entry.syntheticEmail ?? []),
  );
  const existing = new Map(people.people.map((person) => [person.userId, person]));
  const ineligible = new Set(people.ineligibleIds);
  for (const { ref, step } of mappedPeople) {
    const { expected } = step;
    const person = existing.get(expected.userId);
    if (!person || ineligible.has(expected.userId)) {
      issues.push(importIssue('mapped-person-unusable', { refs: [ref], targetIds: [expected.userId] }));
      continue;
    }
    const current = {
      userId: person.userId,
      username: person.username,
      name: person.name,
      emailDigest: importTextDigest(person.email),
      status: person.status,
      admin: person.admin,
    };
    if (samePlanValue(current, expected)) continue;
    // Only an account that stays usable is merely different.
    const usable = person.status === UserPublicStatus.ACTIVE || person.status === UserPublicStatus.SUSPENDED;
    issues.push(usable ? changed('people') : importIssue('mapped-person-unusable', { refs: [ref], targetIds: [expected.userId] }));
  }
  if (people.usernameConflicts.length > 0 || people.emailConflicts.length > 0) {
    const holders = [...people.usernameConflicts, ...people.emailConflicts].flatMap((conflict) => conflict.userIds);
    issues.push(importIssue('identity-taken', { field: 'people', targetIds: [...new Set(holders)].sort(compareUtf8) }));
  }
  signal?.throwIfAborted();

  const mappedRoles = plan.roles.flatMap(({ ref, step }) => (step.kind === 'role.map' ? [{ ref, step }] : []));
  const createdRoles = plan.roles.flatMap(({ ref, step }) => (step.kind === 'role.create' ? [{ ref, step }] : []));
  const roles = await target.readRoles(
    [...new Set(mappedRoles.map((entry) => entry.step.expected.roleId))].sort(compareUtf8),
    createdRoles.map((entry) => entry.step.normalizedName),
  );
  const rolesById = new Map(roles.roles.map((role) => [role.roleId, role]));
  const invalid = new Set(roles.invalidRoleIds);
  for (const { ref, step } of mappedRoles) {
    const role = rolesById.get(step.expected.roleId);
    if (!role || invalid.has(step.expected.roleId)) {
      issues.push(importIssue('mapped-role-unusable', { refs: [ref], targetIds: [step.expected.roleId] }));
    } else if (!samePlanValue(toPlannedRoleIdentity(role), step.expected)) issues.push(changed('roles'));
  }
  const occupied = new Set(roles.occupiedNormalizedNames);
  for (const { ref, step } of createdRoles) {
    if (occupied.has(step.normalizedName)) issues.push(importIssue('identity-taken', { field: 'roles', refs: [ref] }));
  }
  if (roles.activeCount + createdRoles.length > MAX_ACTIVE_ROLES) {
    issues.push(importIssue('role-limit', { observed: roles.activeCount + createdRoles.length, limit: MAX_ACTIVE_ROLES }));
  }
  signal?.throwIfAborted();

  const mappedUsers = new Set(mappedPeople.map((entry) => entry.step.expected.userId));
  const uses = new Map<TargetId, { uses: unknown[]; paths: string[] }>();
  for (const [userId, entries] of groupBy(plan.memberships, (entry) => entry.step.userId)) {
    signal?.throwIfAborted();
    if (mappedUsers.has(userId)) {
      const read = await target.readActorRoles(userId, entries.map((entry) => entry.step.roleId).sort(compareUtf8));
      const actor = { ...read.actor, roleIds: [...new Set(read.actor.roleIds)].sort(compareUtf8) };
      const relations = new Map(read.relations.map((relation) => [relation.roleId, relation.value]));
      // The first membership of a person was planned from the state read at that time.
      if (!samePlanValue(actor, entries[0].step.before)) issues.push(changed('memberships'));
      for (const entry of entries) {
        const relation = entry.step.mappedRole ? (relations.get(entry.step.roleId) ?? null) : null;
        if (!samePlanValue({ value: relation }, { value: entry.step.relationBefore })) issues.push(changed('memberships'));
      }
      const held = new Set([...actor.roleIds, ...entries.map((entry) => entry.step.roleId)]);
      if (held.size > MAX_ROLES_PER_USER) {
        issues.push(importIssue('role-limit', { targetIds: [userId], observed: held.size, limit: MAX_ROLES_PER_USER }));
      }
    }
    for (const entry of entries) {
      if (!entry.step.mappedRole) continue;
      let current = uses.get(entry.step.roleId);
      if (!current) {
        current = { uses: [], paths: [] };
        for await (const use of target.readMappedRoleUses(entry.step.roleId)) {
          const { policyId, headRevision, anchorPageId, level } = use;
          current.uses.push({ policyId, headRevision, anchorPageId, level });
          current.paths.push(use.path);
        }
        uses.set(entry.step.roleId, current);
      }
      if (!samePlanValue(current.uses, entry.step.existingPolicyUses) || !samePlanValue(current.paths, entry.existingPolicyPaths)) {
        issues.push(changed('existingPolicyUses'));
      }
    }
  }

  const stateRevisions = createdRoles.map((entry) => entry.step.stateRevision);
  const taken = await assertAllocatedIdsAbsent(
    collectAllocatedIdentities({
      runId: plan.runId,
      people: plan.people,
      roles: plan.roles,
      memberships: plan.memberships,
      pages: plan.pages,
      revisions: plan.revisions,
      policySlots: plan.permissions.value.explicitPolicies,
      attachments: plan.attachments,
    }),
    target,
    stateRevisions,
  );
  if (taken) issues.push(taken);
}

/** The providers' recheck branches declare the same values the accepted plan holds. */
async function recheckProviders(
  input: ImportPlanRecheckInput,
  bundleInput: BundleInput,
  required: readonly ValidationDiagnosticSummary[],
  issues: PlanIssue[],
  incompleteCheck: () => void,
): Promise<void> {
  const { plan, target, providers } = input;
  const access = providers.access as NonNullable<ImportPlanProviders['access']>;
  const permissions = plan.permissions.value;
  const take = <T>(provider: keyof ImportPlanProviders, result: Contribution<T>): T | null => {
    if (result.kind === 'complete') return result.value;
    append(issues, result.issues);
    // A provider that answers with neither a value nor an issue has compared nothing.
    if (result.issues.length === 0) issues.push(rejected('contribution-incomplete', { field: provider }));
    if (!result.complete) incompleteCheck();
    return null;
  };
  const read = <T>(parse: () => T): { value: T } | null => {
    try {
      return { value: parse() };
    } catch {
      issues.push(rejected('contribution-invalid'));
      return null;
    }
  };
  const accessValue = take(
    'access',
    await access.plan({ mode: 'recheck', accepted: plan, access: permissions, bundle: bundleInput, requiredDecisions: required, target }),
  );
  const declared = accessValue && read(() => access.parse(accessValue));
  if (declared && !samePlanValue(declared.value, permissions)) issues.push(changed('permissions'));

  const preparation = { mode: 'recheck' as const, accepted: plan, bundle: bundleInput, access: plan.permissions, decisions: plan.decisions, target };
  const attachments = providers.attachments as NonNullable<ImportPlanProviders['attachments']>;
  const attachmentValue = take('attachments', await attachments.plan(preparation));
  const files = attachmentValue && read(() => attachments.parse(attachmentValue.attachments));
  if (attachmentValue && files) {
    const current = sortByRef(files.value);
    const approved = plan.decisions.flatMap((decision) => (decision.subject === 'attachment' ? [`${decision.ref}\0${decision.scopeDigest}`] : []));
    const refused = attachmentValue.refused.map((item) => `${item.ref}\0${item.scopeDigest}`);
    if (!samePlanValue(refused.sort(compareUtf8), approved.sort(compareUtf8)) || !samePlanValue(current, plan.preparation.attachments)) {
      issues.push(changed('attachments'));
    }
  }
  const bodies = providers.bodies as NonNullable<ImportPlanProviders['bodies']>;
  const bodyValue = take('bodies', await bodies.plan(preparation));
  if (bodyValue) {
    const prepared = read(() => bodies.parse(bodyValue.revisions));
    if (prepared && !samePlanValue(sortByRef(prepared.value), plan.preparation.revisions)) issues.push(changed('revisions'));
    const accepted = plan.links.filter((link) => link.disposition !== 'excluded-revision');
    if (!samePlanValue(sortByRef(bodyValue.links), sortByRef(accepted))) issues.push(changed('links'));
  }
}

/**
 * Compares everything the accepted plan declared about its files and the target with the current facts. Returns every
 * difference; a plan or bundle that is not the accepted one is thrown.
 */
export async function recheckImportPlan(input: ImportPlanRecheckInput): Promise<ImportPlanRecheckResult> {
  const { bundleDir, plan, expectedDigest, providers, signal, validatedInput } = input;
  signal?.throwIfAborted();
  assertCompletePlan(plan, providers);
  if (digestImportPlan(plan) !== expectedDigest) throw new ImportPlanError('plan-io-invalid', 'digest');
  if (validatedInput) {
    const samePlan = validatedInput.plan === plan || digestImportPlan(validatedInput.plan) === expectedDigest;
    if (!samePlan || validatedInput.bundle.dir !== bundleDir) throw notAccepted(samePlan ? 'bundle' : 'relation');
  }
  const { manifest, bundleDigest, requiredDecisions } = validatedInput
    ? { ...validatedInput.bundle, requiredDecisions: validatedInput.requiredDecisions }
    : await readSealedBundle(bundleDir, plan, signal);

  const issues: PlanIssue[] = [];
  let complete = true;
  const guarded = async (check: () => Promise<void>) => {
    signal?.throwIfAborted();
    try {
      await check();
    } catch (error) {
      issues.push(failureIssue(error, signal));
      complete = false;
    }
  };

  let bundle: SourceBundle | null = validatedInput?.source ?? null;
  if (!validatedInput) {
    await guarded(async () => {
      bundle = await loadSourceBundle(bundleDir, manifest, bundleDigest, createCharge(IMPORT_PLAN_LIMITS.planWorkingBytes), signal);
      if (!isPlanSource(plan, manifest)) issues.push(changed('source'));
      for (const field of planBundleMismatches(plan, bundle, requiredDecisions)) issues.push(changed(field));
    });
  }
  await guarded(() => recheckTarget(input, issues));
  await guarded(() => recheckRegion(input, issues));
  await guarded(() => recheckIdentities(input, issues));
  const bundleInput: BundleInput = { dir: bundleDir, manifest, bundleDigest, signal };
  await guarded(() =>
    recheckProviders(input, bundleInput, requiredDecisions, issues, () => {
      complete = false;
    }),
  );
  await guarded(async () => {
    if (!samePlanValue(buildImportSteps(plan), plan.steps)) issues.push(changed('steps'));
  });
  if (issues.length === 0 && complete) return { kind: 'matches' };

  const progress = new Progress();
  progress.complete = complete;
  progress.prefix = plan.prefix;
  progress.origins = plan.target.origins;
  progress.bundle = bundle;
  progress.paths = new Map(plan.pages.map((page) => [page.ref, page as unknown as ImportPathResult]));
  progress.people = new Map(plan.people.map((entry) => [entry.ref, entry]));
  progress.facts = { source: sourceCounts(manifest) };
  progress.addAll(issues);
  return { kind: 'changed', report: progress.report('target-unusable', null) };
}
