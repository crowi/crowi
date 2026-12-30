/**
 * `crowi-admin import plan`: it plans a sealed bundle against the running wiki without changing it, or writes a mapping
 * file whose every needed field is `"?"`. The target is reached through a port the caller opens, and nothing printed or
 * returned holds a path, a credential or a message of an error.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UserPublicStatus } from '@crowi/api-contract';
import { ImportBundleError, type JsonValue, readManifest, readRecords, STREAM_KINDS, validateBundle } from '@crowi/import-contract';
import type { ImportAccessTargetReader } from 'src/repository/import-access-target-repository';
import type { ImportPlanTargetReader } from 'src/repository/import-plan-target-repository';
import {
  type FixedText,
  formatImportPlanScreen,
  importMappingHelp,
  MAPPING_FIELDS,
  type MappingField,
  type PlanLanguage,
  type StewardCandidate,
} from './import-cli-plan-text';
import { outcomeOfCode, outcomeOfReport } from './import-cli-source';
import { ACCESS_KINDS } from './plan-access-mapping';
import { compareUtf8 } from './plan-allocation';
import { checkImportOutput, ImportPlanError, readMappingFile, readMappingJson, writeImportMappingStarter, writeImportPlan } from './plan-file';
import { projectValidationReport } from './plan-report';
import type { ImportPlanProviders, ImportPlanReport, PlanIssue, PlanResult } from './plan-types';
import { planImportTarget } from './target-plan';

export type ImportPlanCommand = { action: 'plan'; json: boolean; lang: PlanLanguage; dir: string } & (
  | { mappingFile: string; outFile: string }
  | { mappingFile?: string; starterFile: string }
);

export type ImportPlanContext = {
  cwd: string;
  signal: AbortSignal;
  progress: (stage: string, completed: number) => undefined;
};

type Outcome = 'done' | 'failed' | 'invalid' | 'decisions-needed' | 'interrupted';

export type ImportPlanOutput = {
  version: 1;
  command: 'plan';
  outcome: Outcome;
  code: string;
  report: object | null;
  restartAllowed: false;
  nextAction: null;
};

export type ImportPlanExecutionResult = { output: ImportPlanOutput; humanText: string };

/** The wiki as one opened, read-only connection. */
export type ImportPlanConnection = {
  target: ImportPlanTargetReader;
  providers: ImportPlanProviders;
  access: ImportAccessTargetReader;
  close(): Promise<void>;
};

export type ImportPlanPorts = { connect(): Promise<ImportPlanConnection> };

// --- build identity ---------------------------------------------------------

async function javascriptFiles(dir: string, relative = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(path.join(dir, relative), { withFileTypes: true })) {
    const name = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await javascriptFiles(dir, name)));
    else if (entry.name.endsWith('.js')) files.push(name);
  }
  return files;
}

/** `<version>+<hash>`, where the hash covers every built `.js` of the packages a plan is computed by. */
export async function computeImportBuildVersion(
  input: Readonly<{ version: string; dirs: readonly Readonly<{ name: string; dir: string }>[] }>,
): Promise<string> {
  const hash = createHash('sha256');
  try {
    for (const { name, dir } of [...input.dirs].sort((a, b) => compareUtf8(a.name, b.name))) {
      const files = (await javascriptFiles(dir)).sort(compareUtf8);
      if (files.length === 0) throw new Error('no built files');
      for (const file of files) {
        const content = createHash('sha256')
          .update(await readFile(path.join(dir, file)))
          .digest('hex');
        hash.update(`${name}\0${file}\0${content}\n`);
      }
    }
  } catch {
    throw new ImportPlanError('target-not-ready', 'build');
  }
  return `${input.version}+${hash.digest('hex').slice(0, 16)}`;
}

// --- classification ---------------------------------------------------------

const INVALID_CODES: ReadonlySet<string> = new Set([
  'mapping-invalid',
  'mapping-bundle-mismatch',
  'mapping-ref-invalid',
  'decision-invalid',
  'prefix-invalid',
  'role-name-invalid',
  'mapped-person-unusable',
  'mapped-role-unusable',
]);
const DECISION_CODES: ReadonlySet<string> = new Set([
  'decision-missing',
  'author-missing',
  'helper-author-missing',
  'empty-body-decision',
  'link-decision-missing',
  'source-address-visible',
  'target-origin-missing',
]);

const isInvalid = (issue: Pick<PlanIssue, 'code' | 'reason'>): boolean =>
  INVALID_CODES.has(issue.code) || (issue.code === 'plan-io-invalid' && (issue.reason === 'exists' || issue.reason === 'inside-bundle'));

const isDecision = (issue: Pick<PlanIssue, 'code' | 'reason' | 'decisionKind'>): boolean =>
  issue.decisionKind !== undefined || (DECISION_CODES.has(issue.code) && !(issue.code === 'decision-missing' && issue.reason === 'unclassified'));

/** The first of the rows that applies to a report that did not become a plan. */
export function classifyImportPlanReport(report: Pick<ImportPlanReport, 'state' | 'issues'>): 'invalid' | 'failed' | 'decisions-needed' {
  if (report.issues.some(isInvalid)) return 'invalid';
  if (report.state !== 'decisions-missing' || report.issues.length === 0) return 'failed';
  return report.issues.every(isDecision) ? 'decisions-needed' : 'failed';
}

/** The code of the first issue of the kind that decided the outcome, which need not be the first issue. */
export function decidingImportPlanCode(outcome: ReturnType<typeof classifyImportPlanReport>, issues: ImportPlanReport['issues']): string {
  if (outcome === 'decisions-needed') return NEEDS_DECISIONS;
  const decides = outcome === 'invalid' ? isInvalid : (issue: PlanIssue) => !isDecision(issue);
  return (issues.find(decides) ?? issues[0])?.code ?? FAILED;
}

// --- results ----------------------------------------------------------------

const DONE = 'import.cli.done';
const FAILED = 'import.cli.failed';
const NEEDS_DECISIONS = 'import.cli.decisions_needed';
const ABORTED = 'import.bundle.aborted';

const output = (outcome: Outcome, code: string, report: object | null): ImportPlanOutput => ({
  version: 1,
  command: 'plan',
  outcome,
  code,
  report,
  restartAllowed: false,
  nextAction: null,
});

const fixed = (en: string, ja: string): FixedText => ({ en, ja });

const failure = (
  lang: PlanLanguage,
  outcome: Outcome,
  code: string,
  description: FixedText,
  next: FixedText,
  report: object | null = null,
): ImportPlanExecutionResult => ({
  output: output(outcome, code, report),
  humanText: formatImportPlanScreen({ kind: 'failure', description, code, next }, lang),
});

const AGAIN = fixed('Run the command again.', 'コマンドをもう一度実行してください。');
const FIX_MAPPING = fixed('fix <mapping file> and run the same command again.', '<対応付けファイル> を直して、同じコマンドをもう一度実行してください。');
const ADD_MISSING = fixed(
  'run with `--write-mapping <new file> --mapping <this file>` to get a file with the missing fields added.',
  '`--write-mapping <新しい file> --mapping <今の file>` で足りない項目を書き足したひな形を作れます。',
);
const CHECK_BUNDLE = fixed('check the <bundle> with `crowi-admin import check`.', '<bundle> を `crowi-admin import check` で確かめてください。');
const CHECK_TARGET = fixed(
  'fix the problem of the wiki named above and run the same command again.',
  '上の移行先の問題を直して、同じコマンドをもう一度実行してください。',
);

const CHECK_OUTPUT = fixed(
  'check that the directory of the output file exists and can be written to, then run the command again.',
  '出力先の directory があり、書き込めることを確かめてから、コマンドをもう一度実行してください。',
);

/** What an error of connecting or initializing tells the operator, by its fixed reason. */
export const TARGET_REASONS: Record<string, FixedText> = {
  'read-failure': fixed(
    'check MONGO_URI, SECRET_TOKEN and CROWI_ENCRYPTION_KEY in .env.',
    '`.env` の MONGO_URI・SECRET_TOKEN・CROWI_ENCRYPTION_KEY を確かめてください。',
  ),
  activation: fixed('update the wiki and finish `migrate`.', 'wiki の更新と `migrate` を完了してください。'),
  identity: fixed('update the wiki and finish `migrate`.', 'wiki の更新と `migrate` を完了してください。'),
  'auth-registry': fixed('check crowi.config.json and the plugins.', 'crowi.config.json と plugin を確かめてください。'),
  'not-primary': fixed(
    'check readPreference and directConnection in the database URI: reads must go to the primary.',
    '接続先の URI の readPreference と directConnection を確かめてください (primary から読む必要があります)。',
  ),
  build: fixed('rebuild or reinstall @crowi/api and its contracts.', '@crowi/api と contract の build か install をやり直してください。'),
  storage: fixed('check the storage driver and its plugin in crowi.config.json.', 'crowi.config.json の storage の driver と plugin を確かめてください。'),
  search: fixed('check the search driver and its plugin in crowi.config.json.', 'crowi.config.json の search の driver と plugin を確かめてください。'),
};

/** A thrown failure, classified by its code and reason only. */
function failureOfError(error: unknown, lang: PlanLanguage, signal: AbortSignal, starter: boolean): ImportPlanExecutionResult {
  if (error instanceof ImportPlanError && error.code === 'plan-io-invalid' && error.reason === 'sync-unconfirmed') {
    const digest = error.context.planDigest ?? '';
    const description = starter
      ? fixed(
          `The mapping file is left in place, but saving it could not be confirmed. Compare the SHA-256. SHA-256 ${digest}`,
          `対応付けファイルは残っていますが、保存を確認できませんでした。SHA-256 を照合してください。SHA-256 ${digest}`,
        )
      : fixed(
          `The plan file is left in place, but saving it could not be confirmed. Compare the SHA-256. SHA-256 ${digest}`,
          `計画の file は残っていますが、保存を確認できませんでした。SHA-256 を照合してください。SHA-256 ${digest}`,
        );
    const next = starter
      ? fixed(
          'check the file before using it; to make it again, remove it and run the command again.',
          'file の中身を確かめてから使ってください。作り直すときは、その file を消してコマンドをもう一度実行してください。',
        )
      : AGAIN;
    return failure(lang, 'failed', error.code, description, next, { sha256: digest });
  }
  if (signal.aborted) {
    return failure(lang, 'interrupted', ABORTED, fixed('Interrupted. No file was written.', '中断しました。file は作っていません。'), AGAIN);
  }
  if (error instanceof ImportPlanError) {
    if (error.code === 'mapping-invalid') {
      return failure(lang, 'invalid', error.code, fixed('The mapping file cannot be used.', '対応付けファイルを使えません。'), FIX_MAPPING);
    }
    if (error.code === 'plan-io-invalid' && (error.reason === 'exists' || error.reason === 'inside-bundle')) {
      const description =
        error.reason === 'exists'
          ? fixed('The output file already exists.', '出力先の file が既にあります。')
          : fixed('The output file must be outside the <bundle>.', '出力先は <bundle> の外に指定してください。');
      return failure(lang, 'invalid', error.code, description, fixed('choose another output file.', '別の出力先を指定してください。'));
    }
    if (error.code === 'target-not-ready') {
      return failure(
        lang,
        'failed',
        error.code,
        fixed('The wiki could not be read.', '移行先の wiki を読めませんでした。'),
        TARGET_REASONS[error.reason] ?? CHECK_TARGET,
      );
    }
    const next = error.code === 'plan-io-invalid' && error.reason === 'write-failure' ? CHECK_OUTPUT : AGAIN;
    return failure(lang, 'failed', error.code, fixed('The plan could not be made or saved.', '計画を作れないか、保存できませんでした。'), next);
  }
  if (error instanceof ImportBundleError) {
    const outcome = outcomeOfCode(error.code);
    return failure(lang, outcome, error.code, fixed('The <bundle> could not be read.', '<bundle> を読めませんでした。'), CHECK_BUNDLE);
  }
  return failure(lang, 'failed', FAILED, fixed('The command failed.', 'コマンドは失敗しました。'), AGAIN);
}

/**
 * Whether only `"stop"` entries of `except` hold the plan back: a starter adds nothing for those, so the mapping file
 * itself has to change.
 */
function onlyStopped(report: Pick<ImportPlanReport, 'issues' | 'access'>): boolean {
  const accepts = report.issues.filter((issue) => issue.decisionKind !== undefined);
  return accepts.length > 0 && accepts.every((issue) => issue.reason === 'stopped') && !report.access?.pending.length;
}

function reportResult(lang: PlanLanguage, outcome: Outcome, code: string, report: ImportPlanReport, next: FixedText | null): ImportPlanExecutionResult {
  return { output: output(outcome, code, report), humanText: formatImportPlanScreen({ kind: 'report', report, next }, lang) };
}

function bundleInvalid(result: Extract<PlanResult, { kind: 'bundle-invalid' }>, lang: PlanLanguage): ImportPlanExecutionResult {
  const { validation } = result;
  const outcome = outcomeOfReport(validation);
  const deciding = validation.issues.find((issue) => outcomeOfCode(issue.code) === outcome) ?? validation.issues[0];
  return {
    output: output(outcome, deciding?.code ?? FAILED, validation),
    humanText: formatImportPlanScreen({ kind: 'report', report: validation, next: CHECK_BUNDLE }, lang),
  };
}

// --- the mapping file as written --------------------------------------------

const UNFILLED = '?';
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The fields that still hold `"?"`, outside `_help`. An array of values is named as a whole. */
export function unfilledFields(mapping: unknown): string[] {
  const found: string[] = [];
  const walk = (value: unknown, field: string) => {
    if (value === UNFILLED) found.push(field);
    else if (Array.isArray(value)) {
      if (value.includes(UNFILLED)) found.push(field);
      else value.forEach((item, i) => walk(item, `${field}.${i}`));
    } else if (isObject(value)) {
      for (const [key, item] of Object.entries(value)) if (field !== '' || key !== '_help') walk(item, field === '' ? key : `${field}.${key}`);
    }
  };
  walk(mapping, '');
  return found;
}

/** The values these objects hold are decisions of their own; any other value is one decision as a whole. */
const CONTAINERS: ReadonlySet<string> = new Set(['', 'access', 'accept']);

/**
 * The values the operator already wrote: every `"?"` and `_help` is left out. A decision that holds a `"?"` anywhere is
 * not made yet: leaving out only that part would turn it into another decision.
 */
function filledValues(mapping: unknown): Json {
  const decided = (value: unknown) => value !== UNFILLED && unfilledFields(value).length === 0;
  const strip = (value: unknown, field: string): unknown => {
    if (Array.isArray(value)) return value.includes(UNFILLED) ? undefined : value.filter(decided);
    if (!CONTAINERS.has(field) || !isObject(value)) return decided(value) ? value : undefined;
    const entries = Object.entries(value).map(([key, item]) => [key, strip(item, field === '' ? key : `${field}.${key}`)] as const);
    return Object.fromEntries(entries.filter(([, item]) => item !== undefined));
  };
  const rest = { ...(isObject(mapping) ? mapping : {}) };
  delete rest._help;
  return strip(rest, '') as Json;
}

const helpOf = (mapping: unknown, field: string): string[] => {
  const help = isObject(mapping) && isObject(mapping._help) ? mapping._help[field] : undefined;
  return Array.isArray(help) && help.every((line) => typeof line === 'string') ? help : [];
};

// --- the starter ------------------------------------------------------------

/** What each discovered field is filled with while the planner is asked again; none of it reaches the file. */
const PLACEHOLDERS: Partial<Record<MappingField, JsonValue>> = {
  'accept.missingAuthors': 'missing-person',
  'accept.conversionLosses': 'accept',
  'accept.omittedData': 'accept',
  'accept.unresolvedLinks': 'text',
  'accept.lostFragments': 'drop',
  'accept.emptyBodies': 'note',
  'accept.missingParents': 'root',
  'accept.sourceAddresses': 'keep',
  'accept.refusedFiles': 'leave-out',
  'access.unknownPages': {},
  'access.publicPages': {},
  'access.differentFiles': 'narrow-page',
  'access.differentHistory': 'current-only',
  'access.cannotExpress': 'narrow-page',
};
const PLACEHOLDER_ORIGIN = 'https://import-placeholder.invalid';
const DISCOVERY_CALLS = 6;
const TOTAL_CALLS = 7;

function fieldOfIssue(issue: PlanIssue): MappingField | null {
  if (issue.reason === 'stopped') return null;
  if (issue.decisionKind !== undefined) return `accept.${issue.decisionKind}`;
  if (issue.code === 'empty-body-decision') return 'accept.emptyBodies';
  if (issue.code === 'target-origin-missing') return 'targetOrigins';
  const kind = ACCESS_KINDS.find((candidate) => candidate === issue.field);
  return issue.code === 'decision-missing' && kind ? `access.${kind}` : null;
}

function setField(mapping: Json, field: MappingField, value: unknown): void {
  const [head, key] = field.split('.') as [string, string | undefined];
  if (key === undefined) mapping[head] = value;
  else mapping[head] = { ...(mapping[head] as Json | undefined), [key]: value };
}

function fieldValue(mapping: Json, field: MappingField): unknown {
  const [head, key] = field.split('.') as [string, string | undefined];
  if (key === undefined) return mapping[head];
  return isObject(mapping[head]) ? (mapping[head] as Json)[key] : undefined;
}

async function stewardCandidates(access: ImportAccessTargetReader, signal: AbortSignal): Promise<StewardCandidate[]> {
  const roles: { roleId: string; name: string; membership: string }[] = [];
  for await (const role of access.readAccessRoles()) {
    signal.throwIfAborted();
    roles.push(role);
  }
  let active = 0;
  const members = new Map<string, number>();
  for await (const actor of access.readAccessActors()) {
    signal.throwIfAborted();
    if (actor.status !== UserPublicStatus.ACTIVE) continue;
    active += 1;
    for (const roleId of actor.roleIds) members.set(roleId, (members.get(roleId) ?? 0) + 1);
  }
  const shown = (name: string) => (name.includes('@') ? '' : name.replace(/\p{Cc}/gu, ' '));
  const explicit = roles.flatMap((role): StewardCandidate[] => {
    const count = members.get(role.roleId) ?? 0;
    return role.membership === 'explicit' && count > 0 ? [{ id: role.roleId, name: shown(role.name), members: count, everyone: false }] : [];
  });
  const everyone = roles.find((role) => role.membership === 'implicit-all');
  return [...explicit, ...(everyone && active > 0 ? [{ id: everyone.roleId, name: shown(everyone.name), members: active, everyone: true }] : [])];
}

/** What no `"?"` can settle: the issues whose field was not just added to the file. */
function unsettled(issues: readonly PlanIssue[], added: ReadonlySet<MappingField>): PlanIssue[] {
  return issues.filter((issue) => {
    const field = fieldOfIssue(issue);
    return !(field !== null && added.has(field));
  });
}

const issueLine = (issue: PlanIssue): string =>
  `  ${issue.code}: ${[issue.field ?? issue.reason ?? '', ...issue.refs].filter((part) => part !== '').join(' ')}`;

type StarterInput = Readonly<{
  bundleDir: string;
  starterFile: string;
  /** The values a previous file already holds. */
  carried: Json;
  lang: PlanLanguage;
  connection: ImportPlanConnection;
  signal: AbortSignal;
  progress: ImportPlanContext['progress'];
  /** The file the planner reads, in a directory only the owner can read. */
  trialFile: string;
  onWritten: () => void;
}>;

/** Asks the planner with placeholders until it asks for nothing new, then writes every field it asked for as `"?"`. */
async function buildImportMappingStarter(input: StarterInput): Promise<ImportPlanExecutionResult> {
  const { bundleDir, carried, lang, connection, signal } = input;
  const { target, providers } = connection;

  const validation = await validateBundle({ kind: 'sealed', dir: bundleDir, signal });
  if (validation.status !== 'valid' || validation.phase !== 'whole') {
    return bundleInvalid({ kind: 'bundle-invalid', validation: projectValidationReport(validation) }, lang);
  }
  const { manifest, bundleDigest } = await readManifest(bundleDir, signal);
  if (carried.bundleDigest !== undefined && carried.bundleDigest !== bundleDigest) {
    return failure(
      lang,
      'invalid',
      'mapping-bundle-mismatch',
      fixed('The mapping file belongs to another <bundle>.', '対応付けファイルは別の <bundle> のものです。'),
      FIX_MAPPING,
    );
  }
  const stream = (kind: (typeof STREAM_KINDS)[number]) => manifest.streams[STREAM_KINDS.indexOf(kind)];
  const rootCandidates: string[] = [];
  for await (const page of readRecords(bundleDir, stream('page') as never, signal)) {
    const record = page as unknown as { ref: string; parent: string | null; parentMissing?: boolean };
    if (record.parent === null && !record.parentMissing) rootCandidates.push(record.ref);
  }
  rootCandidates.sort(compareUtf8);

  const stewards = await stewardCandidates(connection.access, signal);
  if (stewards.length === 0) {
    return failure(
      lang,
      'failed',
      FAILED,
      fixed('No role can manage the imported pages.', '取り込んだページを管理できるロールがありません。'),
      fixed('add an active user to a role.', '有効なユーザーが所属するロールを用意してください。'),
    );
  }

  const working: Json = { ...structuredClone(carried), version: '1.0', bundleDigest };
  /** The fields written as `"?"`. */
  const asked = new Set<MappingField>();
  const historyOnly = new Set<MappingField>();
  const counted = new Map<MappingField, Set<string>>();
  const ask = (field: MappingField, value: unknown) => {
    asked.add(field);
    setField(working, field, value);
  };
  const carries = (field: MappingField) => fieldValue(carried, field) !== undefined;

  // Names nothing on the wiki can already have.
  const unused = randomBytes(8).toString('hex');
  if (!carries('prefix')) ask('prefix', `/import-starter-${unused}`);
  if (!carries('rolePrefix')) ask('rolePrefix', `s${unused.slice(0, 8)}`);
  if (!carries('rootPage')) {
    if (rootCandidates.length === 0) working.rootPage = null;
    else ask('rootPage', rootCandidates.length === 1 ? rootCandidates[0] : null);
  }
  if (!carries('access.steward')) ask('access.steward', stewards[0].id);
  const carriedOrigins = Array.isArray(carried.targetOrigins) && carried.targetOrigins.length > 0;
  if (!carriedOrigins) {
    const facts = await target.readTargetFacts([]);
    if (facts.originInputs.configured.length === 0) ask('targetOrigins', [PLACEHOLDER_ORIGIN]);
    else working.targetOrigins = [];
  }
  const currentOnly = manifest.capabilities.pages.history === 'current-only';
  const prefilledHistory = currentOnly && !carries('access.differentHistory');
  if (prefilledHistory) setField(working, 'access.differentHistory', 'current-only');

  let calls = 0;
  const callPlanner = async (): Promise<PlanResult> => {
    signal.throwIfAborted();
    calls += 1;
    input.progress('plan', calls);
    await writeFile(input.trialFile, JSON.stringify(working), { mode: 0o600 });
    return planImportTarget({ bundleDir, mappingFile: input.trialFile, target, signal }, providers);
  };

  /** Fills each newly asked field with its placeholder; returns those. */
  const absorb = (issues: readonly PlanIssue[], history: boolean): Set<MappingField> => {
    const added = new Set<MappingField>();
    for (const issue of issues) {
      const field = fieldOfIssue(issue);
      if (field === null) continue;
      // The helper page is not one of the records without an author.
      if (issue.code !== 'helper-author-missing') {
        const seen = counted.get(field) ?? new Set<string>();
        counted.set(field, seen.add(field === 'accept.refusedFiles' ? issue.refs.join() : `${issue.refs.join()}|${issue.diagnosticId ?? ''}`));
      }
      if (asked.has(field) || carries(field) || fieldValue(working, field) !== undefined) continue;
      const placeholder = field === 'targetOrigins' ? [PLACEHOLDER_ORIGIN] : PLACEHOLDERS[field];
      if (placeholder === undefined) continue;
      ask(field, placeholder);
      added.add(field);
      if (history) historyOnly.add(field);
    }
    return added;
  };

  let last: PlanResult;
  let added: Set<MappingField>;
  do {
    last = await callPlanner();
    if (last.kind === 'bundle-invalid') return bundleInvalid(last, lang);
    added = absorb(last.report.issues, false);
  } while (added.size > 0 && calls < DISCOVERY_CALLS);

  // What only importing past revisions needs, so that choosing it later asks for nothing more, and what it runs into
  // that no `"?"` settles.
  let historyIssues: PlanIssue[] = [];
  if (!currentOnly && !carries('access.differentHistory') && last.kind !== 'target-unusable') {
    setField(working, 'access.differentHistory', 'like-page');
    let trial: PlanResult;
    let found: Set<MappingField>;
    do {
      trial = await callPlanner();
      found = trial.kind === 'bundle-invalid' ? new Set() : absorb(trial.report.issues, true);
    } while (found.size > 0 && calls < TOTAL_CALLS);
    if (trial.kind !== 'bundle-invalid') {
      const current = new Set(last.report.issues.map(issueLine));
      historyIssues = unsettled(trial.report.issues, found).filter((issue) => !current.has(issueLine(issue)));
    }
  }

  const leftovers = unsettled(last.report.issues, added);

  // `accept.missingAuthors` is always asked: a null `rootPage` needs it.
  if (!carries('accept.missingAuthors')) asked.add('accept.missingAuthors');

  const factsOf = (field: MappingField) => ({
    count: counted.get(field)?.size ?? 0,
    rootCandidates,
    stewards,
    markdown: manifest.source.kind === 'markdown',
    historyOnly: historyOnly.has(field),
  });
  const described = MAPPING_FIELDS.filter(
    (field) =>
      asked.has(field) ||
      (field === 'access.differentHistory' && prefilledHistory) ||
      (field === 'people' && (stream('person')?.count ?? 0) > 0) ||
      (field === 'roles' && (stream('role')?.count ?? 0) > 0),
  );
  const help = Object.fromEntries(described.map((field) => [field, importMappingHelp(field, lang, factsOf(field))]));
  const fields = MAPPING_FIELDS.filter((field) => asked.has(field)).map((field) => ({ field, help: help[field] }));

  const screen = (written: boolean) =>
    formatImportPlanScreen(
      {
        kind: 'starter',
        fields: written ? fields : [],
        currentOnly: written && prefilledHistory,
        issues: leftovers.map(issueLine),
        historyIssues: historyIssues.map(issueLine),
        written,
      },
      lang,
    );
  const report = {
    requirements: fields.map(({ field, help: lines }) => ({
      field,
      count: counted.get(field)?.size ?? null,
      choices: lines.slice(1),
    })),
    ...(historyIssues.length > 0 && { historyIssues }),
  };

  // A wiki that cannot be imported into gets no file.
  if (last.kind === 'target-unusable') {
    const outcome = classifyImportPlanReport(last.report) === 'invalid' ? 'invalid' : 'failed';
    return {
      output: output(outcome, decidingImportPlanCode(outcome, leftovers), report),
      humanText: screen(false),
    };
  }

  const own = { version: '1.0', bundleDigest, _help: help };
  // The second spread keeps these keys first; the last one makes this run's values win over a previous file's.
  const file: Json = { ...own, ...structuredClone(carried), ...own };
  for (const field of MAPPING_FIELDS) if (asked.has(field)) setField(file, field, field === 'targetOrigins' ? [UNFILLED] : UNFILLED);
  if (!carries('rootPage') && rootCandidates.length === 0) file.rootPage = null;
  if (!carriedOrigins && !asked.has('targetOrigins')) file.targetOrigins = [];
  if (prefilledHistory) setField(file, 'access.differentHistory', 'current-only');

  await writeImportMappingStarter(Buffer.from(`${JSON.stringify(file, null, 2)}\n`, 'utf8'), input.starterFile, bundleDir, signal);
  input.onWritten();

  const classified = leftovers.length === 0 ? 'decisions-needed' : classifyImportPlanReport({ state: 'decisions-missing', issues: leftovers });
  return { output: output(classified, decidingImportPlanCode(classified, leftovers), report), humanText: screen(true) };
}

// --- the command ------------------------------------------------------------

/** A bound met while reading the mapping file is a problem of that file. */
async function mappingInput<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ImportPlanError && error.code === 'import.bound.exceeded') throw new ImportPlanError('mapping-invalid', 'limit');
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    () => false,
  );
}

async function planFile(
  command: Extract<ImportPlanCommand, { outFile: string }>,
  context: ImportPlanContext,
  connection: ImportPlanConnection,
  bundleDir: string,
  mappingFile: string,
  onWritten: () => void,
): Promise<ImportPlanExecutionResult> {
  const { lang } = command;
  const { signal, cwd } = context;
  context.progress('plan', 0);
  const result = await planImportTarget({ bundleDir, mappingFile, target: connection.target, signal }, connection.providers);
  signal.throwIfAborted();
  if (result.kind === 'bundle-invalid') return bundleInvalid(result, lang);
  if (result.kind !== 'ready') {
    const outcome = classifyImportPlanReport(result.report);
    const code = decidingImportPlanCode(outcome, result.report.issues);
    const next =
      outcome === 'invalid' || (outcome === 'decisions-needed' && onlyStopped(result.report))
        ? FIX_MAPPING
        : outcome === 'decisions-needed'
          ? ADD_MISSING
          : CHECK_TARGET;
    return reportResult(lang, outcome, code, result.report, next);
  }
  await writeImportPlan(result.plan, path.resolve(cwd, command.outFile), bundleDir, connection.providers, signal);
  onWritten();
  return { output: output('done', DONE, result.report), humanText: formatImportPlanScreen({ kind: 'planned', report: result.report }, lang) };
}

/** One command. It does not throw: every failure is a result with a fixed code. */
export async function runImportPlan(command: ImportPlanCommand, context: ImportPlanContext, ports: ImportPlanPorts): Promise<ImportPlanExecutionResult> {
  const { lang } = command;
  const { signal, cwd } = context;
  const bundleDir = path.resolve(cwd, command.dir);
  const outputFile = path.resolve(cwd, 'starterFile' in command ? command.starterFile : command.outFile);
  const mappingFile = command.mappingFile === undefined ? undefined : path.resolve(cwd, command.mappingFile);
  let connection: ImportPlanConnection | undefined;
  let trialDir: string | undefined;
  let written = false;
  let result: ImportPlanExecutionResult;
  const starter = 'starterFile' in command;
  const checkOutput = async () => {
    if (await exists(outputFile)) throw new ImportPlanError('plan-io-invalid', 'exists');
    // A wrong output directory is told now, not after the planning. A missing bundle is left to the bundle check.
    if (await exists(bundleDir)) await checkImportOutput(outputFile, bundleDir);
  };
  try {
    signal.throwIfAborted();
    // All are settled before connecting: a file or output that cannot be used, or a file not filled, needs no wiki.
    let carried: Json = {};
    if (mappingFile !== undefined) {
      const raw = await mappingInput(() => readMappingJson(mappingFile, signal));
      if ('starterFile' in command) {
        if (!isObject(raw)) throw new ImportPlanError('mapping-invalid', 'schema');
        carried = filledValues(raw);
      } else {
        await checkOutput();
        const unfilled = unfilledFields(raw);
        if (unfilled.length > 0) {
          const fields = unfilled.map((field) => ({ field, help: helpOf(raw, field) }));
          return {
            output: output('decisions-needed', NEEDS_DECISIONS, { unfilled }),
            humanText: formatImportPlanScreen({ kind: 'unfilled', fields }, lang),
          };
        }
        await mappingInput(() => readMappingFile(mappingFile, signal));
      }
    }
    if (starter) await checkOutput();

    connection = await ports.connect();
    signal.throwIfAborted();
    if ('starterFile' in command) {
      trialDir = await mkdtemp(path.join(tmpdir(), 'crowi-import-starter-'));
      result = await buildImportMappingStarter({
        bundleDir,
        starterFile: outputFile,
        carried,
        lang,
        connection,
        signal,
        progress: context.progress,
        trialFile: path.join(trialDir, 'mapping.json'),
        onWritten: () => (written = true),
      });
    } else {
      result = await planFile(command, context, connection, bundleDir, mappingFile as string, () => (written = true));
    }
  } catch (error) {
    result = failureOfError(error, lang, signal, starter);
  } finally {
    await connection?.close().catch(() => undefined);
    if (trialDir) await rm(trialDir, { recursive: true, force: true }).catch(() => undefined);
  }
  // An interruption that arrives after the file was published leaves nothing either.
  if (signal.aborted && written) {
    await rm(outputFile, { force: true }).catch(() => undefined);
    return failureOfError(signal.reason, lang, signal, starter);
  }
  return result;
}
