// A compact index of a bundle and the checks that only need it. It keeps
// references, kinds, natural keys, numbers and closed values; never a body, a
// link's text, a diagnostic message or the selection.
import { throwIfAborted } from './bundle-files';
import { canonicalJson } from './canonical-json';
import { IMPORT_LIMITS, IndexBudget, indexEntryCharge, VALIDATION_INDEX_BUDGET_BYTES } from './limits';
import type { BundleManifest, ExtractionDecision, ImportDiagnostic, ImportExpectedAccess, ImportRecord } from './schemas';
import type { BundleRef, StreamKind } from './source-ref';
import { digestOfText, type IssueCollector, omittedDataKindLabel, type ValidationDiagnosticSummary } from './validation-report';

export interface ValidationIndexLimits {
  readonly indexBudgetBytes: number;
}

/** Kept back so that running out of budget can still be reported. */
const BOUND_ISSUE_RESERVE = 512;

export class ValidationBudgetExceeded extends Error {}

/** `indexEntryCharge` of the entry and its strings, plus one slot for every scalar. */
export const validationEntryCharge = (strings: readonly string[], otherScalars = 0): number => {
  let bytes = indexEntryCharge();
  for (const value of strings) bytes += indexEntryCharge(value);
  return bytes + indexEntryCharge() * otherScalars;
};

type Level = NonNullable<ImportExpectedAccess['everyone']>;

interface AccessSummary {
  coverage: 'absent' | 'partial' | 'complete';
  expected: {
    everyone: Level | null;
    anonymous: Level | null;
    linkClaimant: Level | null;
    principals: ReadonlyMap<string, Level>;
  } | null;
}

export interface PageEntry {
  ref: BundleRef<'page'>;
  line: number;
  parent: BundleRef<'page'> | null;
  parentMissing: boolean;
  creator: BundleRef<'person'> | null;
  currentRevision: BundleRef<'revision'>;
  historyAccess: 'same-as-page' | 'narrower' | 'unknown';
  orderKind: 'source-evidence' | 'accepted-conversion';
  orderDiagnostic: string | null;
}

export interface RevisionEntry {
  ref: BundleRef<'revision'>;
  line: number;
  page: BundleRef<'page'>;
  author: BundleRef<'person'> | null;
  current: boolean;
  historyGap: readonly string[];
  access: AccessSummary | null;
}

export interface PolicyEntry {
  ref: BundleRef<'policy'>;
  line: number;
  subject: BundleRef<'page' | 'attachment'>;
  access: AccessSummary;
  hasEvidence: boolean;
  evidenceDigest: string;
  bindings: readonly BundleRef<'person' | 'role'>[];
  losses: readonly string[];
}

export interface AttachmentEntry {
  ref: BundleRef<'attachment'>;
  line: number;
  page: BundleRef<'page'>;
  author: BundleRef<'person'> | null;
  size: number;
  sha256: string;
  coverage: 'absent' | 'partial' | 'complete';
  evidenceDigest: string;
}

export interface MembershipEntry {
  ref: BundleRef<'roleMembership'>;
  line: number;
  role: BundleRef<'role'>;
  person: BundleRef<'person'>;
}

export interface DiagnosticEntry extends ValidationDiagnosticSummary {
  line: number;
  information: ImportDiagnostic['information'];
  conversionKind: NonNullable<ImportDiagnostic['conversion']>['kind'] | null;
}

export class ValidationIndex {
  persistentChargedBytes = 0;
  private readonly budget: IndexBudget;

  readonly persons = new Set<string>();
  readonly roles = new Set<string>();
  readonly memberships = new Map<string, MembershipEntry>();
  readonly membershipRefs = new Set<string>();
  readonly pages = new Map<string, PageEntry>();
  readonly revisions = new Map<string, RevisionEntry>();
  readonly pageRevisions = new Map<string, RevisionEntry[]>();
  /** By subject, which is the natural key. */
  readonly policies = new Map<string, PolicyEntry>();
  readonly policyRefs = new Set<string>();
  readonly attachments = new Map<string, AttachmentEntry>();
  readonly diagnostics = new Map<string, DiagnosticEntry>();
  /** Records that have a diagnostic saying something of theirs is missing. */
  readonly missingTargets = new Set<string>();
  readonly historyAccessTargets = new Set<string>();
  /** Link refs named by a diagnostic, and those of them that exist; links are not indexed. */
  readonly linkTargets = new Map<string, boolean>();

  constructor(
    readonly limits: ValidationIndexLimits,
    readonly signal?: AbortSignal,
  ) {
    this.budget = new IndexBudget(limits.indexBudgetBytes);
    this.charge(BOUND_ISSUE_RESERVE);
  }

  charge(bytes: number): void {
    try {
      this.budget.charge(bytes);
    } catch {
      throw new ValidationBudgetExceeded();
    }
    this.persistentChargedBytes += bytes;
  }

  chargeEntry(strings: readonly string[], otherScalars = 0): void {
    this.charge(validationEntryCharge(strings, otherScalars));
  }
}

export function createValidationIndex(limits: Partial<ValidationIndexLimits> = {}, signal?: AbortSignal): ValidationIndex {
  return new ValidationIndex({ indexBudgetBytes: limits.indexBudgetBytes ?? VALIDATION_INDEX_BUDGET_BYTES }, signal);
}

function accessOf(index: ValidationIndex, coverage: AccessSummary['coverage'], expected: ImportExpectedAccess | null): AccessSummary {
  if (!expected) return { coverage, expected: null };
  const principals = new Map<string, Level>();
  for (const principal of expected.principals) {
    index.chargeEntry([principal.ref, principal.level]);
    principals.set(principal.ref, principal.level);
  }
  return {
    coverage,
    expected: { everyone: expected.everyone, anonymous: expected.anonymous, linkClaimant: expected.linkClaimant, principals },
  };
}

const chargeList = (index: ValidationIndex, values: readonly string[]): readonly string[] => {
  index.chargeEntry(values);
  return [...values];
};

const evidenceDigestOf = (evidence: readonly string[]): string => digestOfText(canonicalJson([...evidence], IMPORT_LIMITS.lineBytes).toString('utf8'));

function addDiagnostic(index: ValidationIndex, record: ImportDiagnostic, line: number, issues: IssueCollector): void {
  if (index.diagnostics.has(record.id)) {
    issues.add('import.validation.duplicate_diagnostic_id', `diagnostic:${record.id}`, 'id', { diagnosticId: record.id, line });
    return;
  }
  const sourceRef = record.sourceRef as BundleRef | undefined;
  const entry: DiagnosticEntry = {
    line,
    id: record.id,
    code: record.code,
    severity: record.severity,
    disposition: record.disposition,
    decisionScope: record.decisionScope,
    subject: record.subject,
    scope: record.scope,
    information: record.information,
    conversionKind: record.conversion?.kind ?? null,
    ...(sourceRef !== undefined && { sourceRef }),
    ...(record.location && { location: { ...record.location } }),
    ...(record.omittedDataKind !== undefined && { omittedDataKind: omittedDataKindLabel(record.omittedDataKind) }),
    ...(record.sourceLocation !== undefined && { sourceLocationDigest: digestOfText(record.sourceLocation) }),
    ...(record.conversion && { conversionPolicyDigest: digestOfText(record.conversion.policy) }),
  };
  index.chargeEntry(
    [entry.id, entry.code, entry.sourceRef ?? '', entry.omittedDataKind ?? '', entry.sourceLocationDigest ?? '', entry.conversionPolicyDigest ?? ''],
    8,
  );
  index.diagnostics.set(entry.id, entry);
  if (sourceRef === undefined) return;
  if (sourceRef.startsWith('link/') && !index.linkTargets.has(sourceRef)) {
    index.chargeEntry([sourceRef]);
    index.linkTargets.set(sourceRef, false);
  }
  if (entry.information === 'missing' && entry.subject === 'other' && !index.missingTargets.has(sourceRef)) {
    index.chargeEntry([sourceRef]);
    index.missingTargets.add(sourceRef);
  }
  if (entry.subject === 'history-access' && entry.disposition === 'requires-decision' && !index.historyAccessTargets.has(sourceRef)) {
    index.chargeEntry([sourceRef]);
    index.historyAccessTargets.add(sourceRef);
  }
}

/** Adds one record. A duplicate is reported and not stored. Links are not indexed. */
export function addValidationRecord(index: ValidationIndex, record: ImportRecord, line: number, issues: IssueCollector): void {
  const kind = record.kind;
  if (kind === 'diagnostic') return addDiagnostic(index, record, line, issues);
  if (kind === 'link') return;

  const duplicateRef = () => issues.add('import.validation.duplicate_ref', record.ref, 'ref', { ref: record.ref as BundleRef, stream: kind, line });
  const duplicateKey = (field: string) =>
    issues.add('import.validation.duplicate_natural_key', record.ref, field, { ref: record.ref as BundleRef, stream: kind, line, field });

  switch (record.kind) {
    case 'person':
    case 'role': {
      const set = record.kind === 'person' ? index.persons : index.roles;
      if (set.has(record.ref)) return duplicateRef();
      index.chargeEntry([record.ref]);
      set.add(record.ref);
      return;
    }
    case 'roleMembership': {
      const key = `${record.role}\n${record.person}`;
      if (index.memberships.has(key)) return duplicateKey('role');
      if (index.membershipRefs.has(record.ref)) return duplicateRef();
      index.chargeEntry([key, record.ref, record.ref, record.role, record.person], 1);
      const ref = record.ref as MembershipEntry['ref'];
      index.memberships.set(key, { ref, line, role: record.role, person: record.person });
      index.membershipRefs.add(record.ref);
      return;
    }
    case 'page': {
      if (index.pages.has(record.ref)) return duplicateRef();
      const orderDiagnostic = record.historyOrder.kind === 'accepted-conversion' ? record.historyOrder.diagnostic : null;
      index.chargeEntry([record.ref, record.ref, record.parent ?? '', record.creator ?? '', record.currentRevision, orderDiagnostic ?? ''], 4);
      index.pages.set(record.ref, {
        ref: record.ref,
        line,
        parent: record.parent,
        parentMissing: record.parentMissing,
        creator: record.creator,
        currentRevision: record.currentRevision,
        historyAccess: record.historyAccess,
        orderKind: record.historyOrder.kind,
        orderDiagnostic,
      });
      return;
    }
    case 'revision': {
      if (index.revisions.has(record.ref)) return duplicateRef();
      index.chargeEntry([record.ref, record.ref, record.page, record.author ?? ''], 3);
      const historical = record.historicalAccess;
      const entry: RevisionEntry = {
        ref: record.ref,
        line,
        page: record.page,
        author: record.author,
        current: record.current,
        historyGap: chargeList(index, record.historyGap ?? []),
        access: historical && accessOf(index, historical.coverage, historical.expectedAccess),
      };
      index.revisions.set(entry.ref, entry);
      let group = index.pageRevisions.get(entry.page);
      if (!group) {
        index.chargeEntry([entry.page]);
        group = [];
        index.pageRevisions.set(entry.page, group);
      }
      group.push(entry);
      return;
    }
    case 'policy': {
      if (index.policies.has(record.subject)) return duplicateKey('subject');
      if (index.policyRefs.has(record.ref)) return duplicateRef();
      const bindings = record.bindings.flatMap((binding) => (binding.principal === 'everyone' ? [] : [binding.ref]));
      const evidenceDigest = evidenceDigestOf(record.evidence);
      index.chargeEntry([record.ref, record.ref, record.subject, record.subject, evidenceDigest], 3);
      index.policies.set(record.subject, {
        ref: record.ref as PolicyEntry['ref'],
        line,
        subject: record.subject,
        access: accessOf(index, record.coverage, record.expectedAccess),
        hasEvidence: record.evidence.length > 0,
        evidenceDigest,
        bindings: chargeList(index, bindings) as PolicyEntry['bindings'],
        losses: chargeList(index, record.losses),
      });
      index.policyRefs.add(record.ref);
      return;
    }
    case 'attachment': {
      if (index.attachments.has(record.ref)) return duplicateRef();
      const evidenceDigest = evidenceDigestOf(record.accessEvidence);
      index.chargeEntry([record.ref, record.ref, record.page, record.author ?? '', record.sha256, evidenceDigest], 3);
      index.attachments.set(record.ref, {
        ref: record.ref,
        line,
        page: record.page,
        author: record.author,
        size: record.size,
        sha256: record.sha256,
        coverage: record.accessCoverage,
        evidenceDigest,
      });
    }
  }
}

interface Referrer {
  ref: BundleRef;
  line: number;
}

/** Resolves every typed reference once all records are in, so forward references are fine. */
export function finishValidationIndex(index: ValidationIndex, issues: IssueCollector): void {
  const expectRef = (stream: StreamKind, from: Referrer, field: string, target: string | null, exists: (ref: string) => boolean) => {
    if (target === null || exists(target)) return;
    issues.add('import.validation.unresolved_ref', from.ref, field, { ref: from.ref, stream, line: from.line, field });
  };
  const person = (ref: string) => index.persons.has(ref);
  const page = (ref: string) => index.pages.has(ref);
  const principal = (ref: string) => index.persons.has(ref) || index.roles.has(ref);
  const principals = (stream: StreamKind, from: Referrer, field: string, access: AccessSummary | null) => {
    for (const ref of access?.expected?.principals.keys() ?? []) expectRef(stream, from, field, ref, principal);
  };

  for (const membership of index.memberships.values()) {
    throwIfAborted(index.signal);
    expectRef('roleMembership', membership, 'role', membership.role, (ref) => index.roles.has(ref));
    expectRef('roleMembership', membership, 'person', membership.person, person);
  }
  for (const entry of index.pages.values()) {
    throwIfAborted(index.signal);
    expectRef('page', entry, 'parent', entry.parent, page);
    expectRef('page', entry, 'creator', entry.creator, person);
    expectRef('page', entry, 'currentRevision', entry.currentRevision, (ref) => index.revisions.has(ref));
  }
  for (const revision of index.revisions.values()) {
    throwIfAborted(index.signal);
    expectRef('revision', revision, 'page', revision.page, page);
    expectRef('revision', revision, 'author', revision.author, person);
    principals('revision', revision, 'historicalAccess.expectedAccess.principals.ref', revision.access);
  }
  for (const policy of index.policies.values()) {
    throwIfAborted(index.signal);
    expectRef('policy', policy, 'subject', policy.subject, (ref) => index.pages.has(ref) || index.attachments.has(ref));
    for (const ref of policy.bindings) expectRef('policy', policy, 'bindings.ref', ref, principal);
    principals('policy', policy, 'expectedAccess.principals.ref', policy.access);
  }
  for (const attachment of index.attachments.values()) {
    throwIfAborted(index.signal);
    expectRef('attachment', attachment, 'page', attachment.page, page);
    expectRef('attachment', attachment, 'author', attachment.author, person);
  }
}

export function checkParentGraph(index: ValidationIndex, issues: IssueCollector): void {
  // Each page has at most one parent, so walking up from every unvisited page finds each cycle once.
  const done = new Set<PageEntry>();
  for (const start of index.pages.values()) {
    const path = new Set<PageEntry>();
    let page: PageEntry | undefined = start;
    while (page && !done.has(page) && !path.has(page)) {
      throwIfAborted(index.signal);
      path.add(page);
      page = page.parent === null ? undefined : index.pages.get(page.parent);
    }
    if (page && path.has(page)) issues.add('import.validation.parent_cycle', page.ref, 'parent', { ref: page.ref, field: 'parent' });
    for (const visited of path) done.add(visited);
  }
  for (const page of index.pages.values()) {
    if (page.parentMissing && !index.missingTargets.has(page.ref)) {
      issues.add('import.validation.parent_missing_diagnostic', page.ref, 'parentMissing', { ref: page.ref, field: 'parentMissing' });
    }
  }
}

const canRead = (level: Level | null): boolean => level !== null && level !== 'none';
const BASE_LEVELS = ['everyone', 'anonymous', 'linkClaimant'] as const;

/** Whether the claim of `page` about its past revisions follows from the recorded access. */
function provesHistoryAccess(index: ValidationIndex, page: PageEntry): boolean {
  const revisions = index.pageRevisions.get(page.ref) ?? [];
  if (revisions.some((revision) => revision.historyGap.length > 0)) return false;
  const policy = index.policies.get(page.ref);
  const known = (access: AccessSummary | null | undefined) =>
    access?.coverage === 'complete' && access.expected !== null && BASE_LEVELS.every((base) => access.expected?.[base] !== null);
  const past = revisions.filter((revision) => !revision.current);
  if (!policy || !known(policy.access) || !past.every((revision) => known(revision.access))) return false;
  const current = policy.access.expected as NonNullable<AccessSummary['expected']>;
  const history = past.map((revision) => revision.access?.expected as NonNullable<AccessSummary['expected']>);

  // Every principal seen anywhere needs an outcome on both sides. All lists are
  // subsets of the union, so equal sizes mean equal sets.
  const universe = new Set<string>(current.principals.keys());
  for (const ref of policy.bindings) universe.add(ref);
  for (const access of history) for (const ref of access.principals.keys()) universe.add(ref);
  if (current.principals.size !== universe.size || history.some((access) => access.principals.size !== universe.size)) return false;

  let wider = false;
  let narrower = false;
  for (const access of history) {
    throwIfAborted(index.signal);
    const compare = (before: Level | null, now: Level | null) => {
      if (canRead(before) && !canRead(now)) wider = true;
      if (!canRead(before) && canRead(now)) narrower = true;
    };
    for (const base of BASE_LEVELS) compare(access[base], current[base]);
    for (const [ref, level] of access.principals) compare(level, current.principals.get(ref) as Level);
  }
  return page.historyAccess === 'same-as-page' ? !wider && !narrower : !wider && narrower;
}

export function checkHistoryAccess(index: ValidationIndex, history: BundleManifest['capabilities']['pages']['history'], issues: IssueCollector): void {
  for (const page of index.pages.values()) {
    throwIfAborted(index.signal);
    const revisions = index.pageRevisions.get(page.ref)?.length ?? 0;
    if (history !== 'available' && revisions > 1) {
      issues.add('import.validation.history_capability_mismatch', page.ref, 'ordinal', { ref: page.ref, field: 'ordinal' });
    }
    const context = { ref: page.ref, field: 'historyAccess' };
    if (page.historyAccess !== 'unknown' && (history !== 'available' || !provesHistoryAccess(index, page))) {
      issues.add('import.validation.history_access_claim_invalid', page.ref, 'historyAccess', context);
    }
    if (page.historyAccess !== 'same-as-page' && !index.historyAccessTargets.has(page.ref)) {
      issues.add('import.validation.history_access_diagnostic_missing', page.ref, 'historyAccess', context);
    }
  }
}

const lost = (diagnostic: DiagnosticEntry): boolean => diagnostic.information !== 'none';

/** The `losses`, `historyGap` and `historyOrder.diagnostic` of records, against the diagnostics they name. */
export function checkDiagnosticReferences(index: ValidationIndex, decisions: ReadonlyMap<string, ExtractionDecision['action']>, issues: IssueCollector): void {
  const resolve = (ref: BundleRef, field: string, id: string, matches: (diagnostic: DiagnosticEntry) => boolean): boolean => {
    const diagnostic = index.diagnostics.get(id);
    const context = { ref, diagnosticId: id, field };
    if (!diagnostic) issues.add('import.validation.diagnostic_reference_missing', ref, field, context);
    else if (!matches(diagnostic)) issues.add('import.validation.diagnostic_reference_mismatch', ref, field, context);
    else return true;
    return false;
  };

  for (const revision of index.revisions.values()) {
    throwIfAborted(index.signal);
    for (const id of revision.historyGap) {
      resolve(
        revision.ref,
        'historyGap',
        id,
        (d) => d.sourceRef === revision.ref && d.scope === 'entity' && d.subject === 'other' && d.information === 'missing' && d.disposition !== 'info',
      );
    }
  }
  for (const page of index.pages.values()) {
    throwIfAborted(index.signal);
    const id = page.orderDiagnostic;
    if (id === null) continue;
    const shaped = resolve(
      page.ref,
      'historyOrder.diagnostic',
      id,
      (d) =>
        d.subject === 'history-order' &&
        d.scope === 'entity' &&
        d.sourceRef === page.ref &&
        d.information === 'transformed' &&
        d.conversionKind === 'static' &&
        d.disposition === 'blocking' &&
        d.decisionScope === 'extraction-loss',
    );
    if (shaped && decisions.get(id) !== 'accept-ordering-conversion') {
      issues.add('import.validation.history_order_decision_missing', page.ref, 'historyOrder.diagnostic', {
        ref: page.ref,
        diagnosticId: id,
        field: 'historyOrder.diagnostic',
      });
    }
  }
  for (const policy of index.policies.values()) {
    throwIfAborted(index.signal);
    for (const id of policy.losses) {
      resolve(policy.ref, 'losses', id, (d) => d.subject === 'permission' && d.sourceRef === policy.subject && lost(d));
    }
  }
}

/** Policies against attachments, blobs, and the coverage the bundle declares. */
export function checkCapabilityCoverage(index: ValidationIndex, manifest: Readonly<BundleManifest>, issues: IssueCollector): void {
  for (const ref of index.pages.keys()) {
    if (!index.policies.has(ref)) issues.add('import.validation.policy_missing', ref, 'subject', { ref: ref as BundleRef, field: 'subject' });
  }
  const blobs = new Map(manifest.blobs.map((blob) => [blob.sha256, blob.size]));
  const referenced = new Set<string>();
  for (const attachment of index.attachments.values()) {
    throwIfAborted(index.signal);
    const { ref, sha256 } = attachment;
    const policy = index.policies.get(ref);
    if (!policy) issues.add('import.validation.policy_missing', ref, 'subject', { ref, field: 'subject' });
    else {
      const differs = (field: string) => issues.add('import.validation.attachment_access_mismatch', ref, field, { ref, field });
      if (policy.access.coverage !== attachment.coverage) differs('accessCoverage');
      if (policy.evidenceDigest !== attachment.evidenceDigest) differs('accessEvidence');
    }
    const size = blobs.get(sha256);
    if (size !== attachment.size) {
      const field = size === undefined ? 'sha256' : 'size';
      issues.add('import.validation.attachment_blob_mismatch', ref, field, { ref, sha256, field });
    }
    referenced.add(sha256);
  }
  for (const sha256 of blobs.keys()) {
    if (!referenced.has(sha256)) issues.add('import.validation.unreferenced_blob', `blob:${sha256}`, 'sha256', { sha256 });
  }

  const { capabilities } = manifest;
  const namespaces = [
    { field: 'pages.permissions', declared: capabilities.pages.permissions, prefix: 'page/' },
    { field: 'attachments.permissions', declared: capabilities.attachments.permissions, prefix: 'attachment/' },
  ] as const;
  for (const { field, declared, prefix } of namespaces) {
    const object = `capability:${field}`;
    let loss: DiagnosticEntry | undefined;
    for (const diagnostic of index.diagnostics.values()) {
      if (diagnostic.subject !== 'permission' || !lost(diagnostic)) continue;
      if (diagnostic.scope === 'entity' && !diagnostic.sourceRef?.startsWith(prefix)) continue;
      loss = diagnostic;
      break;
    }
    for (const policy of index.policies.values()) {
      throwIfAborted(index.signal);
      if (!policy.subject.startsWith(prefix)) continue;
      const { coverage, expected } = policy.access;
      const full = coverage === 'complete' && policy.hasEvidence && expected !== null && BASE_LEVELS.every((base) => expected[base] !== null);
      if (declared === 'complete' && !full) {
        issues.add('import.validation.coverage_contradiction', policy.ref, 'coverage', { ref: policy.ref, field: 'coverage' });
      }
      if (declared === 'absent' && coverage === 'complete') {
        issues.add('import.validation.coverage_contradiction', object, field, { ref: policy.ref, field });
      }
    }
    if (declared === 'complete' && loss) issues.add('import.validation.coverage_contradiction', object, field, { ref: loss.sourceRef, field });
    if (declared !== 'complete' && !loss) issues.add('import.validation.coverage_loss_missing', object, field, { field });
  }
  for (const policy of index.policies.values()) {
    if (policy.access.coverage !== 'complete' && policy.losses.length === 0) {
      issues.add('import.validation.coverage_loss_missing', policy.ref, 'losses', { ref: policy.ref, field: 'losses' });
    }
  }
  if (capabilities.pages.history === 'available') {
    for (const diagnostic of index.diagnostics.values()) {
      if (diagnostic.scope !== 'selection' || !lost(diagnostic)) continue;
      if (diagnostic.subject !== 'history-access' && diagnostic.subject !== 'history-order') continue;
      issues.add('import.validation.coverage_contradiction', 'capability:pages.history', 'pages.history', { field: 'pages.history' });
    }
  }
}

/** Which extraction decision may release a diagnostic, if any. */
export function releasingAction(index: ValidationIndex, diagnostic: DiagnosticEntry): ExtractionDecision['action'] | null {
  const { disposition, decisionScope, subject, scope, information, conversionKind, sourceRef } = diagnostic;
  if (disposition !== 'blocking' || decisionScope !== 'extraction-loss' || !lost(diagnostic)) return null;
  if (subject === 'history-order') {
    const page = sourceRef === undefined ? undefined : index.pages.get(sourceRef);
    const fits = scope === 'entity' && information === 'transformed' && conversionKind === 'static' && page?.orderDiagnostic === diagnostic.id;
    return fits ? 'accept-ordering-conversion' : null;
  }
  if (subject !== 'other') return null;
  if (scope === 'selection') return information === 'missing' ? 'exclude-from-selection' : null;
  const exists = sourceRef !== undefined && (index.pages.has(sourceRef) || index.revisions.has(sourceRef) || index.attachments.has(sourceRef));
  return exists && conversionKind !== null && conversionKind !== 'preserved' ? 'accept-conversion-loss' : null;
}

/** The gap list of the manifest, and the diagnostics that missing people and an inexact snapshot require. */
export function checkGaps(
  index: ValidationIndex,
  manifest: Readonly<BundleManifest>,
  decisions: ReadonlyMap<string, ExtractionDecision['action']>,
  issues: IssueCollector,
): void {
  const missingPerson = (ref: BundleRef, field: string) => {
    if (!index.missingTargets.has(ref)) issues.add('import.validation.missing_record_diagnostic', ref, field, { ref, field });
  };
  for (const page of index.pages.values()) if (page.creator === null) missingPerson(page.ref, 'creator');
  for (const revision of index.revisions.values()) if (revision.author === null) missingPerson(revision.ref, 'author');
  for (const attachment of index.attachments.values()) if (attachment.author === null) missingPerson(attachment.ref, 'author');

  const { snapshot, gaps } = manifest.extraction.consistency;
  let limitation = false;
  for (const id of gaps) {
    throwIfAborted(index.signal);
    const diagnostic = index.diagnostics.get(id);
    const context = { diagnosticId: id, field: 'gaps' };
    if (!diagnostic) {
      issues.add('import.validation.diagnostic_reference_missing', `gap:${id}`, 'gaps', context);
      continue;
    }
    const action = releasingAction(index, diagnostic);
    const accepted = action !== null && decisions.get(id) === action;
    const declared = diagnostic.disposition === 'requires-decision' && diagnostic.decisionScope === 'target-plan' && diagnostic.severity === 'warning';
    if (diagnostic.scope !== 'selection' || !lost(diagnostic) || !(accepted || declared)) {
      issues.add('import.validation.diagnostic_reference_mismatch', `gap:${id}`, 'gaps', context);
    } else if (declared && diagnostic.information === 'missing' && diagnostic.subject === 'other') {
      limitation = true;
    }
  }
  if (snapshot !== 'point-in-time' && !limitation) {
    issues.add('import.validation.snapshot_diagnostic_missing', 'capability:consistency', 'gaps', { field: 'gaps' });
  }
}
