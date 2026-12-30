/**
 * The diagnostic file of `import prepare --report-out`: a closed list of fields, every string of which is a fixed word, a
 * word a source declared, or the name or version of a `@crowi/` package. Nothing of the source, the arguments or the
 * instance goes in. It loads no model.
 */
import {
  createImportTrialCollector,
  ImportBundleError,
  type ImportTrialCollector,
  type ImportTrialObservations,
  inspectImporter,
  STREAM_KINDS,
  type StreamKind,
  type ValidationReport,
} from '@crowi/import-contract';

import { isKnownImportCode } from './import-cli-text';

/** As `outcome` of the command. */
type TrialOutcome = 'done' | 'failed' | 'invalid' | 'interrupted';

type Version = string | null;

export interface ImportTrialReport {
  format: 'crowi-import-trial-report';
  version: 1;
  crowi: string | null;
  cli: string;
  node: number;
  os: 'linux' | 'darwin' | 'win32' | 'other';
  plugin: { name: string; version: Version } | null;
  source: { kind: string; adapter: { name: string; version: Version } } | null;
  mode: 'new' | 'resume' | 'recover-seal';
  outcome: TrialOutcome;
  code: string;
  stage: ImportTrialObservations['stage'];
  failureStream: StreamKind | null;
  stages: ImportTrialObservations['stages'];
  phases: ImportTrialObservations['phases'];
  lastPhase: ImportTrialObservations['lastPhase'];
  lastRequest: string | null;
  records: Record<StreamKind, number>;
  blobs: number;
  bundle: { counts: Record<StreamKind, number>; blobCount: number } | null;
  capabilities: Extract<ValidationReport, { capabilities: object }>['capabilities'] | null;
  checkDiagnostics: ImportTrialObservations['checkDiagnostics'];
  diagnostics: ImportTrialObservations['diagnostics'];
  validationIssues: { code: string; count: number }[];
  validationIssuesTruncated: boolean;
  requests: ImportTrialObservations['requests'];
  shapes: ImportTrialObservations['shapes'];
  conversions: ImportTrialObservations['conversions'];
  invalidEvents: number;
  crash: ImportTrialObservations['crash'];
}

export type ImportTrialEnd = { outcome: TrialOutcome; code: string };

export type ImportTrialSnapshot = (end: ImportTrialEnd) => {
  report: ImportTrialReport;
  /** The name of a plugin outside `@crowi/`, which is shown to the operator only. */
  hiddenPlugin: string | null;
  unlisted: ReturnType<ImportTrialCollector['unlisted']>;
};

export interface ImportTrial {
  collector: ImportTrialCollector;
  plugin(plugin: { name: string; version?: string; importer?: unknown }): void;
  candidate(report: ValidationReport): void;
  failure(error: unknown): void;
}

const CLI_CODES = new Set(['import.cli.done', 'import.cli.failed', 'import.cli.invalid_input', 'import.cli.interrupted']);
const PACKAGE_TEXT = /^[@A-Za-z0-9._/+-]{1,128}$/;
const PUBLISHED_SCOPE = '@crowi/';
const OTHER = 'other';

const knownCode = (code: string): string => (isKnownImportCode(code) || CLI_CODES.has(code) ? code : OTHER);

const packageText = (value: unknown): string => (typeof value === 'string' && PACKAGE_TEXT.test(value) ? value : OTHER);

const versionText = (value: unknown): Version => (value === undefined || value === null ? null : packageText(value));

function crowiVersion(): string | null {
  try {
    // `package.json` sits outside `rootDir`, so it cannot be imported.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return packageText((require('../../../package.json') as { version?: unknown }).version);
  } catch {
    return null;
  }
}

const osName = (): ImportTrialReport['os'] =>
  process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32' ? process.platform : OTHER;

function capabilitiesOf(report: ValidationReport): ImportTrialReport['capabilities'] {
  const capabilities = report.capabilities;
  if (!capabilities) return null;
  const { pages, attachments, consistency, checkpoint } = capabilities;
  return {
    pages: { permissions: pages.permissions, history: pages.history },
    attachments: { permissions: attachments.permissions },
    consistency: { snapshot: consistency.snapshot },
    checkpoint,
  };
}

function bundleOf(report: ValidationReport): ImportTrialReport['bundle'] {
  const { counts, blobCount } = report;
  if (!counts || blobCount === null) return null;
  return { counts: Object.fromEntries(STREAM_KINDS.map((kind) => [kind, counts[kind]])) as Record<StreamKind, number>, blobCount };
}

function issuesOf(report: ValidationReport): ImportTrialReport['validationIssues'] {
  const counts = new Map<string, number>();
  for (const issue of report.issues) {
    const code = knownCode(issue.code);
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([code, count]) => ({ code, count }));
}

/** The collector of one `prepare`, and the function that makes the file from what it holds when the command has ended. */
export function createImportTrial(mode: ImportTrialReport['mode'], register: (snapshot: ImportTrialSnapshot) => undefined): ImportTrial {
  const collector = createImportTrialCollector();
  let plugin: ImportTrialReport['plugin'] = null;
  let source: ImportTrialReport['source'] = null;
  let hiddenPlugin: string | null = null;
  let candidate: ValidationReport | null = null;
  let failureStream: StreamKind | null = null;

  register(({ outcome, code }) => {
    const observed = collector.snapshot();
    const report: ImportTrialReport = {
      format: 'crowi-import-trial-report',
      version: 1,
      crowi: crowiVersion(),
      // The CLI puts its own version here.
      cli: OTHER,
      node: Number.parseInt(process.versions.node, 10),
      os: osName(),
      plugin,
      source,
      mode,
      outcome,
      code: knownCode(code),
      stage: observed.stage,
      failureStream,
      stages: observed.stages,
      phases: observed.phases,
      lastPhase: observed.lastPhase,
      lastRequest: observed.lastRequest,
      records: observed.records,
      blobs: observed.blobs,
      bundle: candidate && bundleOf(candidate),
      capabilities: candidate && capabilitiesOf(candidate),
      checkDiagnostics: observed.checkDiagnostics,
      diagnostics: observed.diagnostics,
      validationIssues: candidate ? issuesOf(candidate) : [],
      validationIssuesTruncated: candidate?.issuesTruncated ?? false,
      requests: observed.requests,
      shapes: observed.shapes,
      conversions: observed.conversions,
      invalidEvents: observed.invalidEvents,
      crash: observed.crash,
    };
    return { report, hiddenPlugin, unlisted: collector.unlisted() };
  });

  return {
    collector,
    plugin({ name, version, importer }) {
      const published = name.startsWith(PUBLISHED_SCOPE);
      if (published) collector.allowDeclarations();
      else hiddenPlugin = name;
      plugin = published ? { name: packageText(name), version: versionText(version) } : { name: OTHER, version: null };
      try {
        const { sourceKind, adapter } = inspectImporter(importer);
        source = published
          ? { kind: packageText(sourceKind), adapter: { name: packageText(adapter.name), version: versionText(adapter.version) } }
          : { kind: OTHER, adapter: { name: OTHER, version: null } };
      } catch {
        // A descriptor that cannot be read is refused by the extraction itself.
      }
    },
    candidate(report) {
      candidate = report;
    },
    failure(error) {
      const stream = error instanceof ImportBundleError ? error.context.stream : undefined;
      failureStream = stream !== undefined && STREAM_KINDS.includes(stream) ? stream : null;
    },
  };
}
