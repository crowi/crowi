/**
 * The source side of `crowi-admin import`: `sources`, `prepare` and `check`. It reads the runner project's plugins, runs
 * the import SDK and the validator, and returns a DTO and fixed ja / en text. It opens no database, storage or config,
 * calls no plugin hook and writes nothing but the bundle directory the SDK writes.
 *
 * Nothing it returns carries a message or cause of an error, the message or source location of a diagnostic, the input
 * locator or a credential. The CLI loads this module lazily from the runner's installed `@crowi/api`.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import {
  type BundleCandidateValidator,
  type ExtractionDecision,
  IMPORT_LIMITS,
  ImportBundleError,
  type ImportPreparationOptions,
  inspectImporter,
  type JsonValue,
  parseBoundedJson,
  prepareImport,
  type SealedBundle,
  type ValidationDiagnosticSummary,
  type ValidationReport,
  validateBundle,
} from '@crowi/import-contract';
import { resolvePlugins } from '@crowi/runner';

import {
  bundleLines,
  describeCode,
  type ImportTextLanguage,
  isKnownImportCode,
  nextForCheck,
  nextForCode,
  nextForRecoverSeal,
  nextText,
  text,
} from './import-cli-text';
import { createImportTrial, type ImportTrialSnapshot } from './import-trial-report';
import type { ProtectedValidationReport } from './plan-types';

export type ImportSourceCommand = { json: boolean; lang: ImportTextLanguage } & (
  | { action: 'sources' }
  | {
      action: 'prepare';
      mode: 'new' | 'resume';
      source: string;
      dir: string;
      inputKind: 'api' | 'archive' | 'directory';
      input: string;
      selectionFile?: string;
      decisionsFile?: string;
      credentialsFile?: string;
    }
  | { action: 'prepare'; mode: 'recover-seal'; dir: string }
  | { action: 'check'; dir: string }
);

export type ImportSourceContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  progress: (stage: string, completed: number) => undefined;
  credentials?: (name: string) => Promise<string | undefined>;
  /** Given for `prepare --report-out`: takes the function that makes the diagnostic file. */
  trial?: (snapshot: ImportTrialSnapshot) => undefined;
};

type Outcome = 'done' | 'failed' | 'invalid' | 'interrupted';

export type ImportSourceOutput = {
  version: 1;
  command: 'sources' | 'prepare' | 'check';
  outcome: Outcome;
  code: string;
  report: object | null;
  restartAllowed: false;
  nextAction: null;
};

export type ImportSourceResult = { output: ImportSourceOutput; humanText: string };

type CheckReport = ProtectedValidationReport &
  Readonly<{ extractionRequirements: ValidationReport['extractionRequirements']; extractionRequirementsTruncated: boolean }>;

const CREDENTIAL_LIMITS = { bytes: 1024 * 1024, nodes: 128, keys: 32, keyBytes: 1024, valueBytes: 64 * 1024 } as const;

/** Parses the bytes of `--credentials`: a flat object of named strings, within its limits. */
export function parseCredentials(bytes: Uint8Array): Record<string, string> {
  const invalid = () => new Error('Invalid credentials.');
  const value = parseBoundedJson(bytes, CREDENTIAL_LIMITS.bytes, CREDENTIAL_LIMITS.nodes);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value);
  if (entries.length > CREDENTIAL_LIMITS.keys) throw invalid();
  let total = 0;
  for (const [name, secret] of entries) {
    const nameBytes = Buffer.byteLength(name, 'utf8');
    if (nameBytes === 0 || nameBytes > CREDENTIAL_LIMITS.keyBytes || typeof secret !== 'string') throw invalid();
    total += Buffer.byteLength(secret, 'utf8');
    if (total > CREDENTIAL_LIMITS.valueBytes) throw invalid();
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** A `--selection` / `--decisions` file that cannot be used; its path, text and the system's message are not kept. */
class InputFileError extends Error {
  constructor(readonly code: string) {
    super('Invalid input file.');
  }
}

async function readJsonFile(file: string, maxBytes: number, maxNodes: number): Promise<JsonValue> {
  let bytes: Buffer;
  try {
    // Non-blocking so that a pipe is refused instead of waited for.
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw new InputFileError(INVALID_INPUT);
      if (stats.size > maxBytes) throw new ImportBundleError('import.bound.exceeded', { limit: maxBytes });
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxBytes) throw new ImportBundleError('import.bound.exceeded', { limit: maxBytes });
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof InputFileError) throw error;
    throw new InputFileError(error instanceof ImportBundleError ? error.code : INVALID_INPUT);
  }
  try {
    return parseBoundedJson(bytes, maxBytes, maxNodes);
  } catch (error) {
    throw new InputFileError(error instanceof ImportBundleError ? error.code : INVALID_INPUT);
  }
}

// --- classification -----------------------------------------------------------

const FAILED_CODES = new Set<string>([
  'import.bundle.io',
  'import.bundle.incomplete',
  'import.bundle.state',
  'import.bundle.seal_uncertain',
  'import.source.changed',
  'import.source.read_failed',
  'import.source.access_denied',
  'import.source.invalid_response',
]);

export function outcomeOfCode(code: string): Exclude<Outcome, 'done'> {
  if (code === 'import.bundle.aborted') return 'interrupted';
  if (FAILED_CODES.has(code) || !isKnownImportCode(code)) return 'failed';
  return 'invalid';
}

/** One issue that means a failure decides for the whole report. */
export function outcomeOfReport(report: { issues: readonly { code: string }[] }): 'failed' | 'invalid' {
  return report.issues.length > 0 && report.issues.every(({ code }) => outcomeOfCode(code) === 'invalid') ? 'invalid' : 'failed';
}

/** The final error of the SDK decides unless it is the first finding of the candidate's report. */
export function outcomeOfPrepareFailure(code: string, candidate: ValidationReport | null): Exclude<Outcome, 'done'> {
  if (code === 'import.bundle.aborted') return 'interrupted';
  const first = candidate?.status === 'invalid' ? (candidate.issues[0]?.code ?? 'import.bundle.incomplete') : undefined;
  return candidate && first === code ? outcomeOfReport(candidate) : outcomeOfCode(code);
}

// --- report ---------------------------------------------------------------------

/** The diagnostic fields that are identifiers, closed values and digests. */
function projectSummary(source: ValidationDiagnosticSummary): ValidationDiagnosticSummary {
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
    ...(location !== undefined && { location: { start: location.start, end: location.end, unit: location.unit } }),
    ...(omittedDataKind !== undefined && { omittedDataKind }),
    ...(sourceLocationDigest !== undefined && { sourceLocationDigest }),
    ...(conversionPolicyDigest !== undefined && { conversionPolicyDigest }),
  };
}

// `projectValidationReport` of `plan-report.ts`, which cannot be imported here: it loads the models. A unit test holds
// the two equal.
function projectValidationReport(report: ValidationReport): ProtectedValidationReport {
  return {
    status: report.status,
    phase: report.phase,
    issues: report.issues.map(({ code, context }) => {
      const { stream, line, field, limit, ref, diagnosticId } = context;
      return {
        code,
        context: {
          ...(stream !== undefined && { stream }),
          ...(line !== undefined && { line }),
          ...(field !== undefined && { field }),
          ...(limit !== undefined && { limit }),
          ...(ref !== undefined && { ref }),
          ...(diagnosticId !== undefined && { diagnosticId }),
        },
      };
    }),
    issueCount: report.issueCount,
    issuesTruncated: report.issuesTruncated,
    diagnosticCountsComplete: report.diagnosticCountsComplete,
    diagnosticCountsByCode: report.diagnosticCountsByCode.map(({ code, count }) => ({ code, count })),
    warnings: report.warnings.map(projectSummary),
    warningCount: report.warningCount,
    warningsTruncated: report.warningsTruncated,
    losses: report.losses.map(projectSummary),
    lossCount: report.lossCount,
    lossesTruncated: report.lossesTruncated,
    requiredDecisions: report.requiredDecisions.map(projectSummary),
    requiredDecisionCount: report.requiredDecisionCount,
    acceptedExtractionDecisions: report.acceptedExtractionDecisions.map((decision) => ({ ...projectSummary(decision), action: decision.action })),
    acceptedExtractionDecisionCount: report.acceptedExtractionDecisionCount,
    acceptedExtractionDecisionsTruncated: report.acceptedExtractionDecisionsTruncated,
    bundleDigest: report.bundleDigest,
    capabilities: report.capabilities,
    counts: report.counts,
    blobCount: report.blobCount,
  };
}

/** `projectValidationReport` with the extraction requirements. */
export function projectCheckReport(report: ValidationReport): CheckReport {
  return {
    ...projectValidationReport(report),
    extractionRequirements: report.extractionRequirements.map(({ diagnosticId, allowedActions }) => ({
      diagnosticId,
      allowedActions: [...allowedActions],
    })),
    extractionRequirementsTruncated: report.extractionRequirementsTruncated,
  };
}

// --- text -----------------------------------------------------------------------

type Lang = ImportTextLanguage;

const render = (action: ImportSourceCommand['action'], lines: readonly string[]): string => [`crowi-admin: import ${action}`, ...lines].join('\n');

const nextLine = (lang: Lang, next: string): string => `${text(lang, 'Next', '次に行うこと')}: ${next}`;

function requirementLines(lang: Lang, report: Pick<CheckReport, 'extractionRequirements' | 'extractionRequirementsTruncated'>): string[] {
  if (report.extractionRequirements.length === 0) return [];
  return [
    text(lang, 'Decisions needed to extract again:', '取得し直すために決めること:'),
    ...report.extractionRequirements.map(({ diagnosticId, allowedActions }) => `  ${diagnosticId}: ${allowedActions.join(', ')}`),
    ...(report.extractionRequirementsTruncated ? [text(lang, '  (more are left out)', '  (ほかは省略)')] : []),
  ];
}

// --- commands -------------------------------------------------------------------

const output = (command: ImportSourceCommand['action'], outcome: Outcome, code: string, report: object | null): ImportSourceOutput => ({
  version: 1,
  command,
  outcome,
  code,
  report,
  restartAllowed: false,
  nextAction: null,
});

const DONE = 'import.cli.done';
const FAILED = 'import.cli.failed';
const INVALID_INPUT = 'import.cli.invalid_input';
const ABORTED = 'import.bundle.aborted';

/** A failure that has no report: the code, what it means and what to do. */
function failure(command: ImportSourceCommand, code: string, outcome: Exclude<Outcome, 'done'>, next?: string, meaning?: string): ImportSourceResult {
  const { action, lang } = command;
  const description =
    meaning ??
    describeCode(code, lang) ??
    (code === INVALID_INPUT ? text(lang, 'The input is not valid.', '指定が不正です。') : text(lang, 'The command failed.', 'コマンドは失敗しました。'));
  const step =
    next ??
    (outcome === 'interrupted'
      ? nextText(action === 'prepare' ? 'interruptedPrepare' : 'interrupted', lang)
      : nextText((action === 'check' ? nextForCheck : nextForCode)(code), lang));
  return { output: output(action, outcome, code, null), humanText: render(action, [description, `code: ${code}`, nextLine(lang, step)]) };
}

async function runSources(command: ImportSourceCommand, context: ImportSourceContext): Promise<ImportSourceResult> {
  const { lang } = command;
  const { plugins } = await resolvePlugins(context.cwd);
  if (context.signal.aborted) return failure(command, ABORTED, 'interrupted');
  const sources = plugins
    .filter((plugin) => plugin.importer !== undefined)
    .map((plugin) => {
      const { sourceKind, adapter, inputs, contractVersions, compatible } = inspectImporter(plugin.importer);
      return { name: plugin.name, sourceKind, adapter, inputs, contractVersions, compatible };
    });
  const lines = sources.map(
    (source) =>
      `${source.name} (${source.sourceKind}) input-kind: ${source.inputs.join(', ')}; contract: ${source.contractVersions.join(', ')}` +
      (source.compatible ? '' : text(lang, ' — not supported by this Crowi', ' — このバージョンの Crowi は対応していません')),
  );
  if (lines.length === 0) {
    lines.push(
      text(lang, 'No configured plugin offers an import source.', '設定した plugin に取り込み元はありません。'),
      nextLine(
        lang,
        text(
          lang,
          'Add a source plugin to crowi.config.json and package.json of this project.',
          'この project の crowi.config.json と package.json に取り込み元の plugin を足してください。',
        ),
      ),
    );
  }
  return { output: output('sources', 'done', DONE, { sources }), humanText: render('sources', lines) };
}

type PrepareCommand = Extract<ImportSourceCommand, { action: 'prepare' }>;

async function runPrepare(command: PrepareCommand, context: ImportSourceContext): Promise<ImportSourceResult> {
  const { lang } = command;
  const { signal } = context;
  const dir = path.resolve(context.cwd, command.dir);
  const trial = context.trial && createImportTrial(command.mode, context.trial);
  let candidateReport: ValidationReport | null = null;
  const checkDiagnostics: { id: string; code: string; disposition: string }[] = [];

  const validateCandidate: BundleCandidateValidator = async (candidate) => {
    context.progress('validate', 0);
    const report = await validateBundle({ kind: 'candidate', ...candidate });
    candidateReport = report;
    trial?.candidate(report);
    if (report.status === 'valid') return;
    const [first] = report.issues;
    if (!first) throw new ImportBundleError('import.bundle.incomplete');
    throw new ImportBundleError(first.code, first.context);
  };

  let options: ImportPreparationOptions;
  if (command.mode === 'recover-seal') {
    options = { mode: 'recover-seal', dir, signal, validateCandidate, ...(trial && { trial: trial.collector }) };
  } else {
    const selection = command.selectionFile
      ? await readJsonFile(path.resolve(context.cwd, command.selectionFile), IMPORT_LIMITS.selectionBytes, IMPORT_LIMITS.jsonNodes)
      : undefined;
    const decisions = command.decisionsFile
      ? await readJsonFile(path.resolve(context.cwd, command.decisionsFile), IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes)
      : undefined;
    context.progress('load-plugins', 0);
    const { plugins } = await resolvePlugins(context.cwd);
    const plugin = plugins.find((candidate) => candidate.name === command.source);
    if (plugin) trial?.plugin(plugin);
    const importer = plugin?.importer;
    if (importer === undefined) return failure(command, INVALID_INPUT, 'invalid', nextText('unknownSource', lang));
    context.progress('check-source', 0);
    options = {
      mode: command.mode,
      dir,
      signal,
      validateCandidate,
      importer,
      // An API endpoint is not a path.
      input: { kind: command.inputKind, locator: command.inputKind === 'api' ? command.input : path.resolve(context.cwd, command.input) },
      ...(selection !== undefined && { selection }),
      ...(decisions !== undefined && { decisions: decisions as unknown as ExtractionDecision[] }),
      credentials: context.credentials ?? (async () => undefined),
      onCheck: (result) => {
        for (const { id, code, disposition } of result.diagnostics) checkDiagnostics.push({ id, code, disposition });
        context.progress('read', 0);
        return undefined;
      },
      onProgress: (progress) => context.progress(progress.checkpoint ? 'read-saved' : 'read', progress.records),
      ...(trial && { trial: trial.collector }),
    };
  }

  let sealed: SealedBundle;
  try {
    sealed = await prepareImport(options);
  } catch (error) {
    const code = error instanceof ImportBundleError ? error.code : FAILED;
    trial?.failure(error);
    return prepareFailure(command, code, candidateReport, checkDiagnostics);
  }

  // The SDK publishes only what the candidate validator accepted, so its report is there.
  const candidate = candidateReport as ValidationReport | null;
  if (!candidate || candidate.status !== 'valid') return failure(command, FAILED, 'failed');
  const report = projectCheckReport(candidate);
  const summary = {
    bundleDigest: sealed.bundleDigest,
    counts: report.counts,
    blobCount: report.blobCount,
    capabilities: report.capabilities,
    diagnosticCountsByCode: report.diagnosticCountsByCode,
    diagnosticCountsComplete: report.diagnosticCountsComplete,
  };
  const humanText = render('prepare', [
    text(lang, 'Created the import data (bundle).', '取り込みデータ (bundle) を作りました。'),
    `bundleDigest: ${sealed.bundleDigest}`,
    ...bundleLines(lang, report, 'prepare'),
    nextLine(
      lang,
      text(
        lang,
        'Check it any time with `crowi-admin import check <the --out directory>`. Keep the directory readable by operators only.',
        '`crowi-admin import check <--out の directory>` でいつでも検査できます。directory は運用者だけが読めるようにしておいてください。',
      ),
    ),
  ]);
  return { output: output('prepare', 'done', DONE, summary), humanText };
}

function prepareFailure(
  command: PrepareCommand,
  code: string,
  candidate: ValidationReport | null,
  checkDiagnostics: readonly { id: string; code: string; disposition: string }[],
): ImportSourceResult {
  const { lang } = command;
  const outcome = outcomeOfPrepareFailure(code, candidate);
  const validation = candidate ? projectCheckReport(candidate) : null;
  const requirements = {
    extractionRequirements: validation?.extractionRequirements ?? [],
    extractionRequirementsTruncated: validation?.extractionRequirementsTruncated ?? false,
  };
  const report = {
    failure: { diagnosticId: 'core:prepare-failed', code },
    checkDiagnostics,
    validation: validation && withoutRequirements(validation),
    ...requirements,
  };
  const next =
    outcome === 'interrupted'
      ? nextText('interruptedPrepare', lang)
      : requirements.extractionRequirements.length > 0
        ? nextText('decisions', lang)
        : command.mode === 'recover-seal'
          ? nextText(nextForRecoverSeal(code), lang)
          : // A refusal of the descriptor, the input kind or the decisions comes before the source is checked.
            code === 'import.bundle.invalid_schema' && !candidate && checkDiagnostics.length === 0
            ? nextText('incompatible', lang)
            : // Without a candidate no bundle was checked, so there is nothing for the codes to point at.
              nextText(!candidate && nextForCode(code) === 'bundleContent' ? 'incomplete' : nextForCode(code), lang);
  const humanText = render('prepare', [
    describeCode(code, lang) ?? text(lang, 'The extraction failed.', '取得に失敗しました。'),
    `code: ${code}`,
    ...checkDiagnostics.map((diagnostic) => `  ${diagnostic.code} (${diagnostic.disposition})`),
    ...(validation ? [...bundleLines(lang, validation, null), ...requirementLines(lang, validation)] : []),
    nextLine(lang, next),
  ]);
  return { output: output('prepare', outcome, code, report), humanText };
}

function withoutRequirements(report: CheckReport): ProtectedValidationReport {
  const { extractionRequirements: _requirements, extractionRequirementsTruncated: _truncated, ...validation } = report;
  return validation;
}

async function runCheck(command: Extract<ImportSourceCommand, { action: 'check' }>, context: ImportSourceContext): Promise<ImportSourceResult> {
  const { lang } = command;
  context.progress('validate', 0);
  let result: ValidationReport;
  try {
    result = await validateBundle({ kind: 'sealed', dir: path.resolve(context.cwd, command.dir), signal: context.signal });
  } catch (error) {
    const code = error instanceof ImportBundleError ? error.code : FAILED;
    return failure(command, code, outcomeOfCode(code));
  }
  const report = projectCheckReport(result);
  const outcome = report.status === 'valid' ? 'done' : outcomeOfReport(report);
  const deciding = report.issues.find((issue) => outcomeOfCode(issue.code) === outcome) ?? report.issues[0];
  const code = outcome === 'done' ? DONE : (deciding?.code ?? FAILED);
  const humanText = render('check', [
    report.status === 'valid'
      ? text(lang, 'The import data (bundle) has no problems.', '取り込みデータ (bundle) に問題はありません。')
      : text(lang, 'The bundle is not valid.', 'bundle は検査に通りません。'),
    ...(outcome === 'done' ? [] : [`code: ${code}`]),
    ...(report.bundleDigest ? [`bundleDigest: ${report.bundleDigest}`] : []),
    ...bundleLines(lang, report, report.status === 'valid' ? 'check' : null),
    ...requirementLines(lang, report),
    ...(outcome === 'done' ? [] : [nextLine(lang, nextText(report.extractionRequirements.length > 0 ? 'decisions' : nextForCheck(code), lang))]),
  ]);
  return { output: output('check', outcome, code, report), humanText };
}

/** One command. It does not throw: every failure is a result with a fixed code. */
export async function executeImportSource(command: ImportSourceCommand, context: ImportSourceContext): Promise<ImportSourceResult> {
  try {
    switch (command.action) {
      case 'sources':
        return await runSources(command, context);
      case 'prepare':
        return await runPrepare(command, context);
      case 'check':
        return await runCheck(command, context);
    }
  } catch (error) {
    if (context.signal.aborted) return failure(command, ABORTED, 'interrupted');
    const { action, lang } = command;
    if (error instanceof InputFileError) {
      const meaning = text(lang, 'The --selection or --decisions file cannot be used.', '--selection か --decisions の file を使えません。');
      return failure(command, error.code, 'invalid', nextText('inputFile', lang), meaning);
    }
    if (error instanceof ImportBundleError) {
      // `sources` reads nothing but the descriptors of the plugins.
      if (action !== 'sources') return failure(command, error.code, outcomeOfCode(error.code));
      const meaning = text(lang, 'A source plugin does not describe its source correctly.', '取り込み元の plugin の宣言が正しくありません。');
      return failure(command, error.code, outcomeOfCode(error.code), nextText('descriptor', lang), meaning);
    }
    // A configuration or plugin error: its message can hold anything.
    return failure(command, FAILED, 'failed', nextText(action === 'sources' ? 'sources' : 'internal', lang));
  }
}
