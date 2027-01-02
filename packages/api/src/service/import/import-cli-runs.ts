/**
 * `crowi-admin import status | recover | discard`: what an operator sees of the import runs of a wiki, how a claim left
 * behind is released, and how a run that never started writing is removed. The target is reached through a port the
 * caller opens, and the caller asks the operator before anything is changed.
 */

import { TARGET_REASONS } from './import-cli-plan';
import type { FixedText, PlanLanguage } from './import-cli-plan-text';
import { formatImportRunReport, type ImportRunOutcome, type ImportRunReport, type ImportStatusReport } from './import-run-report';
import { discardUnstartedImport, type ImportRunReadContext, readImportStatus, recoverImportClaim } from './maintenance';
import { ImportPlanError } from './plan-file';

export type ImportRunsCommand = { json: boolean; lang: PlanLanguage } & (
  | { action: 'status'; runId?: string }
  | { action: 'recover'; runId: string; token: string; yes: boolean }
  | { action: 'discard'; runId: string; yes: boolean }
);

export type ImportRunsContext = { signal: AbortSignal; confirm: (summary: string, question: string) => Promise<boolean> };

export type ImportRunsConnection = { context: ImportRunReadContext; close(): Promise<void> };

export type ImportRunsPorts = { connect(): Promise<ImportRunsConnection> };

type Outcome = 'done' | 'failed' | 'invalid' | 'interrupted';

export type ImportRunsExecutionResult = {
  output: {
    version: 1;
    command: ImportRunsCommand['action'];
    outcome: Outcome;
    code: string;
    report: object | null;
    restartAllowed: false;
    nextAction: null;
  };
  humanText: string;
};

const DONE = 'import.cli.done';
const FAILED = 'import.cli.failed';
const INVALID_INPUT = 'import.cli.invalid_input';
const INTERRUPTED = 'import.cli.interrupted';

const text = (en: string, ja: string): FixedText => ({ en, ja });
export const nextLine = (lang: PlanLanguage, next: FixedText) => `${lang === 'ja' ? '次に行うこと' : 'Next'}: ${next[lang]}`;

const QUESTION = {
  recover: text(
    'Release this claim? Confirm that the process shown has ended and none of its database or storage I/O is still running. [y/N]',
    'この占有を解除します。表示された process が終了し、DB と storage への読み書きが残っていないことを確かめましたか? [y/N]',
  ),
  discard: text('Discard this run record? [y/N]', 'この実行記録を破棄します。よろしいですか? [y/N]'),
};

function result(command: ImportRunsCommand, outcome: Outcome, code: string, report: object | null, lines: string[]): ImportRunsExecutionResult {
  return {
    output: { version: 1, command: command.action, outcome, code, report, restartAllowed: false, nextAction: null },
    humanText: [`crowi-admin: import ${command.action}`, ...lines].join('\n'),
  };
}

/** A screen of fixed sentences only: what happened, its code and what to do. */
function fixedResult(
  command: ImportRunsCommand,
  outcome: Outcome,
  code: string,
  description: FixedText,
  next: FixedText,
  report: object | null = null,
): ImportRunsExecutionResult {
  const { lang } = command;
  return result(command, outcome, code, report, [description[lang], `code: ${code}`, nextLine(lang, next)]);
}

const missingRun = (command: ImportRunsCommand, report: object): ImportRunsExecutionResult =>
  fixedResult(
    command,
    'invalid',
    'run-missing',
    text('There is no run record with that ID.', '指定した実行記録はありません。'),
    text('check the run ID with `crowi-admin import status`.', '`crowi-admin import status` で実行記録の ID を確かめてください。'),
    report,
  );

const notConfirmed = (command: ImportRunsCommand): ImportRunsExecutionResult =>
  fixedResult(
    command,
    'invalid',
    INVALID_INPUT,
    text('Not confirmed. Nothing was changed.', '確認されなかったため、何も変えていません。'),
    text('check the run and run the command again.', '内容を確かめてから、コマンドをもう一度実行してください。'),
  );

const interrupted = (command: ImportRunsCommand): ImportRunsExecutionResult =>
  fixedResult(
    command,
    'interrupted',
    INTERRUPTED,
    text('Interrupted. Nothing was changed.', '中断しました。何も変えていません。'),
    text('run the command again.', 'コマンドをもう一度実行してください。'),
  );

function failureOfError(command: ImportRunsCommand, error: unknown, signal: AbortSignal): ImportRunsExecutionResult {
  if (signal.aborted) return interrupted(command);
  if (error instanceof ImportPlanError && error.code === 'target-not-ready') {
    return fixedResult(
      command,
      'failed',
      error.code,
      text('The wiki could not be read.', '移行先の wiki を読めませんでした。'),
      TARGET_REASONS[error.reason] ?? TARGET_REASONS['read-failure'],
    );
  }
  return fixedResult(
    command,
    'failed',
    FAILED,
    text('The command failed.', 'コマンドは失敗しました。'),
    text('run the command again.', 'コマンドをもう一度実行してください。'),
  );
}

/** What to do about a claim whose process is not seen running. */
export function claimNextLine(report: ImportRunReport): FixedText | null {
  if (report.claim?.processState !== 'ended' && report.claim?.processState !== 'unknown') return null;
  const runId = report.runId ?? '<id>';
  const statusCommand = `crowi-admin import status --run ${runId} --json`;
  const recover = `crowi-admin import recover --run ${runId} --token <token>`;
  return text(
    `take \`claim.oldToken\` from \`${statusCommand}\`, then run \`${recover}\`.`,
    `\`${statusCommand}\` の \`claim.oldToken\` を控え、\`${recover}\` を実行してください。`,
  );
}

/** How to remove a run record that never started writing. */
export function discardNextLine(runId: string): FixedText {
  const discard = `crowi-admin import discard --run ${runId}`;
  return text(`to make a new plan, remove this record with \`${discard}\`.`, `計画を作り直す場合は \`${discard}\` でこの記録を消してください。`);
}

/** What to do about one run, told after its report. A refusal of `recover` or `discard` never suggests discarding. */
function nextOfReport(command: ImportRunsCommand, report: ImportRunReport, refused: boolean): FixedText | null {
  const runId = report.runId ?? '<id>';
  const statusCommand = `crowi-admin import status --run ${runId} --json`;
  if (command.action === 'recover' && report.code === 'claim-lost' && refused) {
    return text(
      `there is no claim, or the token is not the current one. Check \`claim.oldToken\` in \`${statusCommand}\`.`,
      `占有が無いか、token が今の占有と違います。\`${statusCommand}\` の \`claim.oldToken\` を確かめてください。`,
    );
  }
  const claim = claimNextLine(report);
  if (claim) return claim;
  if (!refused && !report.claim && report.state === 'unstarted') return discardNextLine(runId);
  return null;
}

function reportLines(command: ImportRunsCommand, report: ImportRunReport, options: { outcome?: ImportRunOutcome; code?: string }): string[] {
  const { lang } = command;
  const next = nextOfReport(command, report, options.code !== undefined);
  return [
    formatImportRunReport(report, lang, options.outcome),
    ...(options.code === undefined ? [] : [`code: ${options.code}`]),
    ...(next === null ? [] : [nextLine(lang, next)]),
  ];
}

function statusResult(command: ImportRunsCommand & { action: 'status' }, status: ImportStatusReport): ImportRunsExecutionResult {
  const { runs } = status;
  const unreadable = runs.find((run) => run.state === 'unknown');
  if (command.runId !== undefined && runs[0]?.code === 'run-missing') return missingRun(command, status);
  if (runs.length === 0) {
    return result(command, 'done', DONE, status, [text('There is no import run record.', '取り込みの実行記録はありません。')[command.lang]]);
  }
  const lines = runs.flatMap((report, i) => [...(i === 0 ? [] : ['']), ...reportLines(command, report, {})]);
  return unreadable ? result(command, 'failed', unreadable.code ?? FAILED, status, lines) : result(command, 'done', DONE, status, lines);
}

function stoppedResult(command: ImportRunsCommand, code: string, report: ImportRunReport): ImportRunsExecutionResult {
  if (code === 'run-missing') return missingRun(command, report);
  return result(command, 'failed', code, report, reportLines(command, report, { code }));
}

async function change(
  command: ImportRunsCommand & { action: 'recover' | 'discard' },
  context: ImportRunsContext,
  runs: ImportRunReadContext,
): Promise<ImportRunsExecutionResult> {
  const { runId, lang } = command;
  const { signal } = context;
  const [current] = (await readImportStatus({ runId }, runs)).runs;
  signal.throwIfAborted();
  if (current.state === 'absent') return missingRun(command, current);
  if (current.state === 'unknown') return stoppedResult(command, current.code ?? FAILED, current);

  const approved = await context.confirm(formatImportRunReport(current, lang), QUESTION[command.action][lang]);
  if (signal.aborted) return interrupted(command);
  if (!approved) return notConfirmed(command);

  // The token the operator typed, not the one just read: comparing the two is what guards a claim taken since.
  const outcome =
    command.action === 'recover'
      ? await recoverImportClaim({ runId, oldToken: command.token, confirmProcessEnded: true }, runs)
      : await discardUnstartedImport({ runId }, runs);
  if (outcome.kind === 'stopped') return stoppedResult(command, outcome.code, outcome.report);
  return result(command, 'done', DONE, outcome.report, reportLines(command, outcome.report, { outcome: outcome.kind }));
}

/** One command. It does not throw: every failure is a result with a fixed code. */
export async function runImportRunsCommand(command: ImportRunsCommand, context: ImportRunsContext, ports: ImportRunsPorts): Promise<ImportRunsExecutionResult> {
  const { signal } = context;
  let connection: ImportRunsConnection | undefined;
  try {
    signal.throwIfAborted();
    connection = await ports.connect();
    signal.throwIfAborted();
    if (command.action !== 'status') return await change(command, context, connection.context);
    const status = await readImportStatus({ runId: command.runId }, connection.context);
    signal.throwIfAborted();
    return statusResult(command, status);
  } catch (error) {
    return failureOfError(command, error, signal);
  } finally {
    await connection?.close().catch(() => undefined);
  }
}
