// The whole-bundle check: what no single record can tell. The writer runs it
// before it seals, and every later open of a sealed bundle runs it again.
import { descriptorOf, readManifest, readRecords, throwIfAborted, verifyBundleFiles } from './bundle-files';
import type { BundleCandidateValidator } from './bundle-writer';
import { ImportBundleError, type ImportBundleErrorContext } from './errors';
import { IndexBudget, VALIDATION_INDEX_BUDGET_BYTES } from './limits';
import { validateBodyDestinations } from './link-classification';
import type { BundleManifest, Digest, ExtractionDecision, LinkRecord, RevisionRecord } from './schemas';
import { type BundleRef, STREAM_KINDS, type StreamKind } from './source-ref';
import {
  addValidationRecord,
  checkCapabilityCoverage,
  checkDiagnosticReferences,
  checkGaps,
  checkHistoryAccess,
  checkParentGraph,
  createValidationIndex,
  type DiagnosticEntry,
  finishValidationIndex,
  releasingAction,
  ValidationBudgetExceeded,
  type ValidationIndex,
  type ValidationIndexLimits,
  validationEntryCharge,
} from './validation-index';
import {
  createDecisionSummary,
  createDiagnosticSummary,
  createIssueCollector,
  createReportDiagnostics,
  createValidationIssue,
  finishValidationReport,
  type IssueCollector,
  physicalFailureReport,
  type ReportDiagnostics,
  type ReportSubject,
  VALIDATION_REPORT_LIMITS,
  type ValidationDiagnosticSummary,
  type ValidationReport,
  ValidationStop,
  type WholeValidationReport,
} from './validation-report';

export type BundleValidationInput = { kind: 'sealed'; dir: string; signal?: AbortSignal } | ({ kind: 'candidate' } & Parameters<BundleCandidateValidator>[0]);

interface Run {
  dir: string;
  manifest: Readonly<BundleManifest>;
  index: ValidationIndex;
  issues: IssueCollector;
  report: ReportDiagnostics;
  decisions: ReadonlyMap<string, ExtractionDecision['action']>;
}

async function indexRecords(run: Run): Promise<void> {
  const { dir, manifest, index, issues, report } = run;
  for (const kind of STREAM_KINDS) {
    // Links are read with their revisions.
    if (kind === 'link') continue;
    let line = 0;
    for await (const record of readRecords(dir, descriptorOf(manifest.streams, kind), index.signal)) {
      throwIfAborted(index.signal);
      line += 1;
      if (record.kind === 'diagnostic') {
        const count = report.codes.get(record.code);
        if (count === undefined) index.chargeEntry([record.code], 1);
        report.codes.set(record.code, (count ?? 0) + 1);
      }
      addValidationRecord(index, record, line, issues);
    }
  }
}

function checkIndex(run: Run): void {
  const { manifest, index, issues, decisions } = run;
  finishValidationIndex(index, issues);
  checkParentGraph(index, issues);
  for (const page of index.pages.values()) {
    const context = { ref: page.ref, field: 'currentRevision' };
    if (!index.pageRevisions.has(page.ref)) issues.add('import.validation.page_revision_missing', page.ref, 'currentRevision', context);
    const current = index.revisions.get(page.currentRevision);
    if (current?.page !== page.ref || !current.current) {
      issues.add('import.validation.current_revision_mismatch', page.ref, 'currentRevision', context);
    }
  }
  checkHistoryAccess(index, manifest.capabilities.pages.history, issues);
  checkDiagnosticReferences(index, decisions, issues);
  checkCapabilityCoverage(index, manifest, issues);
  checkGaps(index, manifest, decisions, issues);
}

const linkStrings = (link: LinkRecord): string[] => {
  const { classification, destination } = link;
  const target = classification.type === 'source' ? classification.ref : classification.type === 'external' ? classification.url : classification.diagnostic;
  return [link.ref, link.revision, link.expectedText, destination.raw, destination.query ?? '', destination.fragment ?? '', target];
};

function checkRevisionLinks(run: Run, revision: RevisionRecord, links: readonly { record: LinkRecord; line: number }[]): void {
  const { index, issues } = run;
  try {
    validateBodyDestinations(
      revision,
      links.map((link) => link.record),
    );
  } catch (error) {
    if (!(error instanceof ImportBundleError)) throw error;
    issues.add(error.code, revision.ref, 'body', error.context);
    return;
  }
  for (const { record, line } of links) {
    const { classification, location } = record;
    const ref = record.ref as BundleRef;
    if (classification.type === 'source') {
      const target = classification.ref;
      if (!index.pages.has(target) && !index.attachments.has(target) && !index.persons.has(target)) {
        issues.add('import.validation.unresolved_ref', ref, 'classification.ref', { ref, stream: 'link', line, field: 'classification.ref' });
      }
    } else if (classification.type === 'unresolved') {
      const diagnostic = index.diagnostics.get(classification.diagnostic);
      const field = 'classification.diagnostic';
      const context: ImportBundleErrorContext = { ref, diagnosticId: classification.diagnostic, field };
      if (!diagnostic) issues.add('import.validation.diagnostic_reference_missing', ref, field, context);
      else if (
        diagnostic.sourceRef !== revision.ref ||
        diagnostic.location?.start !== location.start ||
        diagnostic.location.end !== location.end ||
        diagnostic.subject !== 'link' ||
        diagnostic.disposition !== 'requires-decision' ||
        diagnostic.decisionScope !== 'target-plan'
      ) {
        issues.add('import.validation.link_diagnostic_mismatch', ref, field, { ...context, offset: location.start });
      }
    }
  }
}

/** One revision and its links at a time: neither bodies nor links pile up. */
async function checkBodies(run: Run): Promise<void> {
  const { dir, manifest, index } = run;
  const links = readRecords(dir, descriptorOf(manifest.streams, 'link'), index.signal)[Symbol.asyncIterator]();
  try {
    let next = await links.next();
    let line = 1;
    for await (const revision of readRecords(dir, descriptorOf(manifest.streams, 'revision'), index.signal)) {
      throwIfAborted(index.signal);
      // The group has its own budget, gone with it, within what the index left.
      const budget = new IndexBudget(index.limits.indexBudgetBytes - index.persistentChargedBytes);
      const group: { record: LinkRecord; line: number }[] = [];
      while (!next.done && next.value.revision === revision.ref) {
        const record = next.value;
        try {
          budget.charge(validationEntryCharge(linkStrings(record), 2));
        } catch {
          throw new ValidationBudgetExceeded();
        }
        group.push({ record, line });
        if (index.linkTargets.has(record.ref)) index.linkTargets.set(record.ref, true);
        next = await links.next();
        line += 1;
      }
      checkRevisionLinks(run, revision, group);
    }
  } finally {
    await links.return?.();
  }
}

const SUBJECT_TARGETS: Record<string, { entity: readonly StreamKind[]; selection: boolean }> = {
  'body-conversion': { entity: ['revision'], selection: false },
  link: { entity: ['revision'], selection: false },
  'history-order': { entity: ['page'], selection: false },
  'history-access': { entity: ['page'], selection: false },
  permission: { entity: ['page', 'attachment'], selection: true },
  'omitted-page-data': { entity: ['page'], selection: true },
  other: { entity: ['page', 'revision', 'attachment'], selection: true },
};

const kindOfRef = (ref: BundleRef): string => ref.slice(0, ref.indexOf('/'));

const refExists = (index: ValidationIndex, ref: BundleRef): boolean => {
  const kind = kindOfRef(ref);
  if (kind === 'link') return index.linkTargets.get(ref) === true;
  const tables: Record<string, { has(ref: string): boolean }> = {
    person: index.persons,
    role: index.roles,
    roleMembership: index.membershipRefs,
    page: index.pages,
    revision: index.revisions,
    policy: index.policyRefs,
    attachment: index.attachments,
  };
  return tables[kind]?.has(ref) ?? false;
};

function checkDiagnosticTarget(run: Run, diagnostic: DiagnosticEntry): void {
  const { index, issues } = run;
  const { id, scope, sourceRef, line } = diagnostic;
  const allowed = SUBJECT_TARGETS[diagnostic.subject];
  const object = `diagnostic:${id}`;
  if (sourceRef === undefined) {
    if (!allowed.selection) issues.add('import.validation.diagnostic_target_invalid', object, 'scope', { diagnosticId: id, field: 'scope' });
    return;
  }
  const context = { ref: sourceRef, diagnosticId: id, stream: 'diagnostic' as const, line, field: 'sourceRef' };
  if (!refExists(index, sourceRef)) issues.add('import.validation.unresolved_ref', object, 'sourceRef', context);
  else if (scope === 'entity' && !allowed.entity.includes(kindOfRef(sourceRef) as StreamKind)) {
    issues.add('import.validation.wrong_ref_kind', object, 'sourceRef', context);
  }
}

/** Every diagnostic against its target and decision, and the lists the report shows. */
function checkDiagnostics(run: Run): void {
  const { manifest, index, issues, report, decisions } = run;
  const charge = (summary: ValidationDiagnosticSummary) =>
    index.chargeEntry(
      Object.values(summary).filter((value) => typeof value === 'string'),
      summary.location ? 2 : 0,
    );
  const show = (list: ValidationDiagnosticSummary[], limit: number, diagnostic: DiagnosticEntry) => {
    if (list.length >= limit) return;
    const summary = createDiagnosticSummary(diagnostic);
    charge(summary);
    list.push(summary);
  };

  for (const diagnostic of index.diagnostics.values()) {
    throwIfAborted(index.signal);
    if (diagnostic.severity === 'warning') {
      report.warningCount += 1;
      show(report.warnings, VALIDATION_REPORT_LIMITS.warnings, diagnostic);
    }
    if (diagnostic.information !== 'none') {
      report.lossCount += 1;
      show(report.losses, VALIDATION_REPORT_LIMITS.losses, diagnostic);
    }
    if (diagnostic.disposition === 'requires-decision' && diagnostic.decisionScope === 'target-plan') {
      show(report.requiredDecisions, Number.POSITIVE_INFINITY, diagnostic);
    }
    checkDiagnosticTarget(run, diagnostic);

    if (diagnostic.disposition !== 'blocking') continue;
    const action = releasingAction(index, diagnostic);
    const context = { diagnosticId: diagnostic.id, ref: diagnostic.sourceRef };
    if (action === null) {
      issues.add('import.validation.blocking_not_releasable', `diagnostic:${diagnostic.id}`, 'disposition', { ...context, field: 'disposition' });
    } else if (!decisions.has(diagnostic.id) && action !== 'accept-ordering-conversion') {
      // A missing ordering decision is reported on the page that needs it.
      issues.add('import.validation.blocking_decision_missing', `diagnostic:${diagnostic.id}`, 'disposition', context);
    }
  }

  for (const { diagnostic: id, action } of manifest.extraction.decisions) {
    throwIfAborted(index.signal);
    const diagnostic = index.diagnostics.get(id);
    const object = `decision:${id}`;
    if (!diagnostic) {
      issues.add('import.validation.diagnostic_reference_missing', object, 'diagnostic', { diagnosticId: id, field: 'diagnostic' });
    } else if (releasingAction(index, diagnostic) !== action) {
      issues.add('import.validation.decision_target_invalid', object, 'action', { diagnosticId: id, field: 'action' });
    } else {
      report.acceptedCount += 1;
      if (report.accepted.length < VALIDATION_REPORT_LIMITS.acceptedExtractionDecisions) {
        const summary = createDecisionSummary(diagnostic, action);
        charge(summary);
        report.accepted.push(summary);
      }
    }
  }
  report.complete = true;
}

/** Also run after the issue list filled up, over the diagnostics read until then. */
function collectExtractionRequirements(run: Run): void {
  const { index, report, decisions } = run;
  for (const diagnostic of index.diagnostics.values()) {
    throwIfAborted(index.signal);
    const action = releasingAction(index, diagnostic);
    if (action === null || decisions.has(diagnostic.id)) continue;
    if (report.requirements.length >= VALIDATION_REPORT_LIMITS.extractionRequirements) {
      report.requirementsTruncated = true;
      return;
    }
    report.requirements.push({ diagnosticId: diagnostic.id, allowedActions: [action] });
  }
}

async function validateRecords(
  dir: string,
  subject: ReportSubject,
  options: Partial<ValidationIndexLimits>,
  signal?: AbortSignal,
): Promise<WholeValidationReport> {
  const { manifest } = subject;
  const report = createReportDiagnostics();
  let issues: IssueCollector | undefined;
  let run: Run | undefined;
  try {
    const index = createValidationIndex(options, signal);
    issues = createIssueCollector((...strings) => index.chargeEntry(strings));
    run = {
      dir,
      manifest,
      index,
      issues,
      report,
      decisions: new Map(manifest.extraction.decisions.map((decision) => [decision.diagnostic, decision.action])),
    };
    await indexRecords(run);
    checkIndex(run);
    await checkBodies(run);
    checkDiagnostics(run);
  } catch (error) {
    if (error instanceof ValidationBudgetExceeded) {
      // Nothing partial is returned: the bundle could not be checked.
      const limit = options.indexBudgetBytes ?? VALIDATION_INDEX_BUDGET_BYTES;
      const exceeded = createValidationIssue('import.bound.exceeded', { field: 'indexBudgetBytes', limit });
      return finishValidationReport(subject, [exceeded], false, createReportDiagnostics());
    }
    if (!(error instanceof ValidationStop)) throw error;
  }
  if (run) collectExtractionRequirements(run);
  return finishValidationReport(subject, issues?.issues ?? [], issues?.truncated ?? false, report);
}

/** A bundle error is a finding; an abort or anything unexpected is thrown, the latter without its text. */
function asFinding(error: unknown): ImportBundleError {
  if (!(error instanceof ImportBundleError)) throw new ImportBundleError('import.bundle.incomplete');
  if (error.code === 'import.bundle.aborted') throw error;
  return error;
}

/**
 * Checks a sealed bundle, or the candidate a writer is about to publish. A
 * defect gives an `invalid` report; only an abort or an internal failure throws.
 * It changes nothing in the bundle directory.
 */
export async function validateBundle(input: BundleValidationInput, options: Partial<ValidationIndexLimits> = {}): Promise<ValidationReport> {
  const { dir, signal } = input;
  throwIfAborted(signal);
  let subject: ReportSubject;
  if (input.kind === 'candidate') subject = { manifest: input.manifest, bundleDigest: input.bundleDigest };
  else {
    try {
      subject = await readManifest(dir, signal);
    } catch (error) {
      return physicalFailureReport('manifest', asFinding(error), null);
    }
  }
  try {
    await verifyBundleFiles(dir, subject.manifest, { preparing: input.kind === 'candidate', signal });
    const report = await validateRecords(dir, subject, options, signal);
    throwIfAborted(signal);
    return report;
  } catch (error) {
    // Also a file that stopped matching while the records were read.
    return physicalFailureReport('physical', asFinding(error), subject.bundleDigest);
  }
}

/** `validateBundle` as the callback of `BundleWriter.seal` and `recoverSeal`: rejects with the first issue. */
export async function validateBundleCandidate(candidate: Parameters<BundleCandidateValidator>[0]): Promise<void> {
  const report = await validateBundle({ kind: 'candidate', ...candidate });
  if (report.status === 'valid') return;
  const [first] = report.issues;
  if (!first) throw new ImportBundleError('import.bundle.incomplete');
  throw new ImportBundleError(first.code, first.context);
}
