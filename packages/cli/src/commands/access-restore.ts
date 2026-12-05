import type { Command } from 'commander';

import { ACCESS_PLAN_SCOPES, creationKeyFor, renderAccessChangeResult, reportAccessChangeError, resendCommandFor } from '../lib/access-change-result';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { requireProfile } from './_shared';

const OPERATION_ID_RE = /^[0-9a-f]{24}$/;
const RESTORE_PATH = '/access-change-plans/restore-policy';

interface RestoreOptions {
  dryRun?: boolean;
  idempotencyKey?: string;
}

async function runRestore(operationId: string, options: RestoreOptions, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  if (!OPERATION_ID_RE.test(operationId)) throw new CliError('<operationId> must be 24 lowercase hex characters', { exitCode: EXIT.INVALID });
  let response: unknown;
  let surface: 'preview' | 'plan';
  if (options.dryRun) {
    surface = 'preview';
    try {
      response = await authedFetch(profile, 'POST', `${RESTORE_PATH}/preview`, { json: { operationId } });
    } catch (err) {
      reportAccessChangeError(err, { scopeHint: ACCESS_PLAN_SCOPES, resend: null });
    }
  } else {
    surface = 'plan';
    const key = creationKeyFor({ idempotencyKey: options.idempotencyKey });
    try {
      response = await authedFetch(profile, 'POST', RESTORE_PATH, { json: { operationId }, headers: { 'Idempotency-Key': key } });
    } catch (err) {
      reportAccessChangeError(err, {
        scopeHint: ACCESS_PLAN_SCOPES,
        resend: resendCommandFor({ profile, args: ['access', 'restore-plan', operationId, '--idempotency-key', key] }),
      });
    }
  }
  renderAccessChangeResult({ surface, body: response, globals });
}

/** Attach `restore-plan` to the `access` group that `registerAccess` created. The saved plan is approved on the Web. */
export function registerAccessRestore(program: Command): void {
  const access = program.commands.find((c) => c.name() === 'access');
  if (!access) throw new Error('registerAccessRestore must run after registerAccess');

  access
    .command('restore-plan')
    .description('Preview (--dry-run) or save a plan that restores a page permission change a completed plan made; a person approves it on the Web')
    .argument('<operationId>', 'id of the completed plan operation to restore')
    .option('--dry-run', 'evaluate the restore without saving it')
    .option('--idempotency-key <key>', 'creation key (16-128 URL-safe characters); generated and printed when omitted')
    .action(async (operationId: string, options: RestoreOptions, command: Command) => runRestore(operationId, options, command));
}
