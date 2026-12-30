/**
 * Permission-change plan tools: each maps 1:1 to a plan route, so scope, authority and rate checks all run in the
 * dispatched Hono route. There is no approval tool: a person approves a plan on the Web.
 */
import {
  AccessChangeApiErrorSchema,
  type AccessChangeBlocker,
  AccessChangeCommandSchema,
  type AccessChangePlan,
  AccessChangePlanSchema,
  type AccessChangePreview,
  AccessChangePreviewSchema,
  IDEMPOTENCY_KEY_PATTERN,
  ValidationErrorSchema,
} from '@crowi/api-contract';
import { z } from 'zod';

import type { ApiToolError } from '../dispatch';
import { errorResult, generateNonce, type McpToolResult, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';

/** The one sentence that replaces the "visibility changes only through PUT /pages/grant" guidance. */
export const PLAN_TOOL_SENTENCE =
  "An existing page's permissions are changed by proposing a change with the crowi_*_access_change tools; a person approves it on the Web, and these tools cannot approve.";

const DETAILS_HIDDEN_LINE = "details: hidden (you cannot see this plan's contents now)";

const FAILURE_NOTES: Record<string, string> = {
  'approver-loses-manage':
    "nothing applied: the approver would lose MANAGE. Keep the approver's MANAGE, or re-propose and acknowledge the self-loss in the new plan's review",
  'recovery-closed': 'applied state not proven: check the current permissions and ask an admin. Do not re-propose this change',
};

type Kind = 'preview' | 'propose' | 'get' | 'apply';

const blockerLabel = (b: AccessChangeBlocker): string => ('code' in b ? b.code : b.reason);

/** Names, paths and descriptions come from wiki data, so they ride inside the untrusted fence; everything else is a fixed-form line. */
function evaluationBlock(ev: Pick<AccessChangePreview, 'diff' | 'impact' | 'risk' | 'everyoneRoleId' | 'roleNames' | 'userNames'>): string {
  const { diff, impact, risk, everyoneRoleId, roleNames, userNames } = ev;
  return wrapUntrusted(JSON.stringify({ diff, impact, risk, everyoneRoleId, roleNames, userNames }, null, 2), generateNonce());
}

function evaluationLines(ev: Pick<AccessChangePreview, 'hasChanges' | 'approvable' | 'impact'>): string[] {
  const lines = [`hasChanges: ${ev.hasChanges}`, `approvable: ${ev.approvable}`];
  if (ev.impact.blockers.length > 0) lines.push(`blockers: ${ev.impact.blockers.map(blockerLabel).join(', ')}`);
  return lines;
}

function planLines(plan: AccessChangePlan): string[] {
  const lines = [`planId: ${plan.planId}`, `state: ${plan.state}`];
  if (plan.staleReason !== null) lines.push(`staleReason: ${plan.staleReason}`);
  const ex = plan.execution;
  if (ex !== null) {
    lines.push(`outcome: ${ex.outcome}`);
    if (ex.pendingReason !== null) lines.push(`pendingReason: ${ex.pendingReason}`);
    if (ex.failureCode !== null) {
      lines.push(`failureCode: ${ex.failureCode}`);
      const note = FAILURE_NOTES[ex.failureCode];
      if (note !== undefined) lines.push(note);
    }
    if (ex.operationFailureCode !== null) lines.push(`operationFailureCode: ${ex.operationFailureCode}`);
    if (ex.retryAt !== null) lines.push(`retryAt: ${ex.retryAt}`);
  }
  if (plan.reviewUrl !== null) lines.push(`reviewUrl: ${plan.reviewUrl}`);
  else lines.push(`reviewUrl: (none) a person opens /_access-change-plans/${plan.planId} on the Wiki to review it`);
  if (plan.restoreOfOperationId !== null) lines.push(`restoreOfOperationId: ${plan.restoreOfOperationId}`);
  lines.push(`creationKey: ${plan.creationKey}`, `replay: ${plan.replay}`);
  return lines;
}

const unexpected = (kind: Kind, args: Record<string, unknown>): McpToolResult => ({
  content: [{ type: 'text', text: 'unexpected response' }],
  structuredContent: {
    error: { code: 'UNEXPECTED_RESPONSE' },
    ...(kind === 'propose' && typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
  },
  isError: true,
});

/** An `apply` that is not proven applied is an error result so an unfinished or unknown outcome is never read as done. */
const applyIsError = (plan: AccessChangePlan): boolean => {
  const outcome = plan.execution?.outcome;
  return outcome !== 'applied' && outcome !== 'applied-then-superseded';
};

export const mapAccessChangeResult =
  (kind: Kind) =>
  (body: unknown, args: Record<string, unknown>): McpToolResult => {
    if (kind === 'preview') {
      const parsed = AccessChangePreviewSchema.safeParse(body);
      if (!parsed.success) return unexpected(kind, args);
      const text = [...evaluationLines(parsed.data), `previewDigest: ${parsed.data.previewDigest}`, evaluationBlock(parsed.data)].join('\n');
      return { content: [{ type: 'text', text }], structuredContent: { ...parsed.data, trust: 'untrusted' } };
    }
    const parsed = AccessChangePlanSchema.safeParse(body);
    if (!parsed.success) return unexpected(kind, args);
    const plan = parsed.data;
    const lines = planLines(plan);
    if (plan.details === null) lines.push(DETAILS_HIDDEN_LINE);
    else lines.push(...evaluationLines(plan.details), evaluationBlock(plan.details));
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { ...plan, trust: 'untrusted' },
      ...(kind === 'apply' && applyIsError(plan) ? { isError: true } : {}),
    };
  };

/** Details are read only from a body that validates; a VALIDATION_ERROR goes through its own schema so fieldErrors survive. */
function readDetails(body: unknown, code: string): Record<string, unknown> | undefined {
  if (code === 'VALIDATION_ERROR') {
    const parsed = ValidationErrorSchema.safeParse(body);
    return parsed.success ? parsed.data.error.details : undefined;
  }
  const parsed = AccessChangeApiErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.error.details : undefined;
}

export const mapAccessChangeError = (err: ApiToolError, args: Record<string, unknown>): McpToolResult => {
  const base = errorResult(err);
  const structured = { ...(base.structuredContent ?? {}) } as Record<string, unknown> & { error?: Record<string, unknown> };
  const code = typeof structured.error?.code === 'string' ? structured.error.code : '';
  const details = readDetails(err.body, code);
  const lines = [base.content[0].text];
  if (details !== undefined) {
    structured.error = { ...structured.error, details };
    if (typeof details.planId === 'string') lines.push(`planId: ${details.planId}`);
    if (typeof details.reviewUrl === 'string') lines.push(`reviewUrl: ${details.reviewUrl}`);
    if (typeof details.retryAt === 'string') lines.push(`retryAt: ${details.retryAt}`);
  }
  if (code === 'APPROVAL_REQUIRED') lines.push('A person must approve this plan at the reviewUrl on the Web; this tool cannot approve.');
  if (typeof args.idempotencyKey === 'string') structured.idempotencyKey = args.idempotencyKey;
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: structured, isError: true };
};

const planId = z
  .string()
  .regex(/^[0-9a-f]{24}$/)
  .describe('The plan id (24 lowercase hex characters).');
const command = AccessChangeCommandSchema.describe('The one permission change to evaluate or propose.');
const previewDigest = z.string().optional().describe('The previewDigest of a preview; if the evaluation changed since, the call is refused with PLAN_STALE.');

const COMMON =
  'Page changes (page-policy.*) need the page-access:propose and pages:read scopes; Role and membership changes need roles:propose and roles:read.';

export const accessPlanTools: ToolDescriptor[] = [
  {
    name: 'crowi_preview_access_change',
    description: `Evaluate a permission change without saving it: the diff, who gains or loses access, risk and a previewDigest. ${COMMON}`,
    method: 'POST',
    path: '/access-change-plans/preview',
    schema: z.object({ command, previewDigest }).strict(),
    kind: 'body',
    scope: 'page-access:propose / roles:propose',
    resultMapper: mapAccessChangeResult('preview'),
    errorMapper: mapAccessChangeError,
  },
  {
    name: 'crowi_propose_access_change',
    description: `Save a permission change as a plan for a person to approve. Before calling, make your own 16-128 character URL-safe idempotencyKey and keep it. If the response is lost, call again with the same key and the same arguments to get the same plan. A replay=true response is the plan that key stored earlier, in any state: track its planId (proposed waits for a person to approve; executing, completed or failed: read it with crowi_get_access_change_plan or crowi_apply_access_change_plan; rejected means a person declined, so do not submit the same change again). A new proposal is a different operation with a different key. This tool cannot approve: a person approves at the reviewUrl. An unapproved plan expires after 24 hours, and at most 20 plans can wait for approval at once. Check hasChanges, approvable and blockers before asking for approval. ${COMMON}`,
    method: 'POST',
    path: '/access-change-plans',
    schema: z.object({ command, previewDigest, idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN) }).strict(),
    kind: 'body',
    scope: 'page-access:propose / roles:propose',
    requestFrom: (args) => ({ headers: { 'Idempotency-Key': String(args.idempotencyKey) }, omitFromBody: ['idempotencyKey'] }),
    resultMapper: mapAccessChangeResult('propose'),
    errorMapper: mapAccessChangeError,
  },
  {
    name: 'crowi_get_access_change_plan',
    description: `Read a plan's state, execution result and (while you may see it) its diff, impact and risk. ${COMMON}`,
    method: 'GET',
    path: '/access-change-plans/{planId}',
    schema: z.object({ planId }).strict(),
    kind: 'query',
    scope: 'page-access:propose / roles:propose',
    resultMapper: mapAccessChangeResult('get'),
    errorMapper: mapAccessChangeError,
  },
  {
    name: 'crowi_apply_access_change_plan',
    description: `Ask the server to execute a plan a person has approved, or read its result. It never approves: an unapproved plan answers APPROVAL_REQUIRED with the reviewUrl. The result is an error unless the outcome is applied or applied-then-superseded, so pending and failed are never read as done; call again later while pending. ${COMMON}`,
    method: 'POST',
    path: '/access-change-plans/{planId}/apply',
    schema: z.object({ planId }).strict(),
    kind: 'body',
    scope: 'page-access:propose / roles:propose',
    resultMapper: mapAccessChangeResult('apply'),
    errorMapper: mapAccessChangeError,
  },
];
