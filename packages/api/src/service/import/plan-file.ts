/**
 * The codec and private file IO of the import plan and of the operator's mapping
 * file. Errors carry a code and a fixed reason only, never input text, a path or
 * the failure underneath.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants, type FileHandle, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  type BundleRef,
  canonicalJson,
  type DiagnosticId,
  type Digest,
  ImportBundleError,
  type ImportExpectedAccess,
  IndexBudget,
  indexEntryCharge,
  type JsonValue,
  parseBoundedJson,
  parseCanonicalJson,
  type RefKind,
  readManifest,
  sha256Hex,
  type ValidationDiagnosticSummary,
  validateBundle,
} from '@crowi/import-contract';
import { buildImportSteps, compareUtf8, groupBy, sameStrings, sortById } from './plan-allocation';
import { comparePlanWithBundle, type PlanBundleMismatch } from './plan-bundle-check';
import { linkDiagnosticRevisions, loadSourceBundle, planDiagnosticEvidence, type SourceBundle } from './plan-decisions';
import {
  type AccessAfter,
  type AccessContribution,
  type AccessValue,
  computePlanDecisionScopeDigest,
  EXCEPTION_WORDS,
  type HistorySelection,
  IMPORT_PLAN_LIMITS,
  type ImportMappingFile,
  ImportMappingFileSchema,
  type ImportPlan,
  type ImportPlanProviders,
  ImportPlanSchema,
  type MappingException,
  type PlanCode,
  type PlanDecision,
  type PlanRef,
  type SelectedRevisionPlan,
  type StepKind,
} from './plan-types';

export type ImportPlanErrorContext = Readonly<{ field?: string; limit?: number; observed?: number; planDigest?: Digest }>;

export class ImportPlanError extends Error {
  constructor(
    readonly code: PlanCode,
    readonly reason: string,
    readonly context: ImportPlanErrorContext = {},
  ) {
    super(`import plan: ${code} (${reason})`);
    this.name = 'ImportPlanError';
  }
}

const invalidPlan = (reason: string, field?: string) => new ImportPlanError('plan-io-invalid', reason, field ? { field } : {});
const exceeded = (field: string, limit: number, observed?: number) =>
  new ImportPlanError('import.bound.exceeded', 'limit', { field, limit, ...(observed !== undefined && { observed }) });

/** A bound the JSON layer reported, named by which of the limits it was. */
function jsonBound(error: ImportBundleError, bytesField: 'planBytes' | 'mappingBytes'): ImportPlanError {
  const limit = error.context.limit ?? 0;
  if (limit === IMPORT_PLAN_LIMITS.jsonDepth) return exceeded('jsonDepth', limit);
  if (limit === IMPORT_PLAN_LIMITS.planJsonNodes) return exceeded('planJsonNodes', limit);
  return exceeded(bytesField, limit);
}

// ---------------------------------------------------------------------------------------------
// Working memory accounting
// ---------------------------------------------------------------------------------------------

/** What is held at one time: the parsed tree, its schema copies and the serializer's temporaries. */
class WorkingBudget {
  private readonly budget = new IndexBudget(IMPORT_PLAN_LIMITS.planWorkingBytes);
  private total = 0;

  charge(bytes: number): void {
    try {
      this.budget.charge(bytes);
    } catch {
      throw exceeded('planWorkingBytes', IMPORT_PLAN_LIMITS.planWorkingBytes, this.total + bytes);
    }
    this.total += bytes;
  }
}

interface Measure {
  charge: number;
  stringBytes: number;
  nodes: number;
}

/**
 * Depth, node count, string bytes and the retained charge of a value, refused
 * before it is serialized or copied by a schema.
 */
function measure(value: unknown): Measure {
  const total: Measure = { charge: 0, stringBytes: 0, nodes: 0 };
  const string = (text: string) => {
    total.stringBytes += Buffer.byteLength(text, 'utf8');
    if (total.stringBytes > IMPORT_PLAN_LIMITS.planBytes) throw exceeded('planBytes', IMPORT_PLAN_LIMITS.planBytes, total.stringBytes);
    total.charge += indexEntryCharge(text);
  };
  const node = () => {
    total.nodes += 1;
    if (total.nodes > IMPORT_PLAN_LIMITS.planJsonNodes) throw exceeded('planJsonNodes', IMPORT_PLAN_LIMITS.planJsonNodes, total.nodes);
  };
  const visit = (current: unknown, depth: number) => {
    node();
    if (depth > IMPORT_PLAN_LIMITS.jsonDepth) throw exceeded('jsonDepth', IMPORT_PLAN_LIMITS.jsonDepth);
    if (typeof current === 'string') return string(current);
    total.charge += indexEntryCharge();
    if (typeof current !== 'object' || current === null) return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(current)) {
      node();
      string(key);
      visit(item, depth + 1);
    }
  };
  visit(value, 1);
  return total;
}

// ---------------------------------------------------------------------------------------------
// Completeness and relations
// ---------------------------------------------------------------------------------------------

/** Throws at `field` when `ok` is false. */
function relate(ok: boolean, field: string): asserts ok {
  if (!ok) throw invalidPlan('relation', field);
}

function uniqueSet(values: Iterable<string>, field: string): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    relate(!seen.has(value), field);
    seen.add(value);
  }
  return seen;
}

/** What one step may be about: its kind and reference, and the identifier it targets. */
function expectedSteps(plan: ImportPlan): Map<string, string> {
  const expected = new Map<string, string>();
  const add = (kind: StepKind, ref: PlanRef, targetId: string) => expected.set(`${kind}\0${ref}`, targetId);
  for (const { ref, step } of plan.people) add(step.kind, ref, step.kind === 'person.create' ? step.userId : step.expected.userId);
  for (const { ref, step } of plan.roles) add(step.kind, ref, step.kind === 'role.create' ? step.roleId : step.expected.roleId);
  for (const { ref, step } of plan.memberships) add('membership.add', ref, step.userId);
  for (const { ref, attachmentId } of plan.attachments) add('attachment.store', ref, attachmentId);
  for (const { ref, pageId } of plan.pages) {
    add('page.create', ref, pageId);
    add('page.verify', ref, pageId);
  }
  // The oldest selected revision of a page is published by `page.create`.
  const seeds = new Map<PlanRef, { ref: PlanRef; sequence: number }>();
  for (const revision of plan.revisions) {
    if (!revision.selected) continue;
    const seed = seeds.get(revision.pageRef);
    if (!seed || revision.sequence < seed.sequence) seeds.set(revision.pageRef, revision);
  }
  for (const revision of plan.revisions) {
    if (revision.selected && seeds.get(revision.pageRef)?.ref !== revision.ref) add('revision.append', revision.ref, revision.revisionId);
  }
  add('run.verify', 'helper/run', plan.runId);
  return expected;
}

/**
 * The selected revisions of a page are numbered from 1 in source order, each follows the one before it, and the last is
 * the current one, so that no step publishes a revision whose parent is not there yet.
 */
function assertRevisionChains(plan: ImportPlan): void {
  const chains = groupBy(
    plan.revisions.filter((revision): revision is SelectedRevisionPlan => revision.selected),
    (revision) => revision.pageRef,
  );
  for (const chain of chains.values()) {
    chain.sort((a, b) => (a.sourceOrdinal ?? 0) - (b.sourceOrdinal ?? 0) || compareUtf8(a.ref, b.ref));
    chain.forEach((revision, i) => {
      relate(revision.sequence === i + 1, 'revisions.sequence');
      relate(revision.parentRevisionId === (i === 0 ? null : chain[i - 1].revisionId), 'revisions.parentRevisionId');
    });
  }
  for (const page of plan.pages) relate(chains.get(page.ref)?.at(-1)?.revisionId === page.currentRevisionId, 'pages.currentRevisionId');
}

function assertRelations(plan: ImportPlan): void {
  const created = new Set<string>();
  const mapped = new Set<string>();
  for (const { step } of plan.people) {
    if (step.kind === 'person.create') {
      relate(!created.has(step.userId), 'people');
      created.add(step.userId);
    } else {
      mapped.add(step.expected.userId);
    }
  }
  relate(![...created].some((id) => mapped.has(id)), 'people');
  const personIds = new Set([...created, ...mapped]);
  const personRefs = uniqueSet(
    plan.people.map((entry) => entry.ref),
    'people',
  );

  const createdRoles = new Set<string>();
  const mappedRoles = new Set<string>();
  for (const { step } of plan.roles) {
    if (step.kind === 'role.create') {
      relate(!createdRoles.has(step.roleId), 'roles');
      createdRoles.add(step.roleId);
    } else {
      mappedRoles.add(step.expected.roleId);
    }
  }
  relate(![...createdRoles].some((id) => mappedRoles.has(id)), 'roles');
  const roleIds = new Set([...createdRoles, ...mappedRoles]);
  const roleRefs = uniqueSet(
    plan.roles.map((entry) => entry.ref),
    'roles',
  );

  uniqueSet(
    plan.memberships.map((entry) => entry.ref),
    'memberships',
  );
  uniqueSet(
    plan.memberships.map(({ step }) => `${step.userId}\0${step.roleId}`),
    'memberships',
  );
  for (const entry of plan.memberships) {
    relate(
      entry.personRefs.every((ref) => personRefs.has(ref)),
      'memberships.personRefs',
    );
    relate(
      entry.roleRefs.every((ref) => roleRefs.has(ref)),
      'memberships.roleRefs',
    );
    relate(personIds.has(entry.step.userId), 'memberships.step.userId');
    relate(roleIds.has(entry.step.roleId) && entry.step.role.roleId === entry.step.roleId, 'memberships.step.roleId');
  }

  const pageRefs = uniqueSet(
    plan.pages.map((page) => page.ref),
    'pages',
  );
  uniqueSet(
    plan.pages.map((page) => page.pageId),
    'pages.pageId',
  );
  uniqueSet(
    plan.pages.map((page) => page.path),
    'pages.path',
  );
  uniqueSet(
    plan.revisions.map((revision) => revision.ref),
    'revisions',
  );
  const selected = new Map<string, PlanRef>();
  for (const revision of plan.revisions) {
    relate(pageRefs.has(revision.pageRef), 'revisions.pageRef');
    if (!revision.selected) continue;
    relate(!selected.has(revision.revisionId), 'revisions.revisionId');
    selected.set(revision.revisionId, revision.pageRef);
  }
  for (const revision of plan.revisions) {
    if (!revision.selected) continue;
    relate(personIds.has(revision.authorId), 'revisions.authorId');
  }
  for (const page of plan.pages) {
    relate(page.parent === null || (page.parent !== page.ref && pageRefs.has(page.parent)), 'pages.parent');
    relate(personIds.has(page.creatorId) && personIds.has(page.lastUpdateUserId), 'pages.creatorId');
    relate(selected.get(page.currentRevisionId) === page.ref, 'pages.currentRevisionId');
  }

  assertRevisionChains(plan);

  const pageIds = new Map(plan.pages.map((page) => [page.ref, page.pageId]));
  const attachmentRefs = uniqueSet(
    plan.attachments.map((attachment) => attachment.ref),
    'attachments',
  );
  uniqueSet(
    plan.attachments.map((attachment) => attachment.attachmentId),
    'attachments.attachmentId',
  );
  for (const attachment of plan.attachments) {
    relate(pageIds.get(attachment.pageRef) === attachment.pageId, 'attachments.pageRef');
    relate(personIds.has(attachment.authorId), 'attachments.authorId');
  }

  uniqueSet(
    plan.decisions.map((decision) => decision.id),
    'decisions',
  );
  const leftOut = new Set<string>(plan.decisions.flatMap((decision) => (decision.subject === 'attachment' && decision.ref !== null ? [decision.ref] : [])));
  relate(![...leftOut].some((ref) => attachmentRefs.has(ref)), 'attachments');
  relate(
    plan.links.every(
      (link) => link.targetRef === null || !leftOut.has(link.targetRef) || link.disposition === 'inert' || link.disposition === 'excluded-revision',
    ),
    'links.disposition',
  );
  uniqueSet(
    plan.links.map((link) => link.ref),
    'links',
  );
  const revisionRefs = new Set<string>(plan.revisions.map((revision) => revision.ref));
  relate(
    plan.links.every((link) => revisionRefs.has(link.revision)),
    'links.revision',
  );

  const contributions = plan.preparation;
  const contributed = uniqueSet(
    contributions.attachments.map((item) => item.ref),
    'preparation.attachments',
  );
  relate(sameStrings(contributed, attachmentRefs), 'preparation.attachments');
  const bodies = uniqueSet(
    contributions.revisions.map((item) => item.ref),
    'preparation.revisions',
  );
  const selectedRefs = new Set<string>(plan.revisions.flatMap((revision) => (revision.selected ? [revision.ref] : [])));
  relate(sameStrings(bodies, selectedRefs), 'preparation.revisions');

  const expected = expectedSteps(plan);
  relate(plan.steps.length === expected.size, 'steps');
  const used = new Set<string>();
  plan.steps.forEach((step, position) => {
    const key = `${step.kind}\0${step.ref}`;
    relate(step.index === position, 'steps.index');
    relate(!used.has(key) && expected.get(key) === step.targetId, 'steps');
    used.add(key);
  });

  assertSelection(plan, selectedRefs);

  const ordered = buildImportSteps(plan);
  relate(
    ordered.every((step, position) => plan.steps[position].kind === step.kind && plan.steps[position].ref === step.ref),
    'steps.order',
  );
}

/** The history choice of every imported page agrees with which revisions are selected and with what was approved. */
function assertSelection(plan: ImportPlan, selectedRefs: ReadonlySet<string>): void {
  const { historySelections, selectedRevisionRefs, accessChanges, explicitPolicies } = plan.permissions.value;
  relate(sameStrings(uniqueSet(selectedRevisionRefs, 'permissions.selectedRevisionRefs'), selectedRefs), 'permissions.selectedRevisionRefs');

  const revisions = groupBy(plan.revisions, (revision) => revision.pageRef);
  const pages = new Map(plan.pages.map((page) => [page.ref, page]));
  const chosen = new Map(historySelections.map((selection) => [selection.page as PlanRef, selection]));
  relate(chosen.size === historySelections.length, 'permissions.historySelections');
  relate(sameStrings(new Set(chosen.keys()), new Set([...pages.keys()].filter((ref) => ref !== 'helper/root'))), 'permissions.historySelections');

  for (const [ref, selection] of chosen) {
    const page = pages.get(ref) as ImportPlan['pages'][number];
    const owned = revisions.get(ref) ?? [];
    if (selection.choice === 'all') {
      relate(
        owned.every((revision) => revision.selected),
        'permissions.historySelections',
      );
      relate(selection.approval !== 'exclude-history', 'permissions.historySelections');
    } else {
      relate(
        owned.every((revision) => !revision.selected || revision.revisionId === page.currentRevisionId),
        'permissions.historySelections',
      );
      relate(selection.approval === 'none' || selection.approval === 'exclude-history', 'permissions.historySelections');
      relate(owned.every((revision) => revision.selected) || selection.approval === 'exclude-history', 'permissions.historySelections');
    }
    const action = selection.approval === 'narrow-page' ? 'narrow-page-access' : selection.approval === 'expose-history' ? 'expose-history' : null;
    if (action !== null) {
      relate(
        accessChanges.some((change) => change.page === ref && change.action === action),
        'permissions.accessChanges',
      );
    }
  }

  uniqueSet(
    explicitPolicies.map((policy) => policy.pageRef),
    'permissions.explicitPolicies',
  );
  relate(
    explicitPolicies.every((policy) => pages.has(policy.pageRef)),
    'permissions.explicitPolicies',
  );

  const excluded = new Map(plan.revisions.flatMap((revision) => (revision.selected ? [] : [[revision.ref as string, revision.pageRef] as const])));
  for (const decision of plan.decisions) {
    if (decision.action !== 'exclude-revision') continue;
    const owner = excluded.get(decision.ref as string);
    relate(owner !== undefined && owner === decision.historyPage, 'decisions');
    relate(chosen.get(owner)?.approval === 'exclude-history', 'decisions');
  }
}

/** The values the access rows name, by digest. */
export type AccessValues = Readonly<{
  befores: ReadonlyMap<Digest, ImportExpectedAccess>;
  afters: ReadonlyMap<Digest, AccessAfter>;
}>;

/**
 * Refuses a value list that is not sorted by digest without repetition, holds a value that does not have that digest, or
 * a value no row uses, and a row naming a digest that is in neither list.
 */
export function resolveAccessValues({
  accessChanges,
  accessBefores,
  accessAfters,
}: Pick<AccessContribution, 'accessChanges' | 'accessBefores' | 'accessAfters'>): AccessValues {
  const index = <T>(entries: readonly AccessValue<T>[], used: ReadonlySet<Digest>, field: string): Map<Digest, T> => {
    const found = new Map<Digest, T>();
    let previous = '';
    for (const { digest, value } of entries) {
      relate(compareUtf8(previous, digest) < 0, field);
      previous = digest;
      relate(sha256Hex(canonicalJson(value as JsonValue, IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes)) === digest, field);
      relate(used.has(digest), field);
      found.set(digest, value);
    }
    for (const digest of used) relate(found.has(digest), field);
    return found;
  };
  const usedBefores = new Set(accessChanges.flatMap((change) => (change.before === null ? [] : [change.before])));
  const usedAfters = new Set(accessChanges.map((change) => change.after));
  return {
    befores: index(accessBefores, usedBefores, 'permissions.accessBefores'),
    afters: index(accessAfters, usedAfters, 'permissions.accessAfters'),
  };
}

/**
 * The strict shape of a complete plan, the provider's detail checks, references
 * and uniqueness, the history choices against the selected revisions, and one step
 * for each entry in the fixed order. It does not compare the plan with the bundle.
 */
export function assertCompletePlan(value: unknown, providers: ImportPlanProviders): asserts value is ImportPlan {
  const { access, attachments, bodies } = providers;
  if (!access?.parse || !attachments?.parse || !bodies?.parse) throw invalidPlan('incomplete', 'providers');
  const result = ImportPlanSchema.safeParse(value);
  if (!result.success) {
    // Only names the schema declares appear in a path.
    throw invalidPlan('invalid', result.error.issues[0].path.filter((part) => typeof part === 'string').join('.'));
  }
  const plan = value as ImportPlan;
  resolveAccessValues(plan.permissions.value);
  try {
    access.parse(plan.permissions.value);
    attachments.parse(plan.preparation.attachments);
    bodies.parse(plan.preparation.revisions);
  } catch {
    throw invalidPlan('invalid', 'providers');
  }
  assertRelations(plan);
}

// ---------------------------------------------------------------------------------------------
// Excluded revisions
// ---------------------------------------------------------------------------------------------

export type ExcludedRevisionFacts = Readonly<{
  bundleDigest: Digest;
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  historySelections: readonly HistorySelection[];
  pages: readonly Readonly<{ ref: BundleRef<'page'>; currentRevision: BundleRef<'revision'> }>[];
  revisions: readonly Readonly<{ ref: BundleRef<'revision'>; page: BundleRef<'page'>; historyGap?: readonly DiagnosticId[] }>[];
  /** The revision of the unresolved link that names each link diagnostic. */
  linkDiagnostics: ReadonlyMap<DiagnosticId, BundleRef<'revision'>>;
}>;

/**
 * The rows that settle the diagnostics of revisions left out by an approved current-only choice. A history gap, and
 * the diagnostics of the page, its access and its permissions, keep needing their own decision.
 */
export function deriveExcludedRevisionDecisions(facts: ExcludedRevisionFacts): PlanDecision[] {
  const current = new Map(facts.pages.map((page) => [page.ref, page.currentRevision]));
  const approved = new Set(
    facts.historySelections.flatMap((selection) => (selection.choice === 'current-only' && selection.approval === 'exclude-history' ? [selection.page] : [])),
  );
  const excluded = new Map<string, BundleRef<'page'>>();
  const gaps = new Set<DiagnosticId>();
  for (const revision of facts.revisions) {
    for (const id of revision.historyGap ?? []) gaps.add(id);
    if (approved.has(revision.page) && current.get(revision.page) !== revision.ref) excluded.set(revision.ref, revision.page);
  }
  const rows: PlanDecision[] = [];
  for (const diagnostic of facts.requiredDecisions) {
    const { id, subject, sourceRef, scope } = diagnostic;
    if (scope !== 'entity' || sourceRef === undefined) continue;
    const page = excluded.get(sourceRef);
    if (!page) continue;
    const eligible =
      subject === 'body-conversion' || (subject === 'link' && facts.linkDiagnostics.get(id) === sourceRef) || (subject === 'other' && !gaps.has(id));
    if (!eligible) continue;
    const ref = sourceRef as BundleRef<'revision'>;
    const evidence = [planDiagnosticEvidence(diagnostic), page, current.get(page) as string, 'current-only'];
    rows.push({
      id,
      subject: 'diagnostic',
      ref,
      action: 'exclude-revision',
      scopeDigest: computePlanDecisionScopeDigest(facts.bundleDigest, 'diagnostic', ref, 'exclude-revision', evidence),
      historyPage: page,
    });
  }
  return sortById(rows);
}

/** How a plan differs from what its sealed bundle calls for; the write and the re-check use the same comparison. */
export function planBundleMismatches(plan: ImportPlan, bundle: SourceBundle, requiredDecisions: readonly ValidationDiagnosticSummary[]): PlanBundleMismatch[] {
  const excluded = deriveExcludedRevisionDecisions({
    bundleDigest: bundle.bundleDigest,
    requiredDecisions,
    historySelections: plan.permissions.value.historySelections,
    pages: [...bundle.pages.values()],
    revisions: [...bundle.revisions.values()],
    linkDiagnostics: linkDiagnosticRevisions(bundle),
  });
  return comparePlanWithBundle(plan, bundle, requiredDecisions, excluded);
}

/** The write-time check of the plan against the sealed bundle it names. */
async function assertPlanMatchesBundle(
  plan: ImportPlan,
  bundleDir: string,
  providers: ImportPlanProviders,
  budget: WorkingBudget,
  signal?: AbortSignal,
): Promise<void> {
  const report = await validateBundle({ kind: 'sealed', dir: bundleDir, signal });
  if (report.status !== 'valid' || report.phase !== 'whole' || report.bundleDigest !== plan.bundleDigest) throw invalidPlan('bundle');
  const { manifest } = await readManifest(bundleDir, signal);
  const bundle = await loadSourceBundle(bundleDir, manifest, plan.bundleDigest, (bytes) => budget.charge(bytes), signal);
  const [mismatch] = planBundleMismatches(plan, bundle, report.requiredDecisions);
  if (mismatch) throw invalidPlan('relation', mismatch);
  try {
    providers.access?.verify(plan.permissions.value, { bundleDigest: plan.bundleDigest, requiredDecisions: report.requiredDecisions });
  } catch {
    throw invalidPlan('relation', 'permissions');
  }
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

type ReadFailure = (reason: string) => ImportPlanError;

/** Reads a regular file of at most `maxBytes`. */
async function readRegularFile(file: string, maxBytes: number, field: string, failure: ReadFailure, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  let handle: FileHandle;
  try {
    // Without O_NONBLOCK a FIFO would block the open before it can be refused.
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw failure('read-failure');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw failure('not-regular-file');
    if (stat.size > maxBytes) throw exceeded(field, maxBytes, stat.size);
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw failure('read-failure');
    return buffer.subarray(0, length);
  } catch (error) {
    if (error instanceof ImportPlanError || signal?.aborted) throw error;
    throw failure('read-failure');
  } finally {
    await handle.close().catch(() => {});
  }
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
};

const LF = Buffer.from('\n');

/** The canonical bytes of a plan without the trailing newline of the file. */
function encodePlan(plan: ImportPlan): Buffer {
  try {
    return canonicalJson(plan as unknown as JsonValue, IMPORT_PLAN_LIMITS.planBytes - LF.length, IMPORT_PLAN_LIMITS.planJsonNodes);
  } catch (error) {
    if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw jsonBound(error, 'planBytes');
    throw invalidPlan('invalid');
  }
}

const digestOfFile = (body: Buffer): Digest => createHash('sha256').update(body).update(LF).digest('hex');

export function digestImportPlan(plan: ImportPlan): Digest {
  return digestOfFile(encodePlan(plan));
}

export async function readImportPlan(
  file: string,
  expectedDigest: Digest,
  providers: ImportPlanProviders,
  signal?: AbortSignal,
): Promise<Readonly<ImportPlan>> {
  const bytes = await readRegularFile(file, IMPORT_PLAN_LIMITS.planBytes, 'planBytes', (reason) => invalidPlan(reason), signal);
  if (sha256Hex(bytes) !== expectedDigest) throw invalidPlan('digest');
  if (bytes.at(-1) !== LF[0]) throw invalidPlan('noncanonical');
  // The buffer, the decoded text, the serializer's fragments and joined string, and the re-serialized buffer.
  new WorkingBudget().charge(6 * bytes.length);
  let value: JsonValue;
  try {
    value = parseCanonicalJson(bytes.subarray(0, -1), IMPORT_PLAN_LIMITS.planBytes, IMPORT_PLAN_LIMITS.planJsonNodes);
  } catch (error) {
    if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw jsonBound(error, 'planBytes');
    throw invalidPlan('noncanonical');
  }
  signal?.throwIfAborted();
  // The tree, its schema copy and a provider's copy, on top of the file bytes.
  const budget = new WorkingBudget();
  budget.charge(bytes.length + 3 * measure(value).charge);
  const frozen = deepFreeze(value);
  assertCompletePlan(frozen, providers);
  return frozen;
}

/** The bytes of a plan file and the SHA-256 of all of them, which is what `readImportPlan` checks and `plan` prints. */
export async function readImportPlanFile(file: string, signal?: AbortSignal): Promise<{ bytes: Buffer; digest: Digest }> {
  let bytes: Buffer;
  try {
    bytes = await readRegularFile(file, IMPORT_PLAN_LIMITS.planBytes, 'planBytes', (reason) => invalidPlan(reason), signal);
  } catch (error) {
    if (error instanceof ImportPlanError && error.code === 'import.bound.exceeded') throw invalidPlan('limit');
    throw error;
  }
  return { bytes, digest: sha256Hex(bytes) };
}

async function writeAll(handle: FileHandle, buffer: Buffer, signal?: AbortSignal): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    signal?.throwIfAborted();
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written, null);
    if (bytesWritten <= 0) throw invalidPlan('write-failure');
    written += bytesWritten;
  }
}

/** Creates a file that must not exist yet, readable by its owner only. */
async function createPrivate(file: string): Promise<FileHandle> {
  const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    // The umask may have narrowed the mode; make it exactly 0600.
    await handle.chmod(0o600);
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(file).catch(() => {});
    throw error;
  }
  return handle;
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The real parent directory of the output, which must not be inside the bundle. */
async function outputDirectory(outputFile: string, bundleDir: string): Promise<string> {
  let parent: string;
  let bundle: string;
  try {
    [parent, bundle] = await Promise.all([realpath(dirname(resolve(outputFile))), realpath(bundleDir)]);
  } catch {
    throw invalidPlan('write-failure');
  }
  if (parent === bundle || parent.startsWith(bundle.endsWith(sep) ? bundle : bundle + sep)) throw invalidPlan('inside-bundle');
  return parent;
}

async function publish(parent: string, name: string, chunks: readonly Buffer[], planDigest: Digest, signal?: AbortSignal): Promise<void> {
  const final = join(parent, name);
  const temporary = join(parent, `.${randomBytes(16).toString('hex')}.tmp`);
  let temporaryCreated = false;
  let reserved = false;
  let renamed = false;
  try {
    const handle = await createPrivate(temporary);
    temporaryCreated = true;
    try {
      for (const chunk of chunks) await writeAll(handle, chunk, signal);
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    // Taking the final name exclusively refuses an existing file, symlink or directory, and only that empty file of
    // ours is replaced by the rename.
    let reservation: FileHandle;
    try {
      reservation = await createPrivate(final);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EEXIST' || code === 'EISDIR') throw invalidPlan('exists');
      throw error;
    }
    reserved = true;
    await reservation.close();
    signal?.throwIfAborted();
    await rename(temporary, final);
    renamed = true;
    await syncDirectory(parent);
  } catch (error) {
    // The plan is in place: it is kept, and the operator confirms it by its digest.
    if (renamed) throw new ImportPlanError('plan-io-invalid', 'sync-unconfirmed', { planDigest });
    if (temporaryCreated) await unlink(temporary).catch(() => {});
    if (reserved) await unlink(final).catch(() => {});
    if (error instanceof ImportPlanError || signal?.aborted) throw error;
    throw invalidPlan('write-failure');
  }
}

/** Publishes a complete plan to a new private file outside the bundle directory. */
export async function writeImportPlan(
  plan: ImportPlan,
  outputFile: string,
  bundleDir: string,
  providers: ImportPlanProviders,
  signal?: AbortSignal,
): Promise<{ planDigest: Digest }> {
  signal?.throwIfAborted();
  const { charge, stringBytes, nodes } = measure(plan);
  const budget = new WorkingBudget();
  // The plan, its schema copy and a provider's copy; then the serializer's fragments, joined string and buffer.
  budget.charge(3 * charge + 4 * (stringBytes + 4 * nodes));
  assertCompletePlan(plan, providers);
  const body = encodePlan(plan);
  const planDigest = digestOfFile(body);
  const name = basename(outputFile);
  if (name === '' || name === '.' || name === '..') throw invalidPlan('write-failure');
  const parent = await outputDirectory(outputFile, bundleDir);
  await assertPlanMatchesBundle(plan, bundleDir, providers, budget, signal);
  await publish(parent, name, [body, LF], planDigest, signal);
  return { planDigest };
}

/** Refuses an output whose directory is missing or inside the bundle. */
export async function checkImportOutput(outputFile: string, bundleDir: string): Promise<void> {
  await outputDirectory(outputFile, bundleDir);
}

/** Publishes a mapping file starter the way a plan is published: a new private file outside the bundle directory. */
export async function writeImportMappingStarter(body: Buffer, outputFile: string, bundleDir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const name = basename(outputFile);
  if (name === '' || name === '.' || name === '..') throw invalidPlan('write-failure');
  const parent = await outputDirectory(outputFile, bundleDir);
  await publish(parent, name, [body], createHash('sha256').update(body).digest('hex'), signal);
}

// ---------------------------------------------------------------------------------------------
// Mapping file
// ---------------------------------------------------------------------------------------------

const invalidMapping = (reason: string, field?: string) => new ImportPlanError('mapping-invalid', reason, field ? { field } : {});

const mappingFailure = (error: unknown) =>
  error instanceof ImportBundleError && error.code === 'import.bound.exceeded' ? jsonBound(error, 'mappingBytes') : invalidMapping('json');

/** The JSON value of a mapping file within its bounds, before its schema is checked. */
export async function readMappingJson(file: string, signal?: AbortSignal): Promise<JsonValue> {
  const bytes = await readRegularFile(file, IMPORT_PLAN_LIMITS.mappingBytes, 'mappingBytes', (reason) => invalidMapping(reason), signal);
  try {
    return parseBoundedJson(bytes, IMPORT_PLAN_LIMITS.mappingBytes, IMPORT_PLAN_LIMITS.planJsonNodes);
  } catch (error) {
    throw mappingFailure(error);
  }
}

export async function readMappingFile(file: string, signal?: AbortSignal): Promise<{ mapping: Readonly<ImportMappingFile>; mappingDigest: Digest }> {
  const raw = await readMappingJson(file, signal);
  let mappingDigest: Digest;
  try {
    mappingDigest = sha256Hex(canonicalJson(raw, IMPORT_PLAN_LIMITS.mappingBytes, IMPORT_PLAN_LIMITS.planJsonNodes));
  } catch (error) {
    throw mappingFailure(error);
  }
  const result = ImportMappingFileSchema.safeParse(raw);
  if (!result.success) {
    throw invalidMapping('schema', result.error.issues[0].path.join('.'));
  }
  return { mapping: deepFreeze(result.data), mappingDigest };
}

const invalidRef = (field: string) => new ImportPlanError('mapping-ref-invalid', 'ref', { field });

/** Every bundle reference of the mapping exists and has the kind its field asks for. */
export function checkMappingRefs(mapping: ImportMappingFile, refs: ReadonlyMap<BundleRef, RefKind>): void {
  const expect = (ref: BundleRef, kind: RefKind, field: string) => {
    if (refs.get(ref) !== kind) throw invalidRef(field);
  };
  const person = (value: string | undefined, field: string) => {
    if (value !== undefined && value !== 'missing-person') expect(value as BundleRef<'person'>, 'person', field);
  };
  if (mapping.rootPage !== null) expect(mapping.rootPage, 'page', 'rootPage');
  mapping.twins?.forEach((twin, i) => {
    expect(twin.ordinary, 'page', `twins.${i}.ordinary`);
    expect(twin.portal, 'page', `twins.${i}.portal`);
  });
  mapping.people?.forEach((entry, i) => {
    expect(entry.person, 'person', `people.${i}.person`);
  });
  mapping.roles?.forEach((entry, i) => {
    expect(entry.role, 'role', `roles.${i}.role`);
  });
  person(mapping.helperAuthor, 'helperAuthor');
  person(mapping.accept?.missingAuthors, 'accept.missingAuthors');
  mapping.except?.forEach((entry, i) => {
    // Helper references are not in the bundle; a selector that matches nothing is refused as unused.
    if (entry.ref !== undefined && !entry.ref.startsWith('helper/') && !refs.has(entry.ref as BundleRef)) throw invalidRef(`except.${i}.ref`);
    // Only a revision's own text can be kept as it is.
    if (entry.action === 'original' && (entry.ref === undefined || refs.get(entry.ref as BundleRef) !== 'revision')) throw invalidRef(`except.${i}.ref`);
    if (!(EXCEPTION_WORDS as readonly string[]).includes(entry.action)) person(entry.action, `except.${i}.action`);
  });
}

export type MappingSelectorUse = Readonly<{
  /** The exceptions that decided something. */
  exceptions: ReadonlySet<MappingException>;
  /** Whether a helper page or revision is made, which is the only use of `helperAuthor`. */
  helperCreated: boolean;
}>;

/** Refuses an exception that decided nothing, and a `helperAuthor` with no helper to make. */
export function assertMappingSelectorsUsed(mapping: ImportMappingFile, used: MappingSelectorUse): void {
  const invalid = (field: string) => new ImportPlanError('decision-invalid', 'unused', { field });
  mapping.except?.forEach((entry, i) => {
    if (!used.exceptions.has(entry)) throw invalid(`except.${i}`);
  });
  if (mapping.helperAuthor !== undefined && !used.helperCreated) throw invalid('helperAuthor');
}
