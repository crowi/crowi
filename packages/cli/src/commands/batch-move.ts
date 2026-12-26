import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import {
  type BatchMoveEntry,
  type BatchMovePreview,
  BatchMovePreviewSchema,
  type BatchMoveResult,
  type BatchMoveReverse,
  BatchMoveReverseSchema,
} from '@crowi/api-contract';
import type { Command } from 'commander';

import type { GlobalOptions } from '../cli';
import {
  currentProfile,
  driveBatchMove,
  invalid,
  mappingFormatOf,
  parseMapping,
  readResumeFile,
  removeResumeFile,
  renderBatchPreview,
  renderReverseNotes,
  type ResumeFile,
  writeResumeFile,
} from '../lib/batch-move';
import { readStdin } from '../lib/body-input';
import type { Profile } from '../lib/config';
import { idempotencyKeyFor } from '../lib/hierarchy';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { info, render } from '../lib/output';
import { requireProfile, rethrowNewerEndpointHint } from './_shared';

interface BatchMoveOptions {
  reverse?: string;
  resume?: string;
  preview?: boolean;
  printTable?: boolean;
  yes?: boolean;
}

interface Session {
  profile: Profile;
  globals: GlobalOptions;
  options: BatchMoveOptions;
}

/** What the user must see even under `--quiet`: it says what will happen, or how to go on. */
const say = (text: string): void => {
  process.stderr.write(`${text}\n`);
};

const rowCount = (count: number): string => `${count} ${count === 1 ? 'row' : 'rows'}`;

const TOO_LARGE_REVERSE_HINT =
  'Save the table with --print-table and split its rows into several files, or move one large folder back with `crowi mv --recursive`.';

async function readTable(source: string): Promise<BatchMoveEntry[]> {
  let text: string;
  try {
    text = source === '-' ? await readStdin() : await readFile(source, 'utf8');
  } catch (err) {
    throw invalid(`cannot read ${source}: ${(err as Error).message}`);
  }
  return parseMapping(text, mappingFormatOf(source, text));
}

async function requestPreview(session: Session, moves: BatchMoveEntry[]): Promise<BatchMovePreview> {
  const body = await authedFetch(currentProfile(session.profile), 'POST', '/pages/batch-moves/preview', { json: { moves } }).catch((err: unknown) => {
    if (session.options.reverse !== undefined && err instanceof CliError && err.apiCode === 'BATCH_MOVE_TOO_LARGE') {
      throw new CliError(`${err.message}\n${TOO_LARGE_REVERSE_HINT}`, { exitCode: err.exitCode, apiCode: err.apiCode, status: err.status });
    }
    return rethrowNewerEndpointHint(err, 'batch-move');
  });
  const preview = BatchMovePreviewSchema.safeParse(body);
  if (!preview.success) throw new CliError('the server answered the preview with something unexpected');
  return preview.data;
}

/** Preview a table and show it; a table that cannot run ends the command with exit 5. */
async function previewTable(session: Session, moves: BatchMoveEntry[]): Promise<BatchMovePreview> {
  const { options, globals } = session;
  const preview = await requestPreview(session, moves);
  const blocked = !preview.canExecute || preview.conflicts.length > 0 || preview.previewToken === null;
  if (globals.json) {
    if (options.preview || blocked) render(preview, undefined, globals);
  } else if (options.preview) {
    process.stdout.write(`${renderBatchPreview(preview)}\n`);
  } else if (blocked || !options.yes || !globals.quiet) {
    say(renderBatchPreview(preview));
  }
  if (blocked) throw new CliError('the batch has conflicts and was not run', { exitCode: EXIT.CONFLICT });
  return preview;
}

async function confirm(session: Session, question: string): Promise<void> {
  const { options, globals } = session;
  if (options.yes) return;
  if (globals.json || process.stdin.isTTY !== true) throw invalid('pass --yes to run without a confirmation prompt (nothing was sent)');
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question(`${question} [y/N] `).finally(() => prompt.close());
  if (!/^y(es)?$/i.test(answer.trim())) throw new CliError('aborted; nothing was sent');
}

/** Send a saved batch and follow it to its end, keeping the resume file unless the outcome is settled. */
async function runBatch(session: Session, file: ResumeFile, path: string, resumed: boolean): Promise<BatchMoveResult> {
  const { profile, globals } = session;
  const outcome = await driveBatchMove({ profile, file, resumed });
  if (outcome.kind === 'succeeded') {
    removeResumeFile(path);
    info(`To move these pages back: crowi batch-move --reverse ${outcome.result.operationId}`, globals);
    return outcome.result;
  }
  if (outcome.kind === 'rejected') {
    removeResumeFile(path);
    throw new CliError(outcome.message);
  }
  if (globals.json) {
    render({ outcome: 'pending', operationId: outcome.operationId, idempotencyKey: file.idempotencyKey, resumeFile: path }, undefined, globals);
  }
  say(
    [
      outcome.operationId ? `Operation: ${outcome.operationId}` : 'The server did not say whether it accepted the batch.',
      `Idempotency-Key: ${file.idempotencyKey}`,
      `To continue: crowi batch-move --resume ${path}`,
    ].join('\n'),
  );
  throw new CliError(`batch move not finished: ${outcome.message}`);
}

/** Save the request before it is sent, so it can be continued with the same body and key. */
async function executeTable(session: Session, moves: BatchMoveEntry[], previewToken: string): Promise<BatchMoveResult> {
  const idempotencyKey = idempotencyKeyFor({}, session.globals);
  const file: ResumeFile = { version: 1, endpoint: session.profile.endpoint, idempotencyKey, moves, previewToken };
  return runBatch(session, file, writeResumeFile(file), false);
}

const renderResult = (result: BatchMoveResult, globals: GlobalOptions, rows?: number): void => {
  render(
    result,
    () => `Moved ${result.counts.moved} pages (operation ${result.operationId}).${rows === undefined ? '' : ` Returned ${rowCount(rows)} in total.`}`,
    globals,
  );
};

async function fetchReverse(session: Session, operationId: string): Promise<BatchMoveReverse> {
  const path = `/pages/batch-moves/${encodeURIComponent(operationId)}/reverse`;
  const body = await authedFetch(currentProfile(session.profile), 'GET', path).catch((err: unknown) => {
    if (err instanceof CliError && err.status === 404) {
      throw new CliError('no batch of this id can be reversed: it does not exist or you did not run it (the server may also be older than this command)', {
        exitCode: EXIT.NOT_FOUND,
        apiCode: err.apiCode,
        status: err.status,
      });
    }
    throw err;
  });
  const reverse = BatchMoveReverseSchema.safeParse(body);
  if (!reverse.success) throw new CliError('the server answered the reverse table with something unexpected');
  return reverse.data;
}

/** A preview that moves a different number of pages than the table described means the contents changed since. */
function assertCountsMatch(reverse: BatchMoveReverse, preview: BatchMovePreview): void {
  for (const entry of reverse.entries) {
    const expected = entry.form === 'folder' ? entry.pageCount : 1;
    for (const index of entry.moveIndexes) {
      if (preview.entries.find((row) => row.index === index)?.pageCount !== expected) {
        throw new CliError('the pages changed since the reverse table was fetched; run the command again', { exitCode: EXIT.CONFLICT });
      }
    }
  }
}

/** Move a batch back, one table of at most 100 rows at a time, until the server has nothing more to return. */
async function reverseBatch(session: Session, operationId: string): Promise<void> {
  const { options, globals } = session;
  let previousRemaining: number | null = null;
  let returned = 0;
  let last: BatchMoveResult | undefined;
  try {
    for (;;) {
      const reverse = await fetchReverse(session, operationId);
      if (reverse.moves.length === 0) {
        if (previousRemaining !== null) break;
        say(renderReverseNotes(reverse));
        throw new CliError('there is nothing to move back', { exitCode: EXIT.NOT_FOUND });
      }
      say(renderReverseNotes(reverse));
      if (options.printTable) {
        process.stdout.write(`${JSON.stringify({ moves: reverse.moves }, null, 2)}\n`);
        if (reverse.remaining > 0) say(`${reverse.remaining} more rows are not in this table. Fetch it again after running this one.`);
        return;
      }

      const preview = await previewTable(session, reverse.moves);
      if (options.preview) return;
      assertCountsMatch(reverse, preview);

      const total = reverse.moves.length + reverse.remaining;
      if (previousRemaining === null) {
        const rounds = reverse.remaining > 0 ? `${total} rows in all, ${reverse.moves.length} at a time` : rowCount(total);
        await confirm(session, `Move back ${rounds}?`);
      } else if (total > previousRemaining) {
        if (options.yes) {
          throw new CliError(`there are more rows to move back than before (${total}, expected at most ${previousRemaining})`, { exitCode: EXIT.CONFLICT });
        }
        await confirm(session, `There are now ${total} rows to move back, more than before. Continue?`);
      }

      last = await executeTable(session, reverse.moves, preview.previewToken as string);
      returned += reverse.moves.length;
      previousRemaining = reverse.remaining;
      if (reverse.remaining === 0) break;
    }
  } catch (err) {
    if (returned > 0)
      say(`${rowCount(returned)} ${returned === 1 ? 'was' : 'were'} moved back. Run \`crowi batch-move --reverse ${operationId}\` again to continue.`);
    throw err;
  }
  if (last) renderResult(last, globals, returned);
}

/**
 * `crowi batch-move <file>` — move many pages by a mapping table (`/pages/batch-moves*`, `pages:write`): preview,
 * confirm, execute, and follow a batch that does not finish at once. `--reverse` takes the table from a finished
 * batch instead of a file; `--resume` continues from the file saved before a request was sent.
 */
export function registerBatchMove(program: Command): void {
  program
    .command('batch-move [file]')
    .description('Move many pages at once by a mapping table (CSV or JSON; `-` reads standard input)')
    .option('--reverse <operationId>', 'move a finished batch of yours back, using its reverse table instead of a file')
    .option('--resume <file>', 'continue an unfinished batch from its saved resume file')
    .option('--preview', 'only show what the batch would do (nothing is changed)')
    .option('--print-table', 'with --reverse: print the reverse table as JSON and stop')
    .option('--yes', 'do not ask for confirmation')
    .action(async (file: string | undefined, options: BatchMoveOptions, command: Command) => {
      if ([file, options.reverse, options.resume].filter((input) => input !== undefined).length !== 1) {
        throw invalid('give exactly one of a mapping file, --reverse <operationId> or --resume <file>');
      }
      if (options.printTable && options.reverse === undefined) throw invalid('--print-table goes with --reverse');
      if (options.preview && options.resume !== undefined) throw invalid('--preview cannot be used with --resume');

      const { profile, globals } = requireProfile(command);
      const session: Session = { profile, globals, options };

      if (options.reverse !== undefined) {
        await reverseBatch(session, options.reverse);
        return;
      }
      if (options.resume !== undefined) {
        const saved = readResumeFile(options.resume, profile.endpoint);
        const result = await runBatch(session, saved, options.resume, true);
        renderResult(result, globals);
        say('If this was part of a --reverse run, run the same --reverse command again to move the remaining rows back.');
        return;
      }

      const moves = await readTable(file as string);
      const preview = await previewTable(session, moves);
      if (options.preview) return;
      await confirm(session, `Move ${preview.limits.pages} pages (${rowCount(moves.length)})?`);
      renderResult(await executeTable(session, moves, preview.previewToken as string), globals);
    });
}
