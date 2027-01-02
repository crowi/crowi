/**
 * `crowi-admin import` — the data import commands (RFC-0030 §4, §6):
 *
 *   crowi-admin import sources [--json] [--lang en|ja]
 *   crowi-admin import prepare <source> --out <dir> --input-kind <kind> --input <locator> [--selection <file>]
 *                              [--credentials <file|->] [--decisions <file>] [--resume] [--report-out <file>]
 *   crowi-admin import prepare --out <dir> --recover-seal [--report-out <file>]
 *   crowi-admin import check <dir>
 *   crowi-admin import plan <dir> --mapping <file> --out <file>
 *   crowi-admin import plan <dir> --write-mapping <file> [--mapping <file>]
 *   crowi-admin import status [--run <id>]
 *   crowi-admin import recover --run <id> --token <token> [--yes]
 *   crowi-admin import discard --run <id> [--yes]
 *   crowi-admin import apply <dir> --plan <file> --accept <sha256> [--yes]
 *   crowi-admin import verify <dir> --plan <file>
 *
 * `plan`, `status`, `recover`, `discard`, `apply` and `verify` connect to the database. `plan` and `status` only read it;
 * `recover` and `discard` change one existing run record, after asking. `apply` writes the plan into the database and
 * storage, after asking; `verify` only takes and releases the claim of the run record. Stop the wiki before `apply` and
 * `verify`. The others connect to no database, Redis or storage. The only files written are the bundle directory of
 * `--out`, the diagnostic file of `--report-out` and the output file of `plan`, plus what `apply` stores. Nothing
 * printed repeats an argument, a credential, a body of the source or a message of an error; with `--report-out` the
 * exceptions are its path, the name of a plugin outside `@crowi/` and the names no source declared, all on standard
 * error. With `--json` standard output is exactly one JSON value.
 *
 * | exit | meaning |
 * | --- | --- |
 * | `0` | done |
 * | `1` | the source, the files or the setup failed |
 * | `2` | the arguments, an input file or the source's content are not valid, no such run record, or not confirmed |
 * |     | (for `apply` also a plan file whose SHA-256 is not the accepted one) |
 * | `3` | decisions are missing from the mapping file |
 * | `130` | interrupted (Ctrl-C) |
 */
import { open, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Command, CommanderError } from 'commander';

import { version as ADMIN_CLI_VERSION } from '../../package.json';
import {
  createImportWriter,
  EXIT_CODES,
  type ImportExecutionContext,
  type ImportExecutionResult,
  type ImportExit,
  type ImportOutput,
  type ImportPrepareTrialSnapshot,
  type ImportWriter,
  loadImportSourceApi,
  loadImportTargetApi,
  readImportBytes,
  readImportLine,
  suppressProcessOutput,
  watchSigint,
  writeImportOutput,
} from './import-runtime';

type Lang = 'en' | 'ja';
type Action = NonNullable<ImportOutput['command']>;
type ImportCommon = { json: boolean; lang: Lang };

export type ImportCommand = ImportCommon &
  (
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
        reportFile?: string;
      }
    | { action: 'prepare'; mode: 'recover-seal'; dir: string; reportFile?: string }
    | { action: 'check'; dir: string }
    | { action: 'plan'; dir: string; mappingFile: string; outFile: string }
    | { action: 'plan'; dir: string; mappingFile?: string; starterFile: string }
    | { action: 'status'; runId?: string }
    | { action: 'recover'; runId: string; token: string; yes: boolean }
    | { action: 'discard'; runId: string; yes: boolean }
    | { action: 'apply'; dir: string; planFile: string; acceptedDigest: string; yes: boolean }
    | { action: 'verify'; dir: string; planFile: string }
  );

export type ImportTargetApi = {
  execute(command: ImportCommand, context: ImportExecutionContext): Promise<ImportExecutionResult>;
};

export type ImportSourceApi = {
  execute(command: ImportCommand, context: ImportExecutionContext): Promise<ImportExecutionResult>;
  parseCredentials(bytes: Uint8Array): Record<string, string>;
  /** Absent in a test double; used to make the diagnostic file of an `@crowi/api` that does not make it itself. */
  isKnownImportCode?(code: string): boolean;
};

export interface ImportDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  loadSource(): ImportSourceApi;
  loadTarget(): ImportTargetApi;
  stdin: NodeJS.ReadableStream;
  out: NodeJS.WritableStream;
  err: NodeJS.WritableStream;
  onSigint(listener: () => void): () => void;
  /** An error thrown outside the awaited command, which Node would print with its message. */
  onCrash?(listener: () => void): () => void;
  /** How the file of `--report-out` is written and timed; the file system unless a test replaces it. */
  reportIo?: ImportReportIo;
}

export interface ImportReportIo {
  /** Creates `file`, refusing one that exists, readable by its owner only. */
  create(file: string): Promise<{ write(text: string): Promise<void>; close(): Promise<void> }>;
  remove(file: string): Promise<void>;
  /** Calls `expired` after `ms`; returns how to stop waiting. */
  schedule(ms: number, expired: () => void): () => void;
}

/** A fixed reason why the arguments are refused; it names only options this command knows. */
type SyntaxReason = { en: string; ja: string };

export type ImportInvocation =
  | { kind: 'command'; command: ImportCommand }
  | { kind: 'help'; text: string }
  | { kind: 'syntax'; action: Action | null; json: boolean; lang: Lang; reason: SyntaxReason };

const ACTIONS: readonly Action[] = ['sources', 'prepare', 'check', 'plan', 'status', 'recover', 'discard', 'apply', 'verify'];
const INPUT_KINDS = ['api', 'archive', 'directory'] as const;
const VALUE_OPTIONS = new Set([
  '--out',
  '--input-kind',
  '--input',
  '--selection',
  '--credentials',
  '--decisions',
  '--lang',
  '--mapping',
  '--write-mapping',
  '--run',
  '--token',
  '--plan',
  '--accept',
  '--report-out',
]);
const CREDENTIAL_FILE_BYTES = 1024 * 1024;
const ANSWER_BYTES = 1024;
const RUN_ID = /^[0-9a-f]{24}$/i;
const CLAIM_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_SHA256 = /^[0-9a-f]{64}$/;

const reason = (en: string, ja: string): SyntaxReason => ({ en, ja });

/** Whether `target` is `dir` or lies inside it; both are absolute. */
function isWithin(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

type Options = {
  json?: boolean;
  lang: string;
  out?: string;
  inputKind?: string;
  input?: string;
  selection?: string;
  credentials?: string;
  decisions?: string;
  resume?: boolean;
  recoverSeal?: boolean;
  mapping?: string;
  writeMapping?: string;
  run?: string;
  token?: string;
  plan?: string;
  accept?: string;
  yes?: boolean;
  reportOut?: string;
};

const PREPARE_SOURCE_OPTIONS = [
  ['--input-kind', 'inputKind'],
  ['--input', 'input'],
  ['--selection', 'selection'],
  ['--credentials', 'credentials'],
  ['--decisions', 'decisions'],
] as const;

/** The rules between arguments that commander does not check. */
function toInvocation(action: Action, argument: string | undefined, options: Options): ImportInvocation {
  const json = options.json === true;
  const lang: Lang = options.lang === 'ja' ? 'ja' : 'en';
  const refuse = (en: string, ja: string): ImportInvocation => ({ kind: 'syntax', action, json, lang, reason: reason(en, ja) });

  if (options.lang !== 'en' && options.lang !== 'ja') return refuse('--lang takes en or ja.', '--lang には en か ja を指定してください。');
  if ([argument, ...Object.values(options)].includes('')) return refuse('A value is empty.', '空の値があります。');
  const common = { json, lang };
  if (action === 'sources') return { kind: 'command', command: { ...common, action } };
  if (action === 'check') return { kind: 'command', command: { ...common, action, dir: argument as string } };
  if (action === 'status' || action === 'recover' || action === 'discard') {
    const runId = options.run?.toLowerCase();
    if (runId !== undefined && !RUN_ID.test(runId)) return refuse('--run takes a run ID.', '--run には実行記録の ID を指定してください。');
    if (action === 'status') return { kind: 'command', command: { ...common, action, ...(runId !== undefined && { runId }) } };
    if (runId === undefined) return refuse('--run <id> is required.', '--run <id> を指定してください。');
    const yes = options.yes === true;
    if (action === 'discard') return { kind: 'command', command: { ...common, action, runId, yes } };
    if (options.token === undefined) return refuse('--token <token> is required.', '--token <token> を指定してください。');
    if (!CLAIM_TOKEN.test(options.token)) return refuse('--token takes a claim token.', '--token には占有の token を指定してください。');
    return { kind: 'command', command: { ...common, action, runId, token: options.token.toLowerCase(), yes } };
  }
  if (action === 'apply' || action === 'verify') {
    const dir = argument as string;
    const { plan: planFile, accept: acceptedDigest } = options;
    if (planFile === undefined) return refuse('--plan <file> is required.', '--plan <file> を指定してください。');
    if (action === 'verify') return { kind: 'command', command: { ...common, action, dir, planFile } };
    if (acceptedDigest === undefined) return refuse('--accept <sha256> is required.', '--accept <sha256> を指定してください。');
    if (!PLAN_SHA256.test(acceptedDigest)) {
      return refuse(
        '--accept takes the SHA-256 of the plan, in 64 lower case hex digits.',
        '--accept には計画の SHA-256 を 64 桁の小文字の hex で指定してください。',
      );
    }
    return { kind: 'command', command: { ...common, action, dir, planFile, acceptedDigest, yes: options.yes === true } };
  }
  if (action === 'plan') {
    const dir = argument as string;
    const { mapping: mappingFile, out: outFile, writeMapping: starterFile } = options;
    if (starterFile !== undefined) {
      if (outFile !== undefined) return refuse('--write-mapping cannot be used with --out.', '--write-mapping と --out は併用できません。');
      return { kind: 'command', command: { ...common, action, dir, starterFile, ...(mappingFile !== undefined && { mappingFile }) } };
    }
    if (mappingFile === undefined || outFile === undefined) {
      return refuse(
        '--mapping <file> and --out <file>, or --write-mapping <file>, are required.',
        '--mapping <file> と --out <file>、または --write-mapping <file> を指定してください。',
      );
    }
    return { kind: 'command', command: { ...common, action, dir, mappingFile, outFile } };
  }

  if (options.out === undefined) return refuse('--out <dir> is required.', '--out <dir> を指定してください。');
  const reportFile = options.reportOut;
  if (reportFile === '-') return refuse('--report-out takes a file.', '--report-out には file を指定してください。');
  if (reportFile !== undefined && isWithin(path.resolve(options.out), path.resolve(reportFile))) {
    return refuse('--report-out must be outside --out.', '--report-out は --out の外にしてください。');
  }
  if (options.recoverSeal) {
    if (argument !== undefined || options.resume || PREPARE_SOURCE_OPTIONS.some(([, key]) => options[key] !== undefined)) {
      return refuse('--recover-seal takes only --out.', '--recover-seal と併用できるのは --out だけです。');
    }
    return { kind: 'command', command: { ...common, action, mode: 'recover-seal', dir: options.out, ...(reportFile !== undefined && { reportFile }) } };
  }
  if (argument === undefined) return refuse('<source> is required.', '<source> を指定してください。');
  const inputKind = INPUT_KINDS.find((kind) => kind === options.inputKind);
  if (inputKind === undefined) {
    return refuse('--input-kind <api|archive|directory> is required.', '--input-kind <api|archive|directory> を指定してください。');
  }
  if (options.input === undefined) return refuse('--input <locator> is required.', '--input <locator> を指定してください。');
  return {
    kind: 'command',
    command: {
      ...common,
      action,
      mode: options.resume ? 'resume' : 'new',
      source: argument,
      dir: options.out,
      inputKind,
      input: options.input,
      ...(options.selection !== undefined && { selectionFile: options.selection }),
      ...(options.decisions !== undefined && { decisionsFile: options.decisions }),
      ...(options.credentials !== undefined && { credentialsFile: options.credentials }),
      ...(reportFile !== undefined && { reportFile }),
    },
  };
}

export function registerImport(program: Command, handle: (invocation: ImportInvocation) => void | Promise<void> = runInProcess): void {
  const command = program
    .command('import')
    .description('Data import: list the sources, prepare a bundle, check it, plan it, apply it, check it again and manage its run record.');
  const common = (sub: Command) => sub.option('--json', 'Print one JSON result.', false).option('--lang <en|ja>', 'Language of the text for people.', 'en');

  common(command.command('sources').description('List the import sources of the configured plugins.')).action((options: Options) =>
    handle(toInvocation('sources', undefined, options)),
  );

  common(command.command('prepare').description('Read a source into a sealed bundle directory.'))
    .argument('[source]', 'The plugin name of the source, as `import sources` lists it.')
    .option('--out <dir>', 'The bundle directory to create.')
    .option('--input-kind <kind>', 'api, archive or directory.')
    .option('--input <locator>', 'Where the source is. Put no secret in it.')
    .option('--selection <file>', 'A JSON file that selects what to import (the source may require it).')
    .option('--credentials <file>', 'A JSON object of credentials in a file only you can read, or - for standard input.')
    .option('--decisions <file>', 'A JSON array of extraction decisions.')
    .option('--resume', 'Continue the extraction of --out from its last checkpoint.', false)
    .option('--recover-seal', 'Publish the finished candidate that --out holds.', false)
    .option('--report-out <file>', 'A new file for a diagnostic report without content, to send back yourself.')
    .action((source: string | undefined, options: Options) => handle(toInvocation('prepare', source, options)));

  common(command.command('check').description('Check a sealed bundle without changing it.'))
    .argument('<dir>', 'The bundle directory.')
    .action((dir: string, options: Options) => handle(toInvocation('check', dir, options)));

  common(command.command('plan').description('Plan the import of a bundle against this wiki, without changing it.'))
    .argument('<dir>', 'The bundle directory.')
    .option('--mapping <file>', 'The mapping file with your decisions.')
    .option('--out <file>', 'The plan file to create.')
    .option('--write-mapping <file>', 'Create a mapping file whose every needed field is "?".')
    .action((dir: string, options: Options) => handle(toInvocation('plan', dir, options)));

  common(command.command('status').description('Show the recorded import runs. Reads only.'))
    .option('--run <id>', 'Show this run only.')
    .action((options: Options) => handle(toInvocation('status', undefined, options)));

  common(command.command('recover').description('Release the claim left by an import process that has ended.'))
    .option('--run <id>', 'The run whose claim to release.')
    .option('--token <token>', 'The claim.oldToken that `import status --json` shows.')
    .option('--yes', 'Do not ask for confirmation.', false)
    .action((options: Options) => handle(toInvocation('recover', undefined, options)));

  common(command.command('discard').description('Remove the record of an import that has not started writing.'))
    .option('--run <id>', 'The run to remove.')
    .option('--yes', 'Do not ask for confirmation.', false)
    .action((options: Options) => handle(toInvocation('discard', undefined, options)));

  common(command.command('apply').description('Apply an accepted plan and finish the import. Stop the wiki first.'))
    .argument('<dir>', 'The bundle directory.')
    .option('--plan <file>', 'The plan file that `import plan` wrote.')
    .option('--accept <sha256>', 'The SHA-256 of that plan, as `import plan` printed it.')
    .option('--yes', 'Do not ask for confirmation.', false)
    .action((dir: string, options: Options) => handle(toInvocation('apply', dir, options)));

  common(command.command('verify').description('Check a finished import again. Stop the wiki first; it works only until you run `rebuild rendered-ast`.'))
    .argument('<dir>', 'The bundle directory.')
    .option('--plan <file>', 'The plan file of the import.')
    .action((dir: string, options: Options) => handle(toInvocation('verify', dir, options)));
}

/** What the arguments say before commander reads them: repeated options, and how an error is to be printed. */
function scanArguments(tokens: readonly string[]): { json: boolean; lang: Lang; action: Action | null; repeated: string | null } {
  const seen = new Set<string>();
  const positionals: string[] = [];
  let lang: Lang = 'en';
  let repeated: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') break;
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf('=');
    const name = equals < 0 ? token : token.slice(0, equals);
    const value = equals >= 0 ? token.slice(equals + 1) : VALUE_OPTIONS.has(name) ? tokens[++i] : undefined;
    if (name === '--lang' && value === 'ja') lang = 'ja';
    if (seen.has(name)) repeated ??= VALUE_OPTIONS.has(name) || ['--json', '--resume', '--recover-seal', '--yes'].includes(name) ? name : '';
    seen.add(name);
  }
  return { json: seen.has('--json'), lang, action: ACTIONS.find((action) => action === positionals[0]) ?? null, repeated };
}

const COMMANDER_REASONS: Record<string, SyntaxReason> = {
  'commander.unknownOption': reason('An option is not known.', '知らない option があります。'),
  'commander.unknownCommand': reason('The subcommand is not known.', '知らないサブコマンドです。'),
  'commander.missingArgument': reason('A required argument is missing.', '必須の引数がありません。'),
  'commander.excessArguments': reason('There are too many arguments.', '引数が多すぎます。'),
  'commander.optionMissingArgument': reason('An option has no value.', 'option の値がありません。'),
  'commander.help': reason('A subcommand is required.', 'サブコマンドを指定してください。'),
};

/** Reads the whole command line (`process.argv`) without any I/O. */
export function parseImportInvocation(argv: readonly string[]): ImportInvocation {
  const scanned = scanArguments(argv.slice(3));
  const { json, lang, action } = scanned;
  const syntax = (why: SyntaxReason): ImportInvocation => ({ kind: 'syntax', action, json, lang, reason: why });
  let printed = '';
  let invocation: ImportInvocation | undefined;
  const program = new Command();
  program
    .name('crowi-admin')
    .version(ADMIN_CLI_VERSION)
    .exitOverride()
    // Commander's own error text repeats the arguments.
    .configureOutput({ writeOut: (text) => void (printed += text), writeErr: () => {} });
  registerImport(program, (parsed) => void (invocation = parsed));
  try {
    program.parse(argv.slice(2), { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    if (error.exitCode === 0) return { kind: 'help', text: printed };
    return syntax(COMMANDER_REASONS[error.code] ?? reason('The arguments are not valid.', '引数が不正です。'));
  }
  if (scanned.repeated !== null) {
    return syntax(reason(`An option is given more than once. ${scanned.repeated}`.trim(), `同じ option が 2 回以上あります。${scanned.repeated}`.trim()));
  }
  return invocation ?? syntax(COMMANDER_REASONS['commander.help']);
}

const localOutput = (command: Action | null, outcome: ImportOutput['outcome'], code: string): ImportOutput => ({
  version: 1,
  command,
  outcome,
  code,
  report: null,
  restartAllowed: false,
  nextAction: null,
});

/** A result made here, for what fails before or around the source module. */
function localResult(
  command: Action | null,
  lang: Lang,
  outcome: ImportOutput['outcome'],
  code: string,
  description: SyntaxReason,
  next: SyntaxReason,
): ImportExecutionResult {
  const lines = [
    `crowi-admin: import${command ? ` ${command}` : ''}`,
    description[lang],
    `code: ${code}`,
    `${lang === 'ja' ? '次に行うこと' : 'Next'}: ${next[lang]}`,
  ];
  return { output: localOutput(command, outcome, code), humanText: lines.join('\n') };
}

const interruptedResult = (command: ImportCommand): ImportExecutionResult =>
  localResult(
    command.action,
    command.lang,
    'interrupted',
    'import.cli.interrupted',
    reason('Interrupted before the command started. Nothing was written.', 'コマンドを始める前に中断しました。何も書いていません。'),
    reason('Run the command again.', 'コマンドをもう一度実行してください。'),
  );

const failedResult = (command: ImportCommand, description: SyntaxReason): ImportExecutionResult =>
  localResult(
    command.action,
    command.lang,
    'failed',
    'import.cli.failed',
    description,
    reason(
      'Run the command from the runner project that has @crowi/api and its plugins installed, and check its configuration (the cause is not printed).',
      '@crowi/api と plugin を install した runner project で実行し、その設定を確かめてください (原因の文は表示しません)。',
    ),
  );

const credentialsResult = (command: ImportCommand): ImportExecutionResult =>
  localResult(
    command.action,
    command.lang,
    'invalid',
    'import.cli.invalid_input',
    reason('The credentials could not be used.', '資格情報を使えません。'),
    reason(
      'Pass a JSON object of strings (at most 32 names, 64 KiB of values, 1 MiB) in a regular file only you can read (chmod 600), or - for standard input.',
      '文字列の JSON object (名前は 32 個まで、値の合計 64 KiB、1 MiB まで) を、自分だけが読める通常の file (chmod 600) で渡すか、- で標準入力から渡してください。',
    ),
  );

const unconfirmableResult = (command: ImportCommand): ImportExecutionResult =>
  localResult(
    command.action,
    command.lang,
    'invalid',
    'import.cli.invalid_input',
    reason('Cannot ask for confirmation here. Nothing was changed.', '端末で確認できないため、何も変えていません。'),
    command.action === 'apply'
      ? reason(
          'Check that the writers are stopped and the backup exists, then run the command with --yes.',
          '停止とバックアップを確かめてから、--yes を付けて実行してください。',
        )
      : reason(
          'check the run with `crowi-admin import status --run <id>`, then run the command with --yes.',
          '`crowi-admin import status --run <id>` で内容を確かめてから、--yes を付けて実行してください。',
        ),
  );

/**
 * The summary and the question go to standard error through the writer made before the output was silenced. Only a `y`
 * or `yes` answers for the operator; `--yes` skips the question, never the summary.
 */
function confirmation(yes: boolean, deps: ImportDeps, writer: ImportWriter, signal: AbortSignal): NonNullable<ImportExecutionContext['confirm']> {
  return async (summary, question) => {
    await writer.write(`${summary}\n`);
    if (yes) return true;
    await writer.write(`${question} `);
    try {
      return /^y(es)?$/i.test((await readImportLine(deps.stdin, ANSWER_BYTES, signal)).trim());
    } catch {
      return false;
    }
  };
}

/** Reads the credentials, loads the source module and runs the command once. */
async function execute(
  command: ImportCommand,
  deps: ImportDeps,
  signal: AbortSignal,
  progress: ImportExecutionContext['progress'],
  writer: ImportWriter,
  line: NonNullable<ImportExecutionContext['line']>,
  observed: TrialSource,
): Promise<ImportExecutionResult> {
  const credentialsFile = command.action === 'prepare' && command.mode !== 'recover-seal' ? command.credentialsFile : undefined;
  const observes = command.action === 'prepare' && command.reportFile !== undefined;
  let bytes: Buffer | undefined;
  if (credentialsFile !== undefined) {
    try {
      bytes = await readImportBytes(
        credentialsFile === '-' ? { stdin: deps.stdin } : { file: path.resolve(deps.cwd, credentialsFile) },
        CREDENTIAL_FILE_BYTES,
        signal,
      );
    } catch {
      return signal.aborted ? interruptedResult(command) : credentialsResult(command);
    }
  }
  if (signal.aborted) return interruptedResult(command);

  const asks = command.action === 'recover' || command.action === 'discard' || command.action === 'apply';
  if (asks && !command.yes && (command.json || !(deps.stdin as { isTTY?: boolean }).isTTY)) return unconfirmableResult(command);

  if (command.action === 'plan' || command.action === 'status' || command.action === 'verify' || asks) {
    let target: ImportTargetApi;
    try {
      target = deps.loadTarget();
    } catch {
      return failedResult(command, reason('Could not load @crowi/api.', '@crowi/api を読み込めませんでした。'));
    }
    if (signal.aborted) return interruptedResult(command);
    return target.execute(command, {
      cwd: deps.cwd,
      env: deps.env,
      signal,
      progress,
      ...(asks && { confirm: confirmation(command.yes, deps, writer, signal) }),
      ...(command.action === 'apply' && { line }),
    });
  }

  let api: ImportSourceApi;
  try {
    api = deps.loadSource();
    observed.isKnownImportCode = api.isKnownImportCode;
  } catch {
    return failedResult(command, reason('Could not load @crowi/api.', '@crowi/api を読み込めませんでした。'));
  }
  if (signal.aborted) return interruptedResult(command);

  let credentials: Record<string, string> | undefined;
  if (bytes) {
    try {
      credentials = api.parseCredentials(bytes);
    } catch {
      return credentialsResult(command);
    }
  }
  try {
    return await api.execute(command, {
      cwd: deps.cwd,
      env: deps.env,
      signal,
      progress,
      ...(credentials && {
        credentials: async (name: string) => (credentials && Object.prototype.hasOwnProperty.call(credentials, name) ? credentials[name] : undefined),
      }),
      ...(observes && {
        trial: (snapshot: ImportPrepareTrialSnapshot) => {
          observed.snapshot = snapshot;
          return undefined;
        },
      }),
    });
  } finally {
    credentials = undefined;
  }
}

const PROGRESS_INTERVAL_MS = 1000;

/** One line per new stage, and otherwise at most one a second. */
function progressReporter(writer: ImportWriter): {
  report: ImportExecutionContext['progress'];
  line: NonNullable<ImportExecutionContext['line']>;
  flushed: () => Promise<void>;
} {
  let stage = '';
  let writtenAt = 0;
  let last = Promise.resolve();
  return {
    report: (next, completed) => {
      const now = Date.now();
      if (next !== stage || now - writtenAt >= PROGRESS_INTERVAL_MS) {
        stage = next;
        writtenAt = now;
        last = writer.write(`crowi-admin: import progress: ${next} ${completed}\n`);
      }
      return undefined;
    },
    line: (text) => {
      last = writer.write(`${text}\n`);
      return undefined;
    },
    flushed: () => last,
  };
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

async function print(writer: ImportWriter, json: boolean, result: ImportExecutionResult): Promise<void> {
  if (json) await writeImportOutput(writer, result.output);
  else await writer.write(`${result.humanText}\n`);
}

// --- the diagnostic file of `prepare --report-out` ----------------------------

/** What the command left to make the file from. */
type TrialSource = { snapshot?: ImportPrepareTrialSnapshot; isKnownImportCode?: ImportSourceApi['isKnownImportCode'] };

type PrepareCommand = Extract<ImportCommand, { action: 'prepare' }>;

/** Writing the file and telling about it take at most this long, and the writing alone somewhat less. */
const REPORT_TOTAL_MS = 5000;
const REPORT_WRITE_MS = 4000;
const MAX_UNLISTED_SHOWN = 50;

const STREAMS = ['person', 'role', 'roleMembership', 'page', 'revision', 'policy', 'attachment', 'link', 'diagnostic'] as const;
const CLI_CODES = new Set(['import.cli.done', 'import.cli.failed', 'import.cli.invalid_input', 'import.cli.interrupted']);

const fileReportIo: ImportReportIo = {
  async create(file) {
    const handle = await open(file, 'wx', 0o600);
    return {
      write: async (text) => {
        // The umask must not leave the owner without access either.
        await handle.chmod(0o600);
        await handle.writeFile(text);
      },
      close: () => handle.close(),
    };
  },
  remove: (file) => unlink(file),
  schedule(ms, expired) {
    const timer = setTimeout(expired, ms);
    return () => clearTimeout(timer);
  },
};

/** The file of a command that ended before, or without, the module that observes it. */
function minimalReport(command: PrepareCommand, end: { outcome: string; code: string }, known: TrialSource['isKnownImportCode']): object {
  const platform = process.platform;
  return {
    format: 'crowi-import-trial-report',
    version: 1,
    crowi: null,
    cli: ADMIN_CLI_VERSION,
    node: Number.parseInt(process.versions.node, 10),
    os: platform === 'linux' || platform === 'darwin' || platform === 'win32' ? platform : 'other',
    plugin: null,
    source: null,
    mode: command.mode,
    outcome: end.outcome,
    code: CLI_CODES.has(end.code) || known?.(end.code) === true ? end.code : 'other',
    stage: 'setup',
    failureStream: null,
    stages: [],
    phases: [],
    lastPhase: null,
    lastRequest: null,
    records: Object.fromEntries(STREAMS.map((stream) => [stream, 0])),
    blobs: 0,
    bundle: null,
    capabilities: null,
    checkDiagnostics: [],
    diagnostics: [],
    validationIssues: [],
    validationIssuesTruncated: false,
    requests: [],
    shapes: [],
    conversions: [],
    invalidEvents: 0,
    crash: null,
  };
}

/** The real path of the deepest ancestor of `target` that exists, with the rest of `target` after it. */
async function realLocation(target: string): Promise<string> {
  const rest: string[] = [];
  for (let existing = target; ; existing = path.dirname(existing)) {
    try {
      return path.join(await realpath(existing), ...rest);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || path.dirname(existing) === existing) throw error;
      rest.unshift(path.basename(existing));
    }
  }
}

/** Refuses a file that is `--out` or lies in it, under any spelling. `--out` need not exist. */
async function assertOutsideOutput(out: string, file: string): Promise<void> {
  const refused = () => new Error('The file is inside the output directory.');
  const output = await realLocation(out);
  const parent = await realLocation(path.dirname(file));
  if (isWithin(output, path.join(parent, path.basename(file)))) throw refused();
  const identity = await stat(output, { bigint: true }).catch(() => null);
  if (!identity) return;
  // A file system that ignores case spells the same directory in more than one way.
  for (let ancestor = parent; ; ancestor = path.dirname(ancestor)) {
    const stats = await stat(ancestor, { bigint: true }).catch(() => null);
    if (stats && stats.dev === identity.dev && stats.ino === identity.ino) throw refused();
    if (path.dirname(ancestor) === ancestor) return;
  }
}

/** A name from a plugin or the operator, with what could disguise the line escaped. */
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => `\\u{${(char.codePointAt(0) as number).toString(16)}}`);

function writtenLines(lang: Lang, file: string, hiddenPlugin: string | null, unlisted: readonly { category: string; kind: string }[]): string[] {
  const t = (en: string, ja: string) => (lang === 'ja' ? ja : en);
  return [
    `${t('Wrote the diagnostic file', '診断のファイルを書きました')}: ${printable(file)}`,
    t(
      'It holds no page body, title, person name, email address, URL or token. You can open it and check it before sending it.',
      'このファイルに、ページの本文・題名・人名・メールアドレス・URL・トークンは入っていません。送る前に開いて確かめられます',
    ),
    t('The counts and times show roughly how large the source is.', '件数と時間から、取得元のおおよその規模が分かります'),
    t(
      'If you tried only a few pages, the counts show what those pages are made of.',
      '少ないページだけを試した場合は、件数からそのページの部品の構成が分かります',
    ),
    ...(hiddenPlugin === null
      ? []
      : [
          t(
            'The plugin name left out of the file (tell it separately only if that is fine):',
            'このファイルに入れなかった plugin の名前 (差し支えなければ別に知らせてください):',
          ),
          `  ${printable(hiddenPlugin)}`,
        ]),
    ...(unlisted.length === 0
      ? []
      : [
          t(
            'Kinds left out of the file (tell separately only those that are fine to share):',
            'このファイルに入れなかった種類 (差し支えないものだけを別に知らせてください):',
          ),
          ...unlisted.slice(0, MAX_UNLISTED_SHOWN).map(({ category, kind }) => `  ${category}: ${printable(kind)}`),
        ]),
  ];
}

/** Writes the diagnostic file of a `prepare` that has printed its result. Nothing here changes the exit code. */
async function writeTrialReport(
  command: PrepareCommand,
  reportFile: string,
  result: ImportExecutionResult,
  observed: TrialSource,
  deps: ImportDeps,
  err: ImportWriter,
): Promise<void> {
  const io = deps.reportIo ?? fileReportIo;
  const file = path.resolve(deps.cwd, reportFile);
  const deadline = (ms: number) => {
    let stop: () => void = () => {};
    const expired = new Promise<'expired'>((resolve) => {
      stop = io.schedule(ms, () => resolve('expired'));
    });
    return { expired, stop };
  };
  const total = deadline(REPORT_TOTAL_MS);
  const writing = deadline(REPORT_WRITE_MS);
  let created = false;
  let abandoned = false;
  let hiddenPlugin: string | null = null;
  let unlisted: readonly { category: string; kind: string }[] = [];

  const write = async (): Promise<'written'> => {
    const { outcome, code } = result.output;
    const end = { outcome: outcome === 'decisions-needed' ? ('failed' as const) : outcome, code };
    let report: object;
    if (observed.snapshot) {
      const made = observed.snapshot(end);
      report = { ...made.report, cli: ADMIN_CLI_VERSION };
      ({ hiddenPlugin, unlisted } = made);
    } else report = minimalReport(command, end, observed.isKnownImportCode);
    const text = `${JSON.stringify(report, null, 2)}\n`;
    await assertOutsideOutput(path.resolve(deps.cwd, command.dir), file);
    if (abandoned) throw new Error('Out of time.');
    const handle = await io.create(file);
    created = true;
    // The time ran out while the file was being created: nothing else removes it.
    if (abandoned) {
      await handle.close().catch(() => {});
      await io.remove(file);
      throw new Error('Out of time.');
    }
    try {
      await handle.write(text);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    await handle.close();
    return 'written';
  };

  const state = await Promise.race([write().catch(() => 'failed' as const), writing.expired]);
  writing.stop();
  abandoned = state !== 'written';
  const tell =
    state === 'written'
      ? err.write(`${writtenLines(command.lang, file, hiddenPlugin, unlisted).join('\n')}\n`)
      : Promise.all([
          created ? io.remove(file).catch(() => {}) : undefined,
          err.write(
            command.lang === 'ja'
              ? '診断のファイルを書けませんでした。取り込みの結果は変わりません\n'
              : 'Could not write the diagnostic file. The result of the import is not affected.\n',
          ),
        ]);
  await Promise.race([tell, total.expired]);
  total.stop();
}

/** Runs one command and writes its result. It does not end the process. */
export async function runImport(command: ImportCommand, deps: ImportDeps): Promise<ImportExit> {
  const interrupt = watchSigint(deps.onSigint);
  const silenced = suppressProcessOutput(deps.out, deps.err);
  const out = createImportWriter(deps.out, silenced.out);
  const err = createImportWriter(deps.err, silenced.err);
  // A source that never settles must not let the process end without a result.
  const keepAlive = setInterval(() => {}, 60_000);
  let crashed = false;
  const stopCrashWatch = deps.onCrash?.(() => {
    crashed = true;
    interrupt.abort();
  });
  try {
    const progress = progressReporter(err);
    const internal = reason('The command failed.', 'コマンドは失敗しました。');
    const observed: TrialSource = {};
    let result: ImportExecutionResult;
    try {
      result = await execute(command, deps, interrupt.signal, progress.report, err, progress.line, observed);
    } catch {
      result = failedResult(command, internal);
    }
    if (crashed) result = failedResult(command, internal);
    await progress.flushed();
    await print(out, command.json, result);
    const exit = EXIT_CODES[result.output.outcome];
    if (command.action === 'prepare' && command.reportFile !== undefined) {
      await writeTrialReport(command, command.reportFile, result, observed, deps, err).catch(() => {});
    }
    return exit;
  } finally {
    // What was queued while the command ran is dropped as well.
    await settled();
    clearInterval(keepAlive);
    stopCrashWatch?.();
    interrupt.stop();
    out.detach();
    err.detach();
    silenced.restore();
  }
}

type NotACommand = Exclude<ImportInvocation, { kind: 'command' }>;

/** Help and argument errors: nothing is loaded. */
async function reportInvocation(invocation: NotACommand, deps: Pick<ImportDeps, 'out'>): Promise<ImportExit> {
  const out = createImportWriter(deps.out, deps.out.write.bind(deps.out) as never);
  try {
    if (invocation.kind === 'help') {
      await out.write(invocation.text);
      return 0;
    }
    const { action, lang, json, reason: description } = invocation;
    const next = reason(
      `See \`crowi-admin import${action ? ` ${action}` : ''} --help\`.`,
      `\`crowi-admin import${action ? ` ${action}` : ''} --help\` を確かめてください。`,
    );
    await print(out, json, localResult(action, lang, 'invalid', 'import.cli.invalid_input', description, next));
    return 2;
  } finally {
    await settled();
    out.detach();
  }
}

/** Runs a parsed command line, whatever it is. */
export function runImportInvocation(invocation: ImportInvocation, deps: ImportDeps): Promise<ImportExit> {
  return invocation.kind === 'command' ? runImport(invocation.command, deps) : reportInvocation(invocation, deps);
}

function processDeps(): ImportDeps {
  const listen =
    (...events: string[]) =>
    (listener: () => void) => {
      for (const event of events) process.on(event, listener);
      return () => {
        for (const event of events) process.removeListener(event, listener);
      };
    };
  return {
    cwd: process.cwd(),
    env: process.env,
    loadSource: () => loadImportSourceApi(process.cwd()),
    loadTarget: () => loadImportTargetApi(process.cwd()),
    get stdin() {
      return process.stdin;
    },
    out: process.stdout,
    err: process.stderr,
    onSigint: listen('SIGINT'),
    onCrash: (listener) => {
      // A stray rejection leaves the command running; a stray exception fails it.
      const stopRejections = listen('unhandledRejection')(() => {});
      const stopExceptions = listen('uncaughtException')(listener);
      return () => {
        stopRejections();
        stopExceptions();
      };
    },
  };
}

/** Run in this process and end it, with nothing a plugin does on the way out printed. */
async function runInProcess(invocation: ImportInvocation): Promise<never> {
  // As `createProgram` does: a dependency's DeprecationWarning is not for the operator.
  process.noDeprecation = true;
  // Nothing is written outside `--out`: jiti, which loads the Markdown parser, would cache its output on disk.
  process.env.JITI_FS_CACHE = 'false';
  const code = await runImportInvocation(invocation, processDeps());
  process.removeAllListeners('exit');
  suppressProcessOutput(process.stdout, process.stderr);
  process.exit(code);
}

/** The entry of `bin.ts` for `crowi-admin import …`. */
export const runImportBin = (argv: readonly string[]): Promise<never> => runInProcess(parseImportInvocation(argv));
