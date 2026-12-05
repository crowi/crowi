import type { Command } from 'commander';

import {
  creationKeyFor,
  planReadScopeHint,
  ACCESS_PLAN_SCOPES,
  renderAccessChangeResult,
  reportAccessChangeError,
  resendCommandFor,
} from '../lib/access-change-result';
import { authedFetch, CliError, EXIT } from '../lib/http';
import { fetchCurrentPage } from '../lib/page-write';
import { isObjectId } from '../lib/page-ref';
import { type PlanOptions, planResendArgs, readPlanFile, rejectExtraKeys, submitPlan } from '../lib/plan-submit';
import { requireProfile } from './_shared';

const PLAN_ID_RE = /^[0-9a-f]{24}$/;

const invalid = (message: string) => new CliError(message, { exitCode: EXIT.INVALID });

/** A page plan file is exactly `{bindings:[...]}` or exactly `{inherit:true}`; the CLI, not the file, decides kind and pageId. */
function pageCommandShape(file: Record<string, unknown>): (pageId: string) => Record<string, unknown> {
  const keys = Object.keys(file);
  if (keys.length === 1 && keys[0] === 'bindings') {
    if (!Array.isArray(file.bindings)) throw invalid('"bindings" in the plan file must be an array');
    const { bindings } = file;
    return (pageId) => ({ kind: 'page-policy.replace', pageId, bindings });
  }
  if (keys.length === 1 && keys[0] === 'inherit') {
    if (file.inherit !== true) throw invalid('"inherit" in the plan file must be true');
    return (pageId) => ({ kind: 'page-policy.inherit', pageId });
  }
  rejectExtraKeys(file, ['bindings', 'inherit']);
  throw invalid('the plan file must be exactly {"bindings":[...]} or {"inherit":true}');
}

function checkPlanId(planId: string): void {
  if (!PLAN_ID_RE.test(planId)) throw invalid('<planId> must be 24 lowercase hex characters');
}

async function resolvePageId(profile: Parameters<typeof fetchCurrentPage>[0], pathOrId: string): Promise<string> {
  if (isObjectId(pathOrId)) return pathOrId.toLowerCase();
  const current = await fetchCurrentPage(profile, pathOrId);
  if (!current?.pageId) throw new CliError(`page not found: ${pathOrId}`, { exitCode: EXIT.NOT_FOUND });
  return current.pageId;
}

async function runPlan(pathOrId: string, options: PlanOptions, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  const buildCommand = pageCommandShape(await readPlanFile(options.file));
  let pageId: string;
  try {
    pageId = await resolvePageId(profile, pathOrId);
  } catch (err) {
    reportAccessChangeError(err, { scopeHint: ACCESS_PLAN_SCOPES, resend: null });
  }
  await submitPlan({
    profile,
    globals,
    command: buildCommand(pageId),
    options,
    fixKey: () => creationKeyFor({ idempotencyKey: options.idempotencyKey, targetPageId: pageId }),
    resendFor: (key) =>
      resendCommandFor({
        profile,
        args: planResendArgs(['access', 'plan', pageId], options, key),
        stdin: options.file === '-',
      }),
    report: (err, resend) => reportAccessChangeError(err, { scopeHint: ACCESS_PLAN_SCOPES, resend }),
  });
}

async function runApply(planId: string, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  checkPlanId(planId);
  let body: unknown;
  try {
    body = await authedFetch(profile, 'POST', `/access-change-plans/${planId}/apply`, { json: {} });
  } catch (err) {
    reportAccessChangeError(err, { scopeHint: planReadScopeHint, resend: null });
  }
  // A non-zero exit after the DTO is written is returned through exitCode: process.exit does not wait for a piped stdout.
  const exit = renderAccessChangeResult({ surface: 'apply', body, globals });
  if (exit !== 0) process.exitCode = exit;
}

async function runStatus(planId: string, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  checkPlanId(planId);
  let body: unknown;
  try {
    body = await authedFetch(profile, 'GET', `/access-change-plans/${planId}`);
  } catch (err) {
    reportAccessChangeError(err, { scopeHint: planReadScopeHint, resend: null });
  }
  renderAccessChangeResult({ surface: 'status', body, globals });
}

/** Attach `plan` / `apply` / `status` to the `access` group that `registerAccess` created. There is no approval command. */
export function registerAccessPlan(program: Command): void {
  const access = program.commands.find((c) => c.name() === 'access');
  if (!access) throw new Error('registerAccessPlan must run after registerAccess');

  access
    .command('plan')
    .description('Preview (--dry-run) or save a page permission change as a plan; a person approves it on the Web')
    .argument('<path-or-id>', 'page path or page id')
    .requiredOption('--file <json>', 'plan file: {"bindings":[...]} or {"inherit":true} (`-` reads stdin)')
    .option('--dry-run', 'evaluate the change without saving it')
    .option('--idempotency-key <key>', 'creation key (16-128 URL-safe characters); generated and printed when omitted')
    .option('--preview-digest <digest>', 'previewDigest of a preview; the save is refused if the evaluation changed')
    .action(async (pathOrId: string, options: PlanOptions, command: Command) => runPlan(pathOrId, options, command));

  access
    .command('apply')
    .description('Execute an approved plan, or read its result (exits non-zero unless it was applied)')
    .argument('<planId>', 'plan id')
    .action(async (planId: string, _options: unknown, command: Command) => runApply(planId, command));

  access
    .command('status')
    .description('Show a plan: its state, result, and (while you may see it) its diff, impact and risk')
    .argument('<planId>', 'plan id')
    .action(async (planId: string, _options: unknown, command: Command) => runStatus(planId, command));
}
