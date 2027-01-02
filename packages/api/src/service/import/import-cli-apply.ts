/**
 * `crowi-admin import apply | verify`: the confirmation of the plan to write, the calls of the core that write and finish
 * it, the screens and the exit of each. The target is reached through ports the caller opens, so that nothing connects
 * before the operator has confirmed. This module writes nothing itself; while the core writes, it only reads the run
 * record to tell how far it is.
 */
import path from 'node:path';
import type { ImportRunRecord, ImportRunRepository } from 'src/repository/import-run-repository';
import { TARGET_REASONS } from './import-cli-plan';
import { countClaimExceptionPages, type FixedText, type PlanLanguage } from './import-cli-plan-text';
import { claimNextLine, discardNextLine, nextLine } from './import-cli-runs';
import { formatImportFinishReport } from './import-finish-report';
import { formatImportRunReport, type ImportRunReport } from './import-run-report';
import { applyImport, finishImport, type ImportFinishResult, type ImportRunContext, type ImportRunInput, verifyFinishedImport } from './maintenance';
import { parseAccessDetails } from './plan-access-codec';
import { ImportPlanError, readImportPlanFile } from './plan-file';
import { safe } from './plan-report-text';
import { TargetIdSchema } from './plan-types';

export type ImportApplyCommand = { json: boolean; lang: PlanLanguage; dir: string; planFile: string } & (
  | { action: 'apply'; acceptedDigest: string; yes: boolean }
  | { action: 'verify' }
);

export type ImportApplyContext = {
  cwd: string;
  signal: AbortSignal;
  progress: (stage: string, completed: number) => undefined;
  line: (text: string) => undefined;
  confirm?: (summary: string, question: string) => Promise<boolean>;
};

export type ImportApplyPorts = {
  identify(): Promise<{ projectDir: string; databaseName: string; storageDriver: string }>;
  connect(): Promise<{ context: ImportRunContext; close(): Promise<void> }>;
};

type Outcome = 'done' | 'failed' | 'invalid' | 'interrupted';

export type ImportApplyExecutionResult = {
  output: {
    version: 1;
    command: ImportApplyCommand['action'];
    outcome: Outcome;
    code: string;
    report: object | null;
    restartAllowed: boolean;
    nextAction: 'rebuild-then-start' | null;
  };
  humanText: string;
};

const DONE = 'import.cli.done';
const FAILED = 'import.cli.failed';
const INVALID_INPUT = 'import.cli.invalid_input';
const INTERRUPTED = 'import.cli.interrupted';

const PROGRESS_INTERVAL_MS = 10_000;

const text = (en: string, ja: string): FixedText => ({ en, ja });

function result(
  command: ImportApplyCommand,
  outcome: Outcome,
  code: string,
  report: object | null,
  lines: string[],
  restartAllowed = false,
): ImportApplyExecutionResult {
  return {
    output: {
      version: 1,
      command: command.action,
      outcome,
      code,
      report,
      restartAllowed,
      nextAction: restartAllowed ? 'rebuild-then-start' : null,
    },
    humanText: [`crowi-admin: import ${command.action}`, ...lines].join('\n'),
  };
}

/** A screen of fixed sentences only: what happened, its code and what to do. */
function fixedResult(
  command: ImportApplyCommand,
  outcome: Outcome,
  code: string,
  description: FixedText,
  next: FixedText,
  report: object | null = null,
): ImportApplyExecutionResult {
  const { lang } = command;
  return result(command, outcome, code, report, [description[lang], `code: ${code}`, nextLine(lang, next)]);
}

const notConfirmed = (command: ImportApplyCommand): ImportApplyExecutionResult =>
  fixedResult(
    command,
    'invalid',
    INVALID_INPUT,
    text('Not confirmed. Nothing was changed.', '確認されなかったため、何も変えていません。'),
    text(
      'Check that the writers are stopped and the backup exists, then run the command again.',
      '停止とバックアップを確かめてから、コマンドをもう一度実行してください。',
    ),
  );

const otherDigest = (command: ImportApplyCommand): ImportApplyExecutionResult =>
  fixedResult(
    command,
    'invalid',
    'plan-io-invalid',
    text('The SHA-256 of the plan file differs from --accept. Nothing was changed.', '計画の file の SHA-256 が --accept の値と違います。何も変えていません。'),
    text('Pass the SHA-256 that `crowi-admin import plan` printed.', '`crowi-admin import plan` が表示した SHA-256 を指定してください。'),
  );

const interrupted = (command: ImportApplyCommand): ImportApplyExecutionResult =>
  fixedResult(
    command,
    'interrupted',
    INTERRUPTED,
    text('Interrupted. Nothing was changed.', '中断しました。何も変えていません。'),
    text('Run the command again.', 'コマンドをもう一度実行してください。'),
  );

/** A failure before the core was called. */
function failureBeforeRun(command: ImportApplyCommand, error: unknown, signal: AbortSignal): ImportApplyExecutionResult {
  if (signal.aborted) return interrupted(command);
  if (error instanceof ImportPlanError && error.code === 'target-not-ready') {
    return fixedResult(
      command,
      'failed',
      error.code,
      text('The wiki could not be opened. Nothing was changed.', '移行先の wiki を開けませんでした。何も変えていません。'),
      TARGET_REASONS[error.reason] ?? TARGET_REASONS['read-failure'],
    );
  }
  if (error instanceof ImportPlanError && error.code === 'plan-io-invalid') {
    return fixedResult(
      command,
      'invalid',
      error.code,
      text('The plan file could not be read. Nothing was changed.', '計画の file を読めません。何も変えていません。'),
      text('Check the file given to --plan.', '--plan の file を確かめてください。'),
    );
  }
  return fixedResult(
    command,
    'failed',
    FAILED,
    text('The command failed.', 'コマンドは失敗しました。'),
    text('Run the command again.', 'コマンドをもう一度実行してください。'),
  );
}

/** The core may have written before it threw, so this does not say that nothing was changed. */
const failureOfRun = (command: ImportApplyCommand): ImportApplyExecutionResult =>
  fixedResult(
    command,
    'failed',
    FAILED,
    text('The command failed.', 'コマンドは失敗しました。'),
    text(
      'Check the state with `crowi-admin import status`, then run the command again.',
      '`crowi-admin import status` で状態を確かめてから、コマンドをもう一度実行してください。',
    ),
  );

const targetNotReady = (error: unknown): never => {
  throw error instanceof ImportPlanError && error.code === 'target-not-ready' ? error : new ImportPlanError('target-not-ready', 'read-failure');
};

// --- the plan to confirm ----------------------------------------------------

/** What the confirmation needs of the plan. The whole plan is checked by the core. */
function factsOfPlan(bytes: Buffer): { runId: string; claimPages: number } {
  try {
    const plan = JSON.parse(bytes.toString('utf8'));
    const details = parseAccessDetails(plan.permissions.value.details);
    if (details.stage !== 'final') throw new Error('not a final plan');
    return { runId: TargetIdSchema.parse(plan.runId), claimPages: countClaimExceptionPages(details.existingIncreases) };
  } catch {
    throw new ImportPlanError('plan-io-invalid', 'invalid');
  }
}

const QUESTION = text(
  'All API replicas and other writers must be stopped, and a consistent database and attachment backup must exist. Continue? [y/N]',
  'すべての API replica とほかの書き込み元を停止し、DB と添付の整合したバックアップを取ってから続けてください。続けますか? [y/N]',
);

const shown = (value: string): string => safe(value).replace(/[\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`);

function summaryOf(command: ImportApplyCommand, target: Awaited<ReturnType<ImportApplyPorts['identify']>>, claimPages: number): string {
  const ja = command.lang === 'ja';
  return [
    `crowi-admin: import ${command.action}`,
    ja ? '移行先を確かめてください。' : 'Check the target.',
    `  runner project: ${shown(target.projectDir)}`,
    `  ${ja ? 'データベース' : 'database'}: ${shown(target.databaseName)}`,
    `  ${ja ? 'storage の driver' : 'storage driver'}: ${shown(target.storageDriver)}`,
    ...(claimPages === 0
      ? []
      : [
          ja
            ? `共有リンクで開いたことがある人の権限が、計画の報告の一般の結果と違う既存ページが ${claimPages} 件あります。一覧は \`crowi-admin import plan\` の \`--json\` の報告で確かめてください。`
            : `Existing pages that give people who opened a share link a different level than the general result in the plan report: ${claimPages}. See the \`--json\` report of \`crowi-admin import plan\` for the list.`,
        ]),
  ].join('\n');
}

// --- progress of the writing ------------------------------------------------

/**
 * Reads the run record while `applyImport` works and tells the steps it has finished. A read that fails changes nothing.
 * The returned function ends the timer and waits for the read in flight, so that the connection can be closed.
 */
function watchWriting(input: {
  runs: ImportRunRepository;
  runId: string;
  planDigest: string;
  lang: PlanLanguage;
  line: ImportApplyContext['line'];
}): () => Promise<void> {
  const { runs, runId, planDigest, lang, line } = input;
  let reading: Promise<void> | null = null;
  let ended = false;
  let shownSteps: number | null = null;

  const show = (row: ImportRunRecord | null) => {
    if (ended || !row || row.planDigest !== planDigest) return;
    if (row.state !== 'unstarted' && row.state !== 'writing') return;
    const { completedSteps } = row;
    if (completedSteps === shownSteps) return;
    shownSteps = completedSteps;
    const { totalSteps } = row.summary;
    if (totalSteps - completedSteps === 1) {
      line(
        lang === 'ja'
          ? '書き込みが終わりました。保存した内容を照合しています。大きい取り込みでは数分以上かかります。'
          : 'Writing is done. Checking everything that was saved. This can take several minutes or more for a large import.',
      );
      return;
    }
    const [done, total] = [completedSteps, totalSteps].map((n) => n.toLocaleString('en-US'));
    line(lang === 'ja' ? `書き込み ${done}/${total} step` : `Writing: ${done} of ${total} steps`);
  };

  const timer = setInterval(() => {
    reading ??= (async () => show(await runs.read(runId)))()
      .catch(() => undefined)
      .finally(() => {
        reading = null;
      });
  }, PROGRESS_INTERVAL_MS);

  return async () => {
    clearInterval(timer);
    ended = true;
    await reading;
  };
}

// --- results of the core ----------------------------------------------------

/** The codes an `apply` stops on before writing, after which the unstarted record can be discarded. */
const DISCARDABLE: ReadonlySet<string> = new Set(['different-plan', 'source-already-used', 'target-changed']);

function nextAfterStop(command: ImportApplyCommand, code: string, run: ImportRunReport): FixedText | null {
  const claim = claimNextLine(run);
  if (claim) return claim;
  const discardable = command.action === 'apply' && DISCARDABLE.has(code) && run.state === 'unstarted' && !run.claim;
  return discardable ? discardNextLine(run.runId ?? '<id>') : null;
}

function stoppedResult(command: ImportApplyCommand, code: string, report: object, run: ImportRunReport, body: string): ImportApplyExecutionResult {
  const outcome: Outcome = code === 'interrupted' ? 'interrupted' : code === 'input-invalid' ? 'invalid' : 'failed';
  const next = nextAfterStop(command, code, run);
  return result(command, outcome, code, report, [body, `code: ${code}`, ...(next ? [nextLine(command.lang, next)] : [])]);
}

function finishedResult(command: ImportApplyCommand, finished: ImportFinishResult): ImportApplyExecutionResult {
  const { report } = finished;
  const { lang } = command;
  if (finished.kind !== 'stopped') {
    return result(command, 'done', DONE, report, [formatImportFinishReport(report, lang)], report.startupEligible);
  }
  // A plan that was only never applied is not to be answered with the sentences about a run.
  if (command.action === 'verify' && finished.code === 'run-missing') {
    return fixedResult(
      command,
      'invalid',
      finished.code,
      text(
        'There is no run record for this plan. It has not been applied, or the record was discarded.',
        'この計画の実行記録はありません。まだ適用していないか、記録が破棄されています。',
      ),
      text(
        'Check the file given to --plan. If it has not been applied yet, apply it with `crowi-admin import apply`.',
        '--plan の file を確かめてください。まだ適用していなければ、`crowi-admin import apply` で適用してください。',
      ),
      report,
    );
  }
  return stoppedResult(command, finished.code, report, report.run, formatImportFinishReport(report, lang));
}

async function runApply(
  command: ImportApplyCommand,
  context: ImportApplyContext,
  run: ImportRunContext,
  input: ImportRunInput,
  runId: string,
): Promise<ImportApplyExecutionResult> {
  context.progress('apply', 0);
  const stopWatching = watchWriting({ runs: run.runs, runId, planDigest: input.planDigest, lang: command.lang, line: context.line });
  let applied: Awaited<ReturnType<typeof applyImport>>;
  try {
    applied = await applyImport(input, run);
  } finally {
    await stopWatching();
  }
  if (applied.kind === 'stopped' && applied.code !== 'already-written') {
    return stoppedResult(command, applied.code, applied.report, applied.report, formatImportRunReport(applied.report, command.lang));
  }
  context.progress('finish', 0);
  return finishedResult(command, await finishImport(input, run, applied.handoff));
}

/** One command. It does not throw: every failure is a result with a fixed code. */
export async function runImportApplyCommand(
  command: ImportApplyCommand,
  context: ImportApplyContext,
  ports: ImportApplyPorts,
): Promise<ImportApplyExecutionResult> {
  const { signal, cwd } = context;
  const bundleDir = path.resolve(cwd, command.dir);
  const planFile = path.resolve(cwd, command.planFile);
  let connection: Awaited<ReturnType<ImportApplyPorts['connect']>> | undefined;
  let called = false;
  try {
    signal.throwIfAborted();
    // The file is read once and its bytes are not kept while the operator decides.
    let planDigest: string;
    let runId = '';
    if (command.action === 'apply') {
      let facts: ReturnType<typeof factsOfPlan>;
      {
        const { bytes, digest } = await readImportPlanFile(planFile, signal);
        if (digest !== command.acceptedDigest) return otherDigest(command);
        planDigest = digest;
        facts = factsOfPlan(bytes);
      }
      runId = facts.runId;
      const target = await ports.identify().catch(targetNotReady);
      signal.throwIfAborted();
      const approved = (await context.confirm?.(summaryOf(command, target, facts.claimPages), QUESTION[command.lang])) === true;
      // `confirm` answers no to a Ctrl-C too, which is not to be reported as a refusal.
      if (signal.aborted) return interrupted(command);
      if (!approved) return notConfirmed(command);
    } else {
      ({ digest: planDigest } = await readImportPlanFile(planFile, signal));
    }

    signal.throwIfAborted();
    connection = await ports.connect().catch(targetNotReady);
    signal.throwIfAborted();

    const input: ImportRunInput = { bundleDir, planFile, planDigest, stopSignal: signal };
    called = true;
    if (command.action === 'verify') {
      context.progress('verify', 0);
      return finishedResult(command, await verifyFinishedImport(input, connection.context));
    }
    return await runApply(command, context, connection.context, input, runId);
  } catch (error) {
    return called ? failureOfRun(command) : failureBeforeRun(command, error, signal);
  } finally {
    await connection?.close().catch(() => undefined);
  }
}
