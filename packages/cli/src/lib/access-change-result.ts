import {
  AccessChangeApiErrorSchema,
  type AccessChangeBlocker,
  type AccessChangeDiff,
  type AccessChangePlan,
  AccessChangePlanSchema,
  type AccessChangePreview,
  AccessChangePreviewSchema,
  IDEMPOTENCY_KEY_PATTERN,
  ValidationErrorSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import type { GlobalOptions } from '../cli';
import { rethrowPolicyModelHint, rethrowScopeHint } from '../commands/_shared';
import { ADHOC_ALIAS, type Profile } from './config';
import { CliError, EXIT, type ExitCode } from './http';
import { newIdempotencyKey } from './idempotency';
import { render } from './output';

export const ACCESS_PLAN_SCOPES = 'pages:read pages:write page-access:propose';
export const ROLES_PLAN_SCOPES = 'pages:read pages:write roles:read roles:propose';
const ALL_PLAN_SCOPES = 'pages:read pages:write profile:read page-access:propose roles:read roles:propose';

/** Scope hint for `apply` / `status`, which cannot know the kind of the plan they address. */
export function planReadScopeHint(requiredScope: string | null): string {
  if (requiredScope === 'page-access:propose' || requiredScope === 'pages:read') return ACCESS_PLAN_SCOPES;
  if (requiredScope === 'roles:propose' || requiredScope === 'roles:read') return ROLES_PLAN_SCOPES;
  return ALL_PLAN_SCOPES;
}

export type Surface = 'preview' | 'plan' | 'status' | 'apply';

export interface ResendCommand {
  command: string;
  notes: string[];
}

/** Unlike `ApiErrorSchema`, the code is a free string: plan routes answer with codes outside `ERROR_CODES`. */
const LenientEnvelopeSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

const writeStderr = (line: string) => process.stderr.write(`${line}\n`);

/**
 * Fix the creation key of a save and print it BEFORE the request is sent, so a lost response never loses the key.
 * Written straight to stderr: `--quiet` must not hide it and `--json` stdout must stay one object.
 */
export function creationKeyFor(input: { idempotencyKey?: string; targetPageId?: string }): string {
  if (input.idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)) {
    throw new CliError('--idempotency-key must be 16-128 characters of letters, digits, "-" and "_"', { exitCode: EXIT.INVALID });
  }
  const key = input.idempotencyKey ?? newIdempotencyKey();
  writeStderr(`Idempotency-Key: ${key}`);
  if (input.targetPageId !== undefined) writeStderr(`Target-Page: ${input.targetPageId}`);
  return key;
}

/** One POSIX shell word: same escape as the completion scripts. */
export function shellQuote(value: string): string {
  if (value !== '' && /^[A-Za-z0-9._:/@%+=-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resendCommandFor(input: { profile: Profile; args: string[]; stdin?: boolean }): ResendCommand {
  const { profile, args, stdin } = input;
  const adhoc = profile.alias === ADHOC_ALIAS;
  const target: string[] = adhoc ? (profile.endpoint !== '' ? ['--url', profile.endpoint] : []) : ['--profile', profile.alias];
  const notes: string[] = [];
  if (adhoc) notes.push('the token is not shown: rerun with the same --token or CROWI_TOKEN setting as the original command');
  if (stdin) notes.push('the plan file was read from stdin: pipe the same content into this command again');
  return { command: ['crowi', ...[...target, ...args].map(shellQuote)].join(' '), notes };
}

// ---------------------------------------------------------------------------------------------
// exit decoding

const CODE_EXIT: Record<string, ExitCode> = {
  APPROVAL_REQUIRED: EXIT.GENERAL,
  AUTHENTICATION_REQUIRED: EXIT.UNAUTHENTICATED,
  INSUFFICIENT_SCOPE: EXIT.FORBIDDEN,
  ADMIN_REQUIRED: EXIT.FORBIDDEN,
  PAGE_NOT_GRANTED: EXIT.FORBIDDEN,
  WEB_APPROVAL_REQUIRED: EXIT.FORBIDDEN,
  PAGE_NOT_FOUND: EXIT.NOT_FOUND,
  NOT_FOUND: EXIT.NOT_FOUND,
  OPERATION_NOT_FOUND: EXIT.NOT_FOUND,
  PLAN_STALE: EXIT.CONFLICT,
  PLAN_EXPIRED: EXIT.CONFLICT,
  PLAN_REJECTED: EXIT.CONFLICT,
  IDEMPOTENCY_KEY_CONFLICT: EXIT.CONFLICT,
  AUTHORIZATION_OPERATION_IN_PROGRESS: EXIT.CONFLICT,
  ROOT_PAGE_FOLLOWS_DEFAULT: EXIT.CONFLICT,
  RESTORE_CONFLICT: EXIT.CONFLICT,
  VALIDATION_ERROR: EXIT.INVALID,
  REQUEST_TOO_LARGE: EXIT.INVALID,
  NO_ACTIONABLE_MANAGER: EXIT.INVALID,
  IMPACT_INCOMPLETE: EXIT.INVALID,
  NO_CHANGES: EXIT.INVALID,
  RESTORE_UNAVAILABLE: EXIT.INVALID,
  IMPACT_BUSY: EXIT.UNAVAILABLE,
  AUTHORIZATION_UNAVAILABLE: EXIT.UNAVAILABLE,
  POLICY_MODEL_REQUIRED: EXIT.UNAVAILABLE,
  RATE_LIMITED: EXIT.GENERAL,
  PLAN_LIMIT_EXCEEDED: EXIT.GENERAL,
  INTERNAL_ERROR: EXIT.GENERAL,
};

const FAILURE_EXIT: Record<string, ExitCode> = {
  'plan-stale': EXIT.CONFLICT,
  'authorization-lost': EXIT.FORBIDDEN,
  'no-actionable-manager': EXIT.INVALID,
  'approver-loses-manage': EXIT.INVALID,
  'evaluation-unavailable': EXIT.UNAVAILABLE,
  'command-rejected': EXIT.INVALID,
  'recovery-closed': EXIT.UNAVAILABLE,
};

function errorCodeOf(err: CliError): string | null {
  const envelope = LenientEnvelopeSchema.safeParse(err.rawBody);
  return envelope.success ? envelope.data.error.code : null;
}

function errorExit(err: CliError): ExitCode {
  const code = errorCodeOf(err);
  if (code !== null && Object.hasOwn(CODE_EXIT, code)) return CODE_EXIT[code];
  return err.exitCode;
}

function applyExit(plan: AccessChangePlan): number {
  const execution = plan.execution;
  if (execution === null) return EXIT.GENERAL;
  switch (execution.outcome) {
    case 'applied':
    case 'applied-then-superseded':
      return 0;
    case 'failed':
      return execution.failureCode === null ? EXIT.GENERAL : (FAILURE_EXIT[execution.failureCode] ?? EXIT.GENERAL);
    default:
      return EXIT.GENERAL;
  }
}

export type AccessChangeExitInput = { kind: 'response'; surface: Surface; body: unknown } | { kind: 'error'; err: CliError };

/** `valid` is false for a 2xx body that does not match the strict schema; its exit is then 1, never 0. */
export function decodeAccessChangeExit(input: AccessChangeExitInput): { exit: number; valid: boolean } {
  if (input.kind === 'error') return { exit: errorExit(input.err), valid: true };
  if (input.surface === 'preview') {
    const valid = AccessChangePreviewSchema.safeParse(input.body).success;
    return { exit: valid ? 0 : EXIT.GENERAL, valid };
  }
  const parsed = AccessChangePlanSchema.safeParse(input.body);
  if (!parsed.success) return { exit: EXIT.GENERAL, valid: false };
  return { exit: input.surface === 'apply' ? applyExit(parsed.data) : 0, valid: true };
}

// ---------------------------------------------------------------------------------------------
// human rendering

type Evaluation = Pick<AccessChangePreview, 'diff' | 'impact' | 'risk' | 'everyoneRoleId' | 'roleNames' | 'userNames'>;

function roleLabel(id: string, ev: Evaluation): string {
  const name = ev.roleNames[id] ?? (id === ev.everyoneRoleId ? 'everyone' : undefined);
  return name === undefined ? id : `${name} (${id})`;
}

function userLabel(id: string, ev: Evaluation): string {
  const user = ev.userNames[id];
  if (user === undefined) return id;
  if (user.deleted) return `deleted user (${id})`;
  return `${user.name} (@${user.username}) (${id})`;
}

function principalLabel(type: string, id: string, ev: Evaluation): string {
  if (type === 'role') return `role ${roleLabel(id, ev)}`;
  if (type === 'user') return `user ${userLabel(id, ev)}`;
  return `${type} ${id}`;
}

const orHidden = (value: string | null) => value ?? 'hidden';
const flag = (value: boolean | null) => (value === null ? 'hidden' : String(value));

function diffLines(diff: AccessChangeDiff, ev: Evaluation): string[] {
  if (diff.kind === 'page-policy') {
    const lines = [`diff: page ${diff.path ?? diff.pageId}`, `  policy state: ${diff.policyState.before} -> ${diff.policyState.after}`];
    for (const side of ['before', 'after'] as const) {
      lines.push(`  bindings ${side}:`);
      if (diff.bindings[side].length === 0) lines.push('    (none)');
      for (const b of diff.bindings[side]) lines.push(`    ${principalLabel(b.principalType, b.principalId, ev)}: ${b.level}`);
    }
    for (const side of ['before', 'after'] as const) {
      const source = diff.inheritedSource[side];
      lines.push(`  inherited from (${side}): ${source === null ? 'none' : `${source.kind} ${orHidden(source.path)}`}`);
    }
    lines.push(`  link share: ${diff.linkShare.before ?? 'off'} -> ${diff.linkShare.after ?? 'off'} (${diff.linkShare.change})`);
    if (diff.linkShare.explanation !== null) lines.push(`  link share note: ${diff.linkShare.explanation}`);
    return lines;
  }
  if (diff.kind === 'role') {
    const lines = [`diff: role ${diff.roleId}`];
    for (const side of ['before', 'after'] as const) {
      const attrs = diff.attributes[side];
      if (attrs === null) lines.push(`  attributes ${side}: (none)`);
      else
        lines.push(
          `  attributes ${side}: displayName=${attrs.displayName} description=${attrs.description ?? ''} color=${attrs.color ?? ''} order=${attrs.order} status=${attrs.status}`,
        );
    }
    return lines;
  }
  const lines = [`diff: membership user ${userLabel(diff.userId, ev)} in role ${roleLabel(diff.roleId, ev)}`];
  for (const side of ['before', 'after'] as const) {
    lines.push(`  roles ${side}: ${diff.roleIds[side].length === 0 ? '(none)' : diff.roleIds[side].map((id) => roleLabel(id, ev)).join(', ')}`);
  }
  return lines;
}

function blockerLabel(b: AccessChangeBlocker): string {
  if ('code' in b) {
    if (b.code === 'NO_ACTIONABLE_MANAGER') return `${b.code} (${b.reason}, policy ${b.policyId})`;
    if (b.code === 'IMPACT_INCOMPLETE') return `${b.code} (${b.limit})`;
    if (b.code === 'ROLE_OWNED') return `${b.code} (${b.provider})`;
    if (b.code === 'ROLE_OWNERSHIP_CONFLICT') return `${b.code} (${b.providers.join(', ')})`;
    return b.code;
  }
  return b.count === undefined ? b.reason : `${b.reason} (${b.count})`;
}

function evaluationLines(ev: Evaluation): string[] {
  const { impact, risk } = ev;
  const lines = diffLines(ev.diff, ev);
  lines.push(`impact: complete=${impact.complete} truncated=${impact.truncated} unstable=${impact.unstable}`);
  for (const [name, value] of Object.entries(impact.counts)) if (value !== null) lines.push(`  ${name}: ${value}`);
  if (impact.pages.length > 0) {
    lines.push('  pages:');
    for (const p of impact.pages) lines.push(`    ${p.path}`);
  }
  if (impact.hiddenCount !== 0) lines.push(`  hidden pages: ${impact.hiddenCount}`);
  if (impact.displayTruncated) lines.push('  pages list truncated: more affected pages are not listed');
  if (impact.blockers.length > 0) lines.push(`  blockers: ${impact.blockers.map(blockerLabel).join(', ')}`);
  lines.push('risk:');
  lines.push(`  expands: ${risk.expands}`, `  contracts: ${risk.contracts}`, `  changesInheritance: ${risk.changesInheritance}`);
  lines.push(`  proposerLosesManage: ${flag(risk.proposerLosesManage)}`);
  lines.push(`  approverLosesManage: ${flag(risk.approverLosesManage)}`);
  lines.push(`  noActionableManager: ${flag(risk.noActionableManager)}`);
  return lines;
}

const FAILURE_NOTES: Record<string, string> = {
  'approver-loses-manage':
    "nothing applied: the approver would lose MANAGE. Keep the approver's MANAGE, or re-propose and acknowledge the self-loss in the new plan's review",
  'recovery-closed': 'applied state not proven: check the current permissions and ask an admin. Do not re-propose this change',
};

export const DETAILS_HIDDEN_LINE = "details: hidden (you cannot see this plan's contents now)";

function planLines(plan: AccessChangePlan): string[] {
  const lines = [`planId: ${plan.planId}`, `state: ${plan.state}`];
  if (plan.staleReason !== null) lines.push(`staleReason: ${plan.staleReason}`);
  lines.push(`expiresAt: ${plan.expiresAt}`);
  const ex = plan.execution;
  if (ex !== null) {
    lines.push(`outcome: ${ex.outcome}`);
    if (ex.outcome === 'applied-then-superseded') lines.push('  note: applied, then changed again; this is not a guarantee of the current settings');
    if (ex.pendingReason !== null) {
      lines.push(`pendingReason: ${ex.pendingReason}`);
      if (ex.pendingReason === 'recovery-required' && ex.retryAt === null) lines.push('  waiting for an operator to repair; no retry time');
    }
    if (ex.failureCode !== null) {
      lines.push(`failureCode: ${ex.failureCode}`);
      const note = FAILURE_NOTES[ex.failureCode];
      if (note !== undefined) lines.push(`  ${note}`);
    }
    if (ex.operationFailureCode !== null) lines.push(`operationFailureCode: ${ex.operationFailureCode}`);
    if (ex.operationId !== undefined) lines.push(`operationId: ${ex.operationId}`);
    if (ex.retryAt !== null) lines.push(`retryAt: ${ex.retryAt}`);
  }
  if (plan.reviewUrl !== null) lines.push(`reviewUrl: ${plan.reviewUrl}`);
  else lines.push(`reviewUrl: (none) open /_access-change-plans/${plan.planId} on the Wiki`);
  if (plan.restoreOfOperationId !== null) lines.push(`restoreOfOperationId: ${plan.restoreOfOperationId}`);
  lines.push(`creationKey: ${plan.creationKey}`);
  if (plan.replay) lines.push('replay: true');
  if (plan.details === null) {
    lines.push(DETAILS_HIDDEN_LINE);
    return lines;
  }
  lines.push(`hasChanges: ${plan.details.hasChanges}`, `approvable: ${plan.details.approvable}`);
  lines.push(...evaluationLines(plan.details));
  return lines;
}

function previewLines(preview: AccessChangePreview): string[] {
  return [`hasChanges: ${preview.hasChanges}`, `approvable: ${preview.approvable}`, `previewDigest: ${preview.previewDigest}`, ...evaluationLines(preview)];
}

/** A value that can be read as text from an unparseable body: enough to find the plan again. */
function unexpectedResponse(body: unknown): never {
  writeStderr('unexpected response');
  if (typeof body === 'object' && body !== null) {
    for (const field of ['planId', 'state', 'reviewUrl', 'creationKey'] as const) {
      const value = (body as Record<string, unknown>)[field];
      if (typeof value === 'string') writeStderr(`${field}: ${value}`);
    }
  }
  throw new CliError('unexpected response', { exitCode: EXIT.GENERAL });
}

/** Writes the result to stdout and returns the exit code the caller should end with (0 unless `apply` is not applied). */
export function renderAccessChangeResult(input: { surface: Surface; body: unknown; globals: GlobalOptions }): number {
  const { surface, body, globals } = input;
  if (surface === 'preview') {
    const parsed = AccessChangePreviewSchema.safeParse(body);
    if (!parsed.success) return unexpectedResponse(body);
    render(parsed.data, () => previewLines(parsed.data).join('\n'), globals);
    return 0;
  }
  const parsed = AccessChangePlanSchema.safeParse(body);
  if (!parsed.success) return unexpectedResponse(body);
  render(parsed.data, () => planLines(parsed.data).join('\n'), globals);
  return decodeAccessChangeExit({ kind: 'response', surface, body: parsed.data }).exit;
}

// ---------------------------------------------------------------------------------------------
// error reporting

interface ErrorDetails {
  planId?: string;
  operationId?: string;
  creationKey?: string;
  reviewUrl?: string | null;
  retryAt?: string;
  blockers?: AccessChangeBlocker[];
  requiredScope?: string;
  fieldErrors?: Record<string, string[]>;
  formErrors?: string[];
}

/** Details are read only from a body that validates; VALIDATION_ERROR goes through its own schema so fieldErrors survive. */
function readDetails(err: CliError): ErrorDetails {
  if (errorCodeOf(err) === 'VALIDATION_ERROR') {
    const parsed = ValidationErrorSchema.safeParse(err.rawBody);
    return parsed.success ? (parsed.data.error.details ?? {}) : {};
  }
  const parsed = AccessChangeApiErrorSchema.safeParse(err.rawBody);
  const details = parsed.success ? parsed.data.error.details : undefined;
  // The link-claim confirmation is asked only of plan approval, which happens on the Web; it carries nothing to print here.
  if (details === undefined || 'digest' in details) return {};
  return details;
}

function writeDetails(d: ErrorDetails) {
  if (d.planId !== undefined) writeStderr(`planId: ${d.planId}`);
  if (d.creationKey !== undefined) writeStderr(`creationKey: ${d.creationKey}`);
  if (d.operationId !== undefined) writeStderr(`operationId: ${d.operationId}`);
  if (d.reviewUrl !== undefined) {
    if (d.reviewUrl !== null) writeStderr(`reviewUrl: ${d.reviewUrl}`);
    else if (d.planId !== undefined) writeStderr(`reviewUrl: (none) open /_access-change-plans/${d.planId} on the Wiki`);
  }
  if (d.retryAt !== undefined) writeStderr(`retryAt: ${d.retryAt}`);
  if (d.blockers !== undefined && d.blockers.length > 0) writeStderr(`blockers: ${d.blockers.map(blockerLabel).join(', ')}`);
  if (d.formErrors !== undefined) for (const e of d.formErrors) writeStderr(`error: ${e}`);
  if (d.fieldErrors !== undefined) {
    for (const [field, messages] of Object.entries(d.fieldErrors)) for (const m of messages) writeStderr(`error: ${field}: ${m}`);
  }
}

export function reportAccessChangeError(
  err: unknown,
  ctx: { scopeHint: string | ((requiredScope: string | null) => string); resend: ResendCommand | null },
): never {
  if (!(err instanceof CliError)) {
    if (ctx.resend !== null) writeResend(ctx.resend);
    throw new CliError(err instanceof Error ? err.message : String(err), { exitCode: EXIT.GENERAL });
  }
  const details = readDetails(err);
  writeDetails(details);
  const code = errorCodeOf(err);
  if (ctx.resend !== null && (code === 'RATE_LIMITED' || code === 'INTERNAL_ERROR' || err.status === 429 || err.status === 500)) {
    writeResend(ctx.resend);
  }
  if (err.apiCode === 'INSUFFICIENT_SCOPE') {
    const scope = typeof ctx.scopeHint === 'function' ? ctx.scopeHint(details.requiredScope ?? null) : ctx.scopeHint;
    rethrowScopeHint(err, scope);
  }
  if (err.apiCode === 'POLICY_MODEL_REQUIRED') rethrowPolicyModelHint(err);
  throw new CliError(err.message, { exitCode: errorExit(err), apiCode: err.apiCode, status: err.status, rawBody: err.rawBody });
}

function writeResend(resend: ResendCommand) {
  writeStderr(`retry with the same key: ${resend.command}`);
  for (const note of resend.notes) writeStderr(note);
}
