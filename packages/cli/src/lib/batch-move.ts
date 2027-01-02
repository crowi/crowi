/**
 * The pieces of `crowi batch-move`: reading a mapping table (JSON or CSV), showing previews and reverse tables, the
 * resume file, and the execute loop that waits for a batch that did not finish in one request.
 */
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BATCH_MOVE_MAX_ENTRIES,
  BatchMoveBadRequestErrorSchema,
  type BatchMoveEntry,
  BatchMoveEntrySchema,
  BatchMovePendingSchema,
  type BatchMovePreview,
  type BatchMoveResult,
  BatchMoveResultSchema,
  type BatchMoveReverse,
  type BatchMoveReverseEntry,
  BatchMoveStatusSchema,
  IDEMPOTENCY_KEY_PATTERN,
  IdempotencyKeyRequiredErrorSchema,
  ValidationErrorSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import { getProfile, loadConfig, type Profile, stripTrailingSlash } from './config';
import { authedFetchWithStatus, CliError, EXIT, type HttpMethod } from './http';
import { isObjectId, normalisePath } from './page-ref';

/** How long one execute, including every wait and resend, is followed before it is left to `--resume`. */
export const BATCH_MOVE_WAIT_LIMIT_MS = 10 * 60 * 1000;

export const invalid = (message: string): CliError => new CliError(message, { exitCode: EXIT.INVALID });

// --- mapping tables --------------------------------------------------------

export type MappingFormat = 'csv' | 'json';

/** A file is CSV by its extension; standard input is JSON when its first character opens an array or object. */
export function mappingFormatOf(source: string, text: string): MappingFormat {
  if (source !== '-') return source.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
  return /^\uFEFF?\s*[[{]/.test(text) ? 'json' : 'csv';
}

export interface CsvRecord {
  /** The line the record starts on, for error messages. */
  line: number;
  cells: string[];
}

/** RFC 4180 with a BOM and CRLF tolerated: quoted cells may hold commas, newlines and `""`. Blank lines are skipped. */
export function parseCsv(input: string): CsvRecord[] {
  const text = input.replace(/^\uFEFF/, '');
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  let line = 1;
  let startLine = 1;

  const endCell = () => {
    cells.push(cell);
    cell = '';
    closed = false;
  };
  const endRecord = () => {
    const blank = cells.length === 0 && cell === '' && !closed;
    endCell();
    if (!blank) records.push({ line: startLine, cells });
    cells = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else {
        if (char === '\n') line += 1;
        cell += char;
      }
    } else if (char === ',') {
      endCell();
    } else if (char === '\n' || (char === '\r' && text[i + 1] === '\n')) {
      if (char === '\r') i += 1;
      endRecord();
      line += 1;
      startLine = line;
    } else if (closed) {
      throw invalid(`line ${line}: unexpected text after a closing quote`);
    } else if (char === '"' && cell === '') {
      quoted = true;
    } else {
      cell += char;
    }
  }
  if (quoted) throw invalid(`line ${startLine}: a quoted value is not closed`);
  if (cells.length > 0 || cell !== '' || closed) endRecord();
  return records;
}

const CSV_COLUMNS = ['source', 'to_path', 'include_descendants', 'create_redirect'] as const;
type CsvColumn = (typeof CSV_COLUMNS)[number];

const csvBoolean = (value: string, column: CsvColumn, line: number): boolean | undefined => {
  if (value === '') return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw invalid(`line ${line}: ${column} must be true, false or empty`);
};

function csvEntries(text: string): Array<{ label: string; value: unknown }> {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const columns = header.cells.map((name) => name.trim());
  const unknown = columns.filter((name) => !(CSV_COLUMNS as readonly string[]).includes(name));
  if (unknown.length > 0) throw invalid(`line ${header.line}: unknown column ${unknown.join(', ')} (the columns are ${CSV_COLUMNS.join(', ')})`);
  if (new Set(columns).size !== columns.length) throw invalid(`line ${header.line}: a column is named twice`);
  if (!columns.includes('source') || !columns.includes('to_path')) throw invalid(`line ${header.line}: the columns source and to_path are required`);

  return rows.map(({ line, cells }) => {
    if (cells.length !== columns.length) throw invalid(`line ${line}: expected ${columns.length} values, found ${cells.length}`);
    const get = (column: CsvColumn): string => cells[columns.indexOf(column)] ?? '';
    const source = get('source');
    const toPath = get('to_path');
    if (source === '' || toPath === '') throw invalid(`line ${line}: source and to_path must not be empty`);
    const includeDescendants = csvBoolean(get('include_descendants'), 'include_descendants', line);
    const createRedirect = csvBoolean(get('create_redirect'), 'create_redirect', line);
    return {
      label: `line ${line}`,
      value: {
        ...(isObjectId(source) ? { page_id: source } : { from_path: source }),
        to_path: toPath,
        ...(includeDescendants !== undefined ? { include_descendants: includeDescendants } : {}),
        ...(createRedirect !== undefined ? { create_redirect: createRedirect } : {}),
      },
    };
  });
}

function jsonEntries(text: string): Array<{ label: string; value: unknown }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw invalid(`the mapping table is not valid JSON: ${(err as Error).message}`);
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { moves?: unknown } | null)?.moves;
  if (!Array.isArray(list)) throw invalid('the JSON mapping table must be an array or { "moves": [...] }');
  return list.map((value, index) => ({ label: `row ${index + 1}`, value }));
}

/** Validate rows and the table's size. Paths get their leading slash, as every other command gives them. */
function checkEntries(rows: Array<{ label: string; value: unknown }>): BatchMoveEntry[] {
  const problems: string[] = [];
  const entries: BatchMoveEntry[] = [];
  for (const { label, value } of rows) {
    const parsed = BatchMoveEntrySchema.safeParse(value);
    if (!parsed.success) {
      problems.push(`${label}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'entry'}: ${issue.message}`).join('; ')}`);
      continue;
    }
    const entry = parsed.data;
    if ((entry.page_id === undefined) === (entry.from_path === undefined)) {
      problems.push(`${label}: give exactly one of page_id or from_path`);
      continue;
    }
    // normalisePath would turn an empty value into the root page.
    if (entry.from_path === '' || entry.to_path === '') {
      problems.push(`${label}: from_path and to_path must not be empty`);
      continue;
    }
    entries.push({
      ...entry,
      ...(entry.from_path !== undefined ? { from_path: normalisePath(entry.from_path) } : {}),
      to_path: normalisePath(entry.to_path),
    });
  }
  if (problems.length > 0) throw invalid(`invalid mapping table:\n  ${problems.join('\n  ')}`);
  if (rows.length === 0) throw invalid('the mapping table is empty');
  if (rows.length > BATCH_MOVE_MAX_ENTRIES) {
    throw invalid(
      `the mapping table has ${rows.length} rows; a batch takes at most ${BATCH_MOVE_MAX_ENTRIES}. Split it into several files and run them in order, or move a whole folder with one row (include_descendants).`,
    );
  }
  return entries;
}

export function parseMapping(text: string, format: MappingFormat): BatchMoveEntry[] {
  return checkEntries(format === 'csv' ? csvEntries(text) : jsonEntries(text));
}

// --- rendering --------------------------------------------------------------

export function renderBatchPreview(preview: BatchMovePreview): string {
  const lines = [preview.notice, `${preview.limits.entries} entries, ${preview.limits.pages} pages`];
  for (const entry of preview.entries) {
    const from = entry.source.path ?? entry.source.pageId ?? '(unknown)';
    lines.push(`#${entry.index} ${from} -> ${entry.toPath} (${entry.pageCount} pages${entry.includeDescendants ? ', folder' : ''})`);
    if (entry.redirectPaths.length > 0) lines.push(`    redirects left at: ${entry.redirectPaths.join(', ')}`);
  }
  if (preview.conflicts.length > 0) {
    lines.push('Conflicts:');
    for (const conflict of preview.conflicts) {
      lines.push(`  ${conflict.code} (entries ${conflict.entryIndexes.join(', ')})${conflict.path ? ` ${conflict.path}` : ''}: ${conflict.message}`);
    }
  }
  return lines.join('\n');
}

const NOT_RETURNED_HINTS: Partial<Record<BatchMoveReverseEntry['notReturned'][number]['reason'], string>> = {
  RETURNS_BELOW_ITSELF: 'move it back with `crowi mv`',
  OWN_ACCESS_AREA: 'it has its own access settings; move the folder back with `crowi mv --recursive`',
  TOO_MANY_TO_SWAP: 'move it back through a temporary path with `crowi mv`',
};

export function renderReverseNotes(reverse: BatchMoveReverse): string {
  const lines = [
    `Reverse table of operation ${reverse.operationId} (${reverse.state} batch): ${reverse.moves.length} rows${reverse.remaining > 0 ? `, ${reverse.remaining} more to follow` : ''}`,
  ];
  for (const entry of reverse.entries) {
    const count = entry.pageCount > 500 ? `at least ${entry.pageCount} pages, the list below may be cut off` : `${entry.pageCount} pages`;
    lines.push(`#${entry.index} ${entry.fromPath} -> ${entry.toPath}: ${entry.form} (${count})`);
    if (entry.message) lines.push(`    ${entry.message}`);
    if (entry.remaining > 0) lines.push(`    ${entry.remaining} rows of this entry come in a later table`);
    for (const page of entry.comesAlong) lines.push(`    comes along: ${page.path} -> ${page.returnsTo}`);
    for (const page of entry.renamedInside) lines.push(`    renamed inside: ${page.path} (was ${page.originalPath}) -> ${page.returnsTo}`);
    for (const page of entry.notReturned) {
      const hint = NOT_RETURNED_HINTS[page.reason];
      lines.push(`    not returned: ${page.path} (was ${page.originalPath}): ${page.reason}${hint ? ` - ${hint}` : ''}`);
    }
  }
  lines.push(reverse.notice);
  return lines.join('\n');
}

// --- resume file ------------------------------------------------------------

export interface ResumeFile {
  version: 1;
  endpoint: string;
  idempotencyKey: string;
  moves: BatchMoveEntry[];
  previewToken: string;
}

const ResumeFileSchema = z
  .object({
    version: z.literal(1),
    endpoint: z.string().min(1),
    idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN),
    moves: z.array(z.unknown()),
    previewToken: z.string().regex(/^v1\.[A-Za-z0-9_-]{43}$/),
  })
  .strict();

/** Write `crowi-batch-move-<key>.json` in the working directory, readable by its owner only. Never overwrites. */
export function writeResumeFile(content: ResumeFile): string {
  const path = join(process.cwd(), `crowi-batch-move-${content.idempotencyKey}.json`);
  try {
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(path, 0o600);
  } catch (err) {
    throw new CliError(`could not write the resume file ${path} (${(err as Error).message}); nothing was sent`);
  }
  return path;
}

export function removeResumeFile(path: string): void {
  rmSync(path, { force: true });
}

/** A resume file is used only whole and only against the server it was written for. It is left on disk either way. */
export function readResumeFile(path: string, endpoint: string): ResumeFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw invalid(`could not read the resume file ${path}: ${(err as Error).message}`);
  }
  const file = ResumeFileSchema.safeParse(parsed);
  if (!file.success) {
    throw invalid(`${path} is not a resume file this CLI can use: ${file.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  if (stripTrailingSlash(file.data.endpoint) !== stripTrailingSlash(endpoint)) {
    throw invalid(`${path} was written for ${file.data.endpoint}, but this profile is for ${endpoint}`);
  }
  // Checked, but sent exactly as it was saved: the same body and key is what continues the operation.
  checkEntries(file.data.moves.map((value, index) => ({ label: `moves row ${index + 1}`, value })));
  return { ...file.data, moves: file.data.moves as BatchMoveEntry[] };
}

// --- execute ----------------------------------------------------------------

/** The bodies a first request can be refused with before any operation exists. */
const RefusedBeforeAcceptSchema = z.union([BatchMoveBadRequestErrorSchema, ValidationErrorSchema, IdempotencyKeyRequiredErrorSchema]);

/**
 * Whether the answer to a first request leaves nothing to continue: it was refused before any operation existed, or
 * the operation ended as failed, which the same key only answers again. Another operation in the way passes by itself.
 */
function isFinalRefusal(err: CliError): boolean {
  if (err.status === 400) return RefusedBeforeAcceptSchema.safeParse(err.rawBody).success;
  if (err.apiCode === undefined || err.apiCode === 'AUTHORIZATION_OPERATION_IN_PROGRESS') return false;
  return err.status === 403 || err.status === 404 || err.status === 409;
}

export type DriveOutcome =
  | { kind: 'succeeded'; result: BatchMoveResult }
  /** Verified to have ended without a resumable operation: the resume file is of no further use. */
  | { kind: 'rejected'; message: string }
  /** Anything else. The batch may or may not have been accepted, so the resume file stays. */
  | { kind: 'stopped'; operationId: string | null; message: string };

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (signal.aborted) done();
  });

/** The stored profile as it is now: a refresh during an earlier request rotated the tokens it holds. */
export const currentProfile = (profile: Profile): Profile => {
  const stored = getProfile(loadConfig(), profile.alias);
  return stored && stored.endpoint === profile.endpoint ? stored : profile;
};

export async function driveBatchMove(input: {
  profile: Profile;
  file: ResumeFile;
  /** Whether the file was read with `--resume`: a refusal then says nothing about whether it was accepted earlier. */
  resumed: boolean;
}): Promise<DriveOutcome> {
  const { profile, file, resumed } = input;
  const controller = new AbortController();
  const deadline = performance.now() + BATCH_MOVE_WAIT_LIMIT_MS;
  let interrupted = false;
  const timer = setTimeout(() => controller.abort(), BATCH_MOVE_WAIT_LIMIT_MS);
  const onInterrupt = () => {
    interrupted = true;
    controller.abort();
  };
  process.once('SIGINT', onInterrupt);

  const remaining = () => deadline - performance.now();
  const expired = () => controller.signal.aborted || remaining() <= 0;
  let operationId: string | null = null;
  let firstRequest = true;

  const stopped = (message: string): DriveOutcome => ({ kind: 'stopped', operationId, message });
  const timedOut = () => stopped(interrupted ? 'interrupted' : `not finished within ${BATCH_MOVE_WAIT_LIMIT_MS / 60_000} minutes`);
  const unexpected = () => stopped('the server answered something unexpected');
  const send = (method: HttpMethod, path: string, opts: { json?: unknown; headers?: Record<string, string> }) =>
    authedFetchWithStatus(currentProfile(profile), method, path, { ...opts, signal: controller.signal });

  try {
    for (;;) {
      if (expired()) return timedOut();
      const { status, body } = await send('POST', '/pages/batch-moves', {
        json: { moves: file.moves, previewToken: file.previewToken },
        headers: { 'idempotency-key': file.idempotencyKey },
      });
      firstRequest = false;

      const result = BatchMoveResultSchema.safeParse(body);
      if (status === 200 && result.success && (operationId === null || result.data.operationId === operationId)) {
        operationId = result.data.operationId;
        return expired() ? timedOut() : { kind: 'succeeded', result: result.data };
      }
      const pending = BatchMovePendingSchema.safeParse(body);
      if (status !== 202 || !pending.success || (operationId !== null && pending.data.operationId !== operationId)) return unexpected();
      operationId = pending.data.operationId;

      const { retryAt } = pending.data;
      const retryDelay = retryAt === null ? Number.NaN : Date.parse(retryAt) - Date.now();
      const wait = Number.isNaN(retryDelay) ? 1000 : Math.max(0, retryDelay);
      await sleep(Math.min(Math.max(remaining(), 0), wait), controller.signal);
      if (expired()) return timedOut();

      const answered = await send('GET', `/pages/batch-moves/${encodeURIComponent(operationId)}`, {});
      const state = BatchMoveStatusSchema.safeParse(answered.body);
      if (answered.status !== 200 || !state.success || state.data.operationId !== operationId) return unexpected();
      if (expired()) return timedOut();
      if (state.data.state === 'failed') return { kind: 'rejected', message: `the batch failed (operation ${operationId})` };
      if (state.data.state === 'pending' && !state.data.resumable) {
        return stopped('the batch cannot be resumed by sending it again; ask an administrator to repair it');
      }
    }
  } catch (err) {
    if (expired()) return timedOut();
    if (err instanceof CliError && firstRequest && !resumed && isFinalRefusal(err)) {
      const message =
        err.apiCode === 'PREVIEW_STALE' ? 'the pages changed since the preview. Run the command again to preview the batch as it is now' : err.message;
      return { kind: 'rejected', message };
    }
    return stopped((err as Error).message);
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGINT', onInterrupt);
  }
}
