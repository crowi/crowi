// The result of a whole-bundle validation. It carries identifiers, closed values
// and digests only: no message, reason, body, address or other free text.
import { descriptorOf } from './bundle-files';
import { sha256Hex } from './canonical-json';
import { ImportBundleError, type ImportBundleErrorCode, type ImportBundleErrorContext } from './errors';
import type {
  BodyLocation,
  BundleManifest,
  CheckpointSupport,
  Coverage,
  DiagnosticId,
  Digest,
  ExtractionDecision,
  HistoryCoverage,
  SnapshotConsistency,
} from './schemas';
import { type BundleRef, STREAM_KINDS, type StreamKind } from './source-ref';

export interface ValidationIssue {
  code: ImportBundleErrorCode;
  /** The fixed text of the code. */
  message: string;
  context: ImportBundleErrorContext;
}

export interface ValidationDiagnosticSummary {
  id: DiagnosticId;
  code: string;
  severity: 'info' | 'warning' | 'blocking';
  disposition: 'info' | 'requires-decision' | 'blocking';
  decisionScope: 'extraction-loss' | 'target-plan' | 'none';
  subject: string;
  scope: 'entity' | 'selection';
  sourceRef?: BundleRef;
  location?: BodyLocation;
  /** A safe type label, or `sha256:<hex>`. */
  omittedDataKind?: string;
  sourceLocationDigest?: Digest;
  conversionPolicyDigest?: Digest;
}

export interface ValidationDecisionSummary extends ValidationDiagnosticSummary {
  action: ExtractionDecision['action'];
}

export interface ReportedCapabilities {
  pages: { permissions: Coverage; history: HistoryCoverage };
  attachments: { permissions: Coverage };
  consistency: { snapshot: SnapshotConsistency };
  checkpoint: CheckpointSupport;
}

export interface ValidationReportCommon {
  status: 'valid' | 'invalid';
  issues: readonly ValidationIssue[];
  issueCount: number;
  issuesTruncated: boolean;
  diagnosticCountsComplete: boolean;
  diagnosticCountsByCode: readonly { code: string; count: number }[];
  warnings: readonly ValidationDiagnosticSummary[];
  warningCount: number;
  warningsTruncated: boolean;
  losses: readonly ValidationDiagnosticSummary[];
  lossCount: number;
  lossesTruncated: boolean;
  /** Every diagnostic the target plan has to decide, never truncated. */
  requiredDecisions: readonly ValidationDiagnosticSummary[];
  requiredDecisionCount: number;
  acceptedExtractionDecisions: readonly ValidationDecisionSummary[];
  acceptedExtractionDecisionCount: number;
  acceptedExtractionDecisionsTruncated: boolean;
  /** Diagnostics a new extraction can release with a decision the manifest does not hold yet. */
  extractionRequirements: readonly ExtractionRequirement[];
  extractionRequirementsTruncated: boolean;
}

export interface ExtractionRequirement {
  diagnosticId: DiagnosticId;
  allowedActions: readonly ExtractionDecision['action'][];
}

export interface PhysicalFailureReport extends ValidationReportCommon {
  phase: 'manifest' | 'physical';
  status: 'invalid';
  issues: readonly [ValidationIssue];
  issueCount: 1;
  issuesTruncated: false;
  diagnosticCountsComplete: false;
  diagnosticCountsByCode: readonly [];
  warnings: readonly [];
  warningCount: 0;
  warningsTruncated: false;
  losses: readonly [];
  lossCount: 0;
  lossesTruncated: false;
  requiredDecisions: readonly [];
  requiredDecisionCount: 0;
  acceptedExtractionDecisions: readonly [];
  acceptedExtractionDecisionCount: 0;
  acceptedExtractionDecisionsTruncated: false;
  extractionRequirements: readonly [];
  extractionRequirementsTruncated: false;
  bundleDigest: Digest | null;
  capabilities: null;
  counts: null;
  blobCount: null;
}

export interface WholeValidationReport extends ValidationReportCommon {
  phase: 'whole';
  bundleDigest: Digest;
  capabilities: ReportedCapabilities;
  counts: Readonly<Record<StreamKind, number>>;
  blobCount: number;
}

export type ValidationReport = PhysicalFailureReport | WholeValidationReport;

export const VALIDATION_REPORT_LIMITS = Object.freeze({
  issues: 200,
  warnings: 200,
  losses: 200,
  acceptedExtractionDecisions: 200,
  extractionRequirements: 200,
} as const);

export function createValidationIssue(code: ImportBundleErrorCode, context: ImportBundleErrorContext = {}): ValidationIssue {
  const present = Object.fromEntries(Object.entries(context).filter(([, value]) => value !== undefined)) as ImportBundleErrorContext;
  return { code, message: new ImportBundleError(code).message, context: present };
}

/** Thrown once the issue list is full; the rest of the validation is not run. */
export class ValidationStop extends Error {}

export interface IssueCollector {
  readonly issues: ValidationIssue[];
  readonly truncated: boolean;
  /** One issue per `object` and `field`: a later rule about the same one is the same defect. */
  add(code: ImportBundleErrorCode, object: string, field: string, context?: ImportBundleErrorContext): void;
}

export function createIssueCollector(charge: (...strings: string[]) => void): IssueCollector {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  let truncated = false;
  return {
    issues,
    get truncated() {
      return truncated;
    },
    add(code, object, field, context = {}) {
      const key = `${object}\0${field}`;
      if (seen.has(key)) return;
      const issue = createValidationIssue(code, context);
      charge(key, ...Object.values(issue.context).map(String));
      seen.add(key);
      issues.push(issue);
      if (issues.length >= VALIDATION_REPORT_LIMITS.issues) {
        truncated = true;
        throw new ValidationStop();
      }
    },
  };
}

const KIND_LABEL = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export const digestOfText = (text: string): Digest => sha256Hex(Buffer.from(text, 'utf8'));

export const omittedDataKindLabel = (kind: string): string => (KIND_LABEL.test(kind) ? kind : `sha256:${digestOfText(kind)}`);

/** `source` may hold more than a summary (the index entry does): only these fields are copied. */
export function createDiagnosticSummary(source: ValidationDiagnosticSummary): ValidationDiagnosticSummary {
  const { id, code, severity, disposition, decisionScope, subject, scope, sourceRef, location } = source;
  const { omittedDataKind, sourceLocationDigest, conversionPolicyDigest } = source;
  return {
    id,
    code,
    severity,
    disposition,
    decisionScope,
    subject,
    scope,
    ...(sourceRef !== undefined && { sourceRef }),
    ...(location !== undefined && { location: { ...location } }),
    ...(omittedDataKind !== undefined && { omittedDataKind }),
    ...(sourceLocationDigest !== undefined && { sourceLocationDigest }),
    ...(conversionPolicyDigest !== undefined && { conversionPolicyDigest }),
  };
}

export function createDecisionSummary(source: ValidationDiagnosticSummary, action: ExtractionDecision['action']): ValidationDecisionSummary {
  return { ...createDiagnosticSummary(source), action };
}

export function projectCapabilities(capabilities: BundleManifest['capabilities']): ReportedCapabilities {
  return {
    pages: { permissions: capabilities.pages.permissions, history: capabilities.pages.history },
    attachments: { permissions: capabilities.attachments.permissions },
    consistency: { snapshot: capabilities.consistency.snapshot },
    checkpoint: capabilities.checkpoint,
  };
}

export interface ReportDiagnostics {
  readonly codes: Map<string, number>;
  readonly warnings: ValidationDiagnosticSummary[];
  readonly losses: ValidationDiagnosticSummary[];
  readonly requiredDecisions: ValidationDiagnosticSummary[];
  readonly accepted: ValidationDecisionSummary[];
  readonly requirements: ExtractionRequirement[];
  requirementsTruncated: boolean;
  warningCount: number;
  lossCount: number;
  acceptedCount: number;
  /** Set once every diagnostic and decision has been looked at. */
  complete: boolean;
}

export const createReportDiagnostics = (): ReportDiagnostics => ({
  codes: new Map(),
  warnings: [],
  losses: [],
  requiredDecisions: [],
  accepted: [],
  requirements: [],
  requirementsTruncated: false,
  warningCount: 0,
  lossCount: 0,
  acceptedCount: 0,
  complete: false,
});

export interface ReportSubject {
  manifest: Readonly<BundleManifest>;
  bundleDigest: Digest;
}

export function finishValidationReport(
  subject: ReportSubject,
  issues: readonly ValidationIssue[],
  issuesTruncated: boolean,
  diagnostics: ReportDiagnostics,
): WholeValidationReport {
  const { manifest, bundleDigest } = subject;
  return {
    phase: 'whole',
    status: issues.length === 0 ? 'valid' : 'invalid',
    issues,
    issueCount: issues.length,
    issuesTruncated,
    diagnosticCountsComplete: diagnostics.complete && !issuesTruncated,
    diagnosticCountsByCode: [...diagnostics.codes].sort(([a], [b]) => (a < b ? -1 : 1)).map(([code, count]) => ({ code, count })),
    warnings: diagnostics.warnings,
    warningCount: diagnostics.warningCount,
    warningsTruncated: diagnostics.warningCount > diagnostics.warnings.length,
    losses: diagnostics.losses,
    lossCount: diagnostics.lossCount,
    lossesTruncated: diagnostics.lossCount > diagnostics.losses.length,
    requiredDecisions: diagnostics.requiredDecisions,
    requiredDecisionCount: diagnostics.requiredDecisions.length,
    acceptedExtractionDecisions: diagnostics.accepted,
    acceptedExtractionDecisionCount: diagnostics.acceptedCount,
    acceptedExtractionDecisionsTruncated: diagnostics.acceptedCount > diagnostics.accepted.length,
    extractionRequirements: diagnostics.requirements,
    extractionRequirementsTruncated: diagnostics.requirementsTruncated,
    bundleDigest,
    capabilities: projectCapabilities(manifest.capabilities),
    counts: Object.fromEntries(STREAM_KINDS.map((kind) => [kind, descriptorOf(manifest.streams, kind).count])) as Record<StreamKind, number>,
    blobCount: manifest.blobs.length,
  };
}

export function physicalFailureReport(phase: 'manifest' | 'physical', error: ImportBundleError, bundleDigest: Digest | null): PhysicalFailureReport {
  return {
    phase,
    status: 'invalid',
    issues: [createValidationIssue(error.code, error.context)],
    issueCount: 1,
    issuesTruncated: false,
    diagnosticCountsComplete: false,
    diagnosticCountsByCode: [],
    warnings: [],
    warningCount: 0,
    warningsTruncated: false,
    losses: [],
    lossCount: 0,
    lossesTruncated: false,
    requiredDecisions: [],
    requiredDecisionCount: 0,
    acceptedExtractionDecisions: [],
    acceptedExtractionDecisionCount: 0,
    acceptedExtractionDecisionsTruncated: false,
    extractionRequirements: [],
    extractionRequirementsTruncated: false,
    bundleDigest,
    capabilities: null,
    counts: null,
    blobCount: null,
  };
}
