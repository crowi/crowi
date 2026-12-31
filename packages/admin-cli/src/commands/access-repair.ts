import fs from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';
import dotenv from 'dotenv';
import { formatFatalErrorLine } from './page-history-repair';

/**
 * `crowi-admin access-repair` — the stopped-maintenance entry of the RFC-0026 §9 recovery repair.
 *
 *   crowi-admin access-repair preview --request-file <json> --actor-user-id <id>
 *   crowi-admin access-repair apply   --request-file <json> --actor-user-id <id> --idempotency-key <key> --maintenance --confirm-quiesced
 *   crowi-admin access-repair resume  --operation-id <id> --actor-user-id <id> [--maintenance --confirm-quiesced]
 *
 * `preview` only reads. `apply` and a domain `resume` change authorization state and are refused unless this very
 * invocation carries both stop confirmations: every API replica, worker and other writer is stopped and in-flight I/O
 * is drained. A `resume` without them only retries the audit and invalidation a repair already decided — the same
 * retry the admin HTTP route offers.
 *
 * Output is the repair's DTO (identifiers, closed codes, counts) and fixed lines; never a stored intent, a driver
 * message, a stack or the request file's content.
 *
 * | exit | meaning |
 * | --- | --- |
 * | `0` | repaired (or a preview that can run) |
 * | `1` | pending, refused, needs a metadata restore, stopped, or the run itself failed |
 * | `2` | the input is invalid (arguments, request file, flags, a key already used for another request) |
 */

export type AccessRepairResult = { lines: string[]; exitCode: 0 | 1 | 2 };

/** The pieces of `@crowi/api` the command uses, loaded from the runner's installed `dist/` (or injected in tests). */
export interface AccessRepairApi {
  Crowi: new (rootDir: string, env: NodeJS.ProcessEnv) => { initForCli(options?: { accessRepair?: boolean }): Promise<void>; teardownForCli(): Promise<void> };
  previewMaintenanceRecoveryRepair(crowi: unknown, command: unknown): Promise<Record<string, unknown>>;
  runMaintenanceRecoveryRepair(crowi: unknown, context: unknown, request: unknown, capability: unknown): Promise<Record<string, unknown>>;
  resumeMaintenanceRecoveryRepair(crowi: unknown, context: unknown, repairOperationId: unknown, capability: unknown): Promise<Record<string, unknown>>;
  resumeRecoveryRepair(crowi: unknown, context: unknown, repairOperationId: unknown): Promise<Record<string, unknown> | null>;
  openRecoveryMaintenance(confirmation: { maintenance: boolean; confirmQuiesced: boolean }): unknown;
  createDefaultAuthorizationPorts(): unknown;
  isActiveAdminPrimary(crowi: unknown, userId: unknown): Promise<boolean>;
  toObjectId(hex: string): unknown;
  redactErrorReason(err: unknown): string;
}

export interface AccessRepairOptions {
  requestFile?: string;
  actorUserId?: string;
  idempotencyKey?: string;
  operationId?: string;
  maintenance?: boolean;
  confirmQuiesced?: boolean;
}

export interface AccessRepairDeps {
  loadApi(): AccessRepairApi | null;
  readFile(file: string): string;
  cwd(): string;
  env: NodeJS.ProcessEnv;
}

const OBJECT_ID = /^[0-9a-f]{24}$/;
const KEY = /^[\x20-\x7e]{1,256}$/;

const invalid = (reason: string): AccessRepairResult => ({ lines: [`crowi-admin: access-repair: invalid input (${reason})`], exitCode: 2 });

/** Read and parse the request file. Its content is never echoed, whatever it holds. */
function readRequestFile(deps: AccessRepairDeps, file: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (!file) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(deps.readFile(file)) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Both stop confirmations, or none: one alone is a mistake the operator must correct, never half a maintenance run. */
function confirmationOf(options: AccessRepairOptions): 'both' | 'none' | 'partial' {
  const given = [options.maintenance === true, options.confirmQuiesced === true].filter(Boolean).length;
  return given === 2 ? 'both' : given === 0 ? 'none' : 'partial';
}

const pickDefined = (source: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.filter((field) => source[field] !== undefined).map((field) => [field, source[field]]));

/** The DTO a repair stored, as printed lines, and the exit code it means. Only allow-listed fields are printed. */
export function formatAccessRepairResult(outcome: Record<string, unknown>): AccessRepairResult {
  switch (outcome.kind) {
    case 'result': {
      const result = (outcome.result ?? {}) as Record<string, unknown>;
      const printable = pickDefined(result, ['operationId', 'outcome', 'resolution', 'targetOperationId', 'code', 'partial', 'expectedOutcome']);
      return { lines: [JSON.stringify(printable)], exitCode: result.outcome === 'repaired' ? 0 : 1 };
    }
    case 'refused':
      return { lines: [JSON.stringify({ outcome: 'refused', code: outcome.code })], exitCode: 1 };
    case 'not-found':
      return { lines: [JSON.stringify({ outcome: 'refused', code: 'REPAIR_TARGET_MISSING' })], exitCode: 1 };
    case 'not-admin':
      return { lines: ['crowi-admin: access-repair: the actor is not an active administrator'], exitCode: 1 };
    case 'idempotency-conflict':
      return invalid('idempotency key already used for a different request');
    case 'invalid':
      return invalid(`fields: ${Array.isArray(outcome.fields) ? outcome.fields.filter((field) => typeof field === 'string').join(', ') : 'request'}`);
    default:
      return { lines: ['crowi-admin: access-repair failed: unexpected outcome'], exitCode: 1 };
  }
}

const formatPreview = (preview: Record<string, unknown>): AccessRepairResult => {
  if (preview.kind === 'invalid') return invalid('request');
  const printable = pickDefined(preview, [
    'command',
    'expected',
    'confirmationDigest',
    'consequence',
    'executable',
    'code',
    'bindingConfirmationDigest',
    'confirmationReason',
    'targets',
    'evidence',
  ]);
  return { lines: [JSON.stringify(printable)], exitCode: preview.executable === true ? 0 : 1 };
};

/**
 * Run one `access-repair` invocation end to end: validate the input, boot the CLI runtime, run the step, tear the
 * runtime down. Pure with respect to the process (no `process.exit`, no console): the caller prints and exits.
 */
export async function runAccessRepair(
  action: 'preview' | 'apply' | 'resume',
  options: AccessRepairOptions,
  deps: AccessRepairDeps,
): Promise<AccessRepairResult> {
  if (!options.actorUserId || !OBJECT_ID.test(options.actorUserId)) return invalid('--actor-user-id');
  const confirmation = confirmationOf(options);
  if (confirmation === 'partial') return invalid('--maintenance and --confirm-quiesced go together');
  if (action === 'apply' && confirmation !== 'both') return invalid('apply needs --maintenance and --confirm-quiesced');
  if (action === 'apply' && (!options.idempotencyKey || !KEY.test(options.idempotencyKey))) return invalid('--idempotency-key');
  if (action === 'resume' && (!options.operationId || !OBJECT_ID.test(options.operationId))) return invalid('--operation-id');
  let request: unknown;
  if (action !== 'resume') {
    const read = readRequestFile(deps, options.requestFile);
    if (!read.ok) return invalid('--request-file');
    request = read.value;
  }

  const api = deps.loadApi();
  if (!api)
    return { lines: ['crowi-admin: could not locate @crowi/api. Run from a directory that has @crowi/api installed (e.g. the runner package).'], exitCode: 1 };

  let crowi: InstanceType<AccessRepairApi['Crowi']> | undefined;
  try {
    crowi = new api.Crowi(deps.cwd(), deps.env);
    await crowi.initForCli({ accessRepair: true });
  } catch (err) {
    await crowi?.teardownForCli().catch(() => undefined);
    return { lines: [formatFatalErrorLine('crowi-admin: access-repair: failed to initialise Crowi: ', err, api.redactErrorReason)], exitCode: 1 };
  }

  try {
    const actorId = api.toObjectId(options.actorUserId);
    // apply and the maintenance resume check the actor inside the api; the read-only paths are checked here.
    if ((action === 'preview' || confirmation !== 'both') && !(await api.isActiveAdminPrimary(crowi, actorId)))
      return formatAccessRepairResult({ kind: 'not-admin' });
    if (action === 'preview') {
      const command = request && typeof request === 'object' && 'command' in request ? (request as { command: unknown }).command : request;
      return formatPreview(await api.previewMaintenanceRecoveryRepair(crowi, command));
    }
    if (action === 'apply') {
      const capability = api.openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
      return formatAccessRepairResult(await api.runMaintenanceRecoveryRepair(crowi, { actorId, idempotencyKey: options.idempotencyKey }, request, capability));
    }
    const repairOperationId = api.toObjectId(options.operationId as string);
    if (confirmation === 'both') {
      const capability = api.openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
      return formatAccessRepairResult(await api.resumeMaintenanceRecoveryRepair(crowi, { actorId }, repairOperationId, capability));
    }
    // No stop confirmation: only the obligations of a repair whose outcome is already stored.
    const result = await api.resumeRecoveryRepair(crowi, { ports: api.createDefaultAuthorizationPorts() }, repairOperationId);
    return formatAccessRepairResult(result ? { kind: 'result', result } : { kind: 'not-found' });
  } catch (err) {
    return { lines: [formatFatalErrorLine('crowi-admin: access-repair failed: ', err, api.redactErrorReason)], exitCode: 1 };
  } finally {
    await crowi.teardownForCli().catch(() => undefined);
  }
}

/** Load the api's compiled modules without triggering its `app.ts` boot, the way the sibling commands do. */
function loadApi(): AccessRepairApi | null {
  let apiPkgPath: string;
  try {
    apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [process.cwd(), __dirname] });
  } catch {
    return null;
  }
  const distDir = path.join(path.dirname(apiPkgPath), 'dist');
  const crowiModule = require(path.join(distDir, 'crowi')) as { default: AccessRepairApi['Crowi'] };
  const maintenance = require(path.join(distDir, 'service', 'page-access', 'recovery-repair-maintenance')) as Pick<
    AccessRepairApi,
    'previewMaintenanceRecoveryRepair' | 'runMaintenanceRecoveryRepair' | 'resumeMaintenanceRecoveryRepair' | 'openRecoveryMaintenance'
  >;
  const repair = require(path.join(distDir, 'service', 'page-access', 'recovery-repair')) as Pick<AccessRepairApi, 'resumeRecoveryRepair'>;
  const operations = require(path.join(distDir, 'service', 'page-access', 'authorization-operations')) as Pick<
    AccessRepairApi,
    'createDefaultAuthorizationPorts'
  >;
  const pointer = require(path.join(distDir, 'service', 'page-access', 'pointer-operation')) as Pick<AccessRepairApi, 'isActiveAdminPrimary'>;
  const redaction = require(path.join(distDir, 'util', 'page-history-repair')) as Pick<AccessRepairApi, 'redactErrorReason'>;
  const mongoose = require(require.resolve('mongoose', { paths: [path.dirname(apiPkgPath)] })) as { Types: { ObjectId: new (hex: string) => unknown } };
  return {
    Crowi: crowiModule.default,
    previewMaintenanceRecoveryRepair: maintenance.previewMaintenanceRecoveryRepair,
    runMaintenanceRecoveryRepair: maintenance.runMaintenanceRecoveryRepair,
    resumeMaintenanceRecoveryRepair: maintenance.resumeMaintenanceRecoveryRepair,
    openRecoveryMaintenance: maintenance.openRecoveryMaintenance,
    resumeRecoveryRepair: repair.resumeRecoveryRepair,
    createDefaultAuthorizationPorts: operations.createDefaultAuthorizationPorts,
    isActiveAdminPrimary: pointer.isActiveAdminPrimary,
    toObjectId: (hex) => new mongoose.Types.ObjectId(hex),
    redactErrorReason: redaction.redactErrorReason,
  };
}

export function registerAccessRepair(program: Command): void {
  const command = program
    .command('access-repair')
    .description('RFC-0026 §9 recovery repair of page authorization metadata. Applying needs every API replica stopped (--maintenance --confirm-quiesced).');

  const run = (action: 'preview' | 'apply' | 'resume') => async (options: AccessRepairOptions) => {
    // Load .env so MONGO_URI / CROWI_ENCRYPTION_KEY reach Crowi the same way `app.ts` does. Silent without one.
    dotenv.config();
    const result = await runAccessRepair(action, options, {
      loadApi,
      readFile: (file) => fs.readFileSync(file, 'utf8'),
      cwd: () => process.cwd(),
      env: process.env,
    });
    for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
    process.exit(result.exitCode);
  };

  command
    .command('preview')
    .description('Show what a repair would do and the values its apply must confirm. Writes nothing.')
    .requiredOption('--request-file <json>', 'A JSON file holding the repair command (or an apply request whose command is previewed).')
    .requiredOption('--actor-user-id <id>', 'The administrator running the repair.')
    .action(run('preview'));

  command
    .command('apply')
    .description('Apply a previewed repair. Only while every API replica, worker and other writer is stopped.')
    .requiredOption('--request-file <json>', 'A JSON file holding the apply request: command, expected, confirmationDigest and confirm: true.')
    .requiredOption('--actor-user-id <id>', 'The administrator running the repair.')
    .requiredOption('--idempotency-key <key>', 'A key that names this repair; resending it continues the same repair.')
    .option('--maintenance', 'Confirm this is a maintenance run.', false)
    .option('--confirm-quiesced', 'Confirm every API replica and writer is stopped and in-flight I/O drained.', false)
    .action(run('apply'));

  command
    .command('resume')
    .description('Continue a stored repair. With both stop confirmations its domain runs; without them only its audit and invalidation are retried.')
    .requiredOption('--operation-id <id>', 'The repair operation id.')
    .requiredOption('--actor-user-id <id>', 'The administrator running the repair.')
    .option('--maintenance', 'Confirm this is a maintenance run.', false)
    .option('--confirm-quiesced', 'Confirm every API replica and writer is stopped and in-flight I/O drained.', false)
    .action(run('resume'));
}
