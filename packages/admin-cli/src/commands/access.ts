import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import dotenv from 'dotenv';
import { formatFatalErrorLine } from './page-history-repair';

/**
 * `crowi-admin access` — the stopped-maintenance entries of the RFC-0026 authority cutover. Every subcommand is one
 * process run while every API replica and worker is stopped:
 *
 *   crowi-admin access sweep [--json]
 *   crowi-admin access cancel-creation <pageId> [--json]
 *   crowi-admin access backfill [--dry-run] [--confirmations <file>] [--json]
 *   crowi-admin access rollback --expected-version <n> [--json]
 *
 * `sweep` finishes leftover operations, markers, creations and search work through their own owners, one batch per
 * stage, and reports what is still left. `cancel-creation` cancels one prepared page creation as an administrator.
 * `backfill` carries the legacy ACLs over (or, with `--dry-run`, lists the pages that need a confirmation and writes
 * nothing). `rollback` returns a compare or frozen cutover to legacy while the model-authority arm is off.
 *
 * Output is identifiers, closed codes and counts only — never a path, a body, a name or a driver message.
 *
 * | exit | meaning |
 * | --- | --- |
 * | `0` | done; nothing is left |
 * | `1` | the setup or the database failed |
 * | `2` | work is left, a precondition refused, or the input is invalid |
 */

export type AccessExit = 0 | 1 | 2;

type Confirmation = { pageId: string; digest: string; reason: 'no-actionable-manager' };

/** The pieces of `@crowi/api` the command uses, loaded from the runner's installed `dist/` (or injected in tests). */
export interface AccessApi {
  Crowi: new (rootDir: string, env: NodeJS.ProcessEnv) => { initForCli(): Promise<void>; teardownForCli(): Promise<void> };
  openCutoverMaintenanceRuntime(crowi: unknown): Promise<{ close(): Promise<void> }>;
  runCutoverMaintenanceSweep(
    crowi: unknown,
  ): Promise<{ complete: boolean; codes: string[]; next: unknown; pending: { total: number; counts: Record<string, number> } } & Record<string, unknown>>;
  cancelCutoverCreation(crowi: unknown, pageId: string): Promise<{ outcome: string; pageId: string; replay?: boolean }>;
  iterateBackfillConfirmations(crowi: unknown): AsyncIterable<Confirmation[]>;
  runCutoverBackfill(
    crowi: unknown,
    input: { dryRun: boolean; confirmations: readonly Confirmation[] },
  ): Promise<{
    counts: Record<string, number>;
    samples: ReadonlyArray<{ id: string; code: string }>;
    orphanSnapshots: number;
    retained: Record<string, number>;
  }>;
  runCutoverRollback(crowi: unknown, input: { expectedVersion: number }): Promise<{ mode: string; version: number }>;
  redactErrorReason(err: unknown): string;
}

export interface AccessDeps {
  loadApi(): AccessApi | null;
  readFile(file: string): string;
  cwd(): string;
  env: NodeJS.ProcessEnv;
  out(line: string): void;
  err(line: string): void;
}

export interface AccessOptions {
  json?: boolean;
  dryRun?: boolean;
  confirmations?: string;
  expectedVersion?: string;
}

const OBJECT_ID = /^[0-9a-f]{24}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const invalid = (deps: AccessDeps, reason: string): AccessExit => {
  deps.err(`crowi-admin: access: invalid input (${reason})`);
  return 2;
};

/** Read the confirmation file: a JSON array of `{ pageId, digest, reason: "no-actionable-manager" }`, each page once. */
export function parseConfirmations(text: string): Confirmation[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set<string>();
  const out: Confirmation[] = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const keys = Object.keys(entry).sort().join(',');
    const { pageId, digest, reason } = entry as Record<string, unknown>;
    if (keys !== 'digest,pageId,reason' || typeof pageId !== 'string' || !OBJECT_ID.test(pageId) || typeof digest !== 'string' || !DIGEST.test(digest))
      return null;
    if (reason !== 'no-actionable-manager' || seen.has(pageId)) return null;
    seen.add(pageId);
    out.push({ pageId, digest, reason });
  }
  return out;
}

/** A refusal the api raised with a closed code (`CutoverError` and the model errors), printed as code, reason, ids and counts. */
function closedRefusal(err: unknown): Record<string, unknown> | null {
  if (typeof err !== 'object' || err === null) return null;
  const { name, code, detail } = err as { name?: unknown; code?: unknown; detail?: Record<string, unknown> };
  if (name !== 'CutoverError' || typeof code !== 'string') return null;
  const out: Record<string, unknown> = { outcome: 'refused', code };
  if (detail && typeof detail.reason === 'string') out.reason = detail.reason;
  if (detail && Array.isArray(detail.ids)) out.ids = detail.ids.filter((id) => typeof id === 'string');
  if (detail && typeof detail.counts === 'object' && detail.counts !== null) out.counts = detail.counts;
  return out;
}

const print = (deps: AccessDeps, json: boolean, value: Record<string, unknown>, human: string): void => deps.out(json ? JSON.stringify(value) : human);

/**
 * Run one `access` invocation: validate the arguments, boot the CLI runtime, run the step, tear everything down. Never
 * exits the process; the caller exits with the returned code.
 */
export async function runAccess(
  action: 'sweep' | 'cancel-creation' | 'backfill' | 'rollback',
  args: { pageId?: string },
  options: AccessOptions,
  deps: AccessDeps,
): Promise<AccessExit> {
  const json = options.json === true;
  let confirmations: Confirmation[] = [];
  let expectedVersion = 0;
  if (action === 'cancel-creation' && (!args.pageId || !OBJECT_ID.test(args.pageId))) return invalid(deps, 'pageId');
  if (action === 'rollback') {
    if (options.expectedVersion === undefined || !/^\d+$/.test(options.expectedVersion)) return invalid(deps, '--expected-version');
    expectedVersion = Number(options.expectedVersion);
    if (!Number.isSafeInteger(expectedVersion)) return invalid(deps, '--expected-version');
  }
  if (action === 'backfill' && options.confirmations !== undefined) {
    if (options.dryRun) return invalid(deps, '--dry-run and --confirmations do not go together');
    let text: string;
    try {
      text = deps.readFile(options.confirmations);
    } catch {
      return invalid(deps, '--confirmations');
    }
    const parsed = parseConfirmations(text);
    if (!parsed) return invalid(deps, '--confirmations');
    confirmations = parsed;
  }

  const api = deps.loadApi();
  if (!api) {
    deps.err('crowi-admin: could not locate @crowi/api. Run from a directory that has @crowi/api installed (e.g. the runner package).');
    return 1;
  }

  let crowi: InstanceType<AccessApi['Crowi']> | undefined;
  try {
    crowi = new api.Crowi(deps.cwd(), deps.env);
    await crowi.initForCli();
  } catch (err) {
    await crowi?.teardownForCli().catch(() => undefined);
    const refusal = closedRefusal(err);
    if (refusal) {
      print(deps, json, refusal, `crowi-admin: access: refused (${String(refusal.code)}${refusal.reason ? `: ${String(refusal.reason)}` : ''})`);
      return 2;
    }
    deps.err(formatFatalErrorLine('crowi-admin: access: failed to initialise Crowi: ', err, api.redactErrorReason));
    return 1;
  }

  let runtime: { close(): Promise<void> } | null = null;
  try {
    if (action === 'sweep' || action === 'cancel-creation') runtime = await api.openCutoverMaintenanceRuntime(crowi);
    switch (action) {
      case 'sweep': {
        const report = await api.runCutoverMaintenanceSweep(crowi);
        print(
          deps,
          json,
          { outcome: report.complete ? 'complete' : 'remaining', codes: report.codes, pending: report.pending, next: report.next },
          report.complete ? 'access sweep: nothing is left' : `access sweep: work is left (${report.codes.join(', ')}); run the command again`,
        );
        return report.complete ? 0 : 2;
      }
      case 'cancel-creation': {
        const result = await api.cancelCutoverCreation(crowi, args.pageId as string);
        print(deps, json, { ...result }, `access cancel-creation: ${result.outcome} ${result.pageId}`);
        return result.outcome === 'cancelled' ? 0 : 2;
      }
      case 'backfill': {
        if (options.dryRun) {
          let count = 0;
          if (json) deps.out('{"confirmationsRequired":[');
          for await (const batch of api.iterateBackfillConfirmations(crowi)) {
            for (const entry of batch) {
              deps.out(json ? `${count > 0 ? ',' : ''}${JSON.stringify(entry)}` : `confirmation required: ${entry.pageId} ${entry.digest} ${entry.reason}`);
              count += 1;
            }
          }
          const result = await api.runCutoverBackfill(crowi, { dryRun: true, confirmations: [] });
          if (json)
            deps.out(
              `],"reconciliation":${JSON.stringify({ counts: result.counts, samples: result.samples, orphanSnapshots: result.orphanSnapshots, retained: result.retained })}}`,
            );
          else deps.out(`access backfill --dry-run: ${count} page(s) need a confirmation; differences ${JSON.stringify(result.counts)}`);
          const clean = count === 0 && Object.values(result.counts).every((n) => n === 0);
          return clean ? 0 : 2;
        }
        const result = await api.runCutoverBackfill(crowi, { dryRun: false, confirmations });
        const clean = Object.values(result.counts).every((n) => n === 0);
        print(
          deps,
          json,
          {
            outcome: clean ? 'complete' : 'remaining',
            counts: result.counts,
            samples: result.samples,
            orphanSnapshots: result.orphanSnapshots,
            retained: result.retained,
          },
          clean ? 'access backfill: complete' : `access backfill: differences remain ${JSON.stringify(result.counts)}`,
        );
        return clean ? 0 : 2;
      }
      case 'rollback': {
        const result = await api.runCutoverRollback(crowi, { expectedVersion });
        print(deps, json, { outcome: 'rolled-back', ...result }, `access rollback: cutover ${result.mode} at version ${result.version}`);
        return 0;
      }
      default:
        return invalid(deps, 'subcommand');
    }
  } catch (err) {
    const refusal = closedRefusal(err);
    if (refusal) {
      print(deps, json, refusal, `crowi-admin: access ${action}: refused (${String(refusal.code)}${refusal.reason ? `: ${String(refusal.reason)}` : ''})`);
      return 2;
    }
    deps.err(formatFatalErrorLine(`crowi-admin: access ${action} failed: `, err, api.redactErrorReason));
    return 1;
  } finally {
    await runtime?.close().catch(() => undefined);
    await crowi.teardownForCli().catch(() => undefined);
  }
}

/** Load the api's compiled modules without triggering its `app.ts` boot, the way the sibling commands do. */
function loadApi(): AccessApi | null {
  let apiPkgPath: string;
  try {
    apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [process.cwd(), __dirname] });
  } catch {
    return null;
  }
  const distDir = path.join(path.dirname(apiPkgPath), 'dist');
  const crowiModule = require(path.join(distDir, 'crowi')) as { default: AccessApi['Crowi'] };
  const maintenance = require(path.join(distDir, 'service', 'page-access', 'cutover-maintenance')) as Omit<AccessApi, 'Crowi' | 'redactErrorReason'>;
  const redaction = require(path.join(distDir, 'util', 'page-history-repair')) as Pick<AccessApi, 'redactErrorReason'>;
  return {
    Crowi: crowiModule.default,
    openCutoverMaintenanceRuntime: maintenance.openCutoverMaintenanceRuntime,
    runCutoverMaintenanceSweep: maintenance.runCutoverMaintenanceSweep,
    cancelCutoverCreation: maintenance.cancelCutoverCreation,
    iterateBackfillConfirmations: maintenance.iterateBackfillConfirmations,
    runCutoverBackfill: maintenance.runCutoverBackfill,
    runCutoverRollback: maintenance.runCutoverRollback,
    redactErrorReason: redaction.redactErrorReason,
  };
}

export function registerAccess(program: Command): void {
  const command = program.command('access').description('RFC-0026 authority cutover maintenance. Run only while every API replica and worker is stopped.');

  const run =
    (action: 'sweep' | 'cancel-creation' | 'backfill' | 'rollback') =>
    async (...input: unknown[]): Promise<void> => {
      // Load .env so MONGO_URI / CROWI_ENCRYPTION_KEY reach Crowi the same way `app.ts` does. Silent without one.
      dotenv.config();
      const pageId = action === 'cancel-creation' ? (input[0] as string) : undefined;
      const options = (action === 'cancel-creation' ? input[1] : input[0]) as AccessOptions;
      const exitCode = await runAccess(action, { pageId }, options, {
        loadApi,
        readFile: (file) => fs.readFileSync(file, 'utf8'),
        cwd: () => process.cwd(),
        env: process.env,
        out: (line) => console.log(line),
        err: (line) => console.error(line),
      });
      process.exit(exitCode);
    };

  command
    .command('sweep')
    .description('Finish leftover authorization, history, creation and search work once, and report what is left. Run again until it exits 0.')
    .option('--json', 'Print the report as JSON.', false)
    .action(run('sweep'));

  command
    .command('cancel-creation')
    .description('Cancel one prepared page creation as an administrator. A published creation is refused.')
    .argument('<pageId>', 'The page id of the prepared creation.')
    .option('--json', 'Print the result as JSON.', false)
    .action(run('cancel-creation'));

  command
    .command('backfill')
    .description('Carry the legacy page ACLs over to the page access policies. --dry-run writes nothing and lists the pages that need a confirmation.')
    .option('--dry-run', 'List the pages that need a confirmation and the differences; write nothing.', false)
    .option('--confirmations <file>', 'A JSON array of { pageId, digest, reason: "no-actionable-manager" } the operator approved.')
    .option('--json', 'Print the result as JSON.', false)
    .action(run('backfill'));

  command
    .command('rollback')
    .description('Return a compare or frozen cutover to legacy while the model-authority arm is off.')
    .requiredOption('--expected-version <n>', 'The cutover version the operator read (crowi-admin migrate status / plan).')
    .option('--json', 'Print the result as JSON.', false)
    .action(run('rollback'));
}
