/**
 * Policy restore tools: each maps 1:1 to a restore route, so scope, MANAGE and rate checks all run in the dispatched
 * Hono route. Results and errors reuse the plan mappers; a person still approves the resulting plan on the Web.
 */
import { IDEMPOTENCY_KEY_PATTERN } from '@crowi/api-contract';
import { z } from 'zod';

import type { ToolDescriptor } from '../server';
import { mapAccessChangeError, mapAccessChangeResult } from './access-plans';

const operationId = z
  .string()
  .regex(/^[0-9a-f]{24}$/)
  .describe('The id of the completed plan operation whose page policy change is to be undone (24 lowercase hex characters).');

const COMMON =
  'Needs the page-access:propose and pages:read scopes and MANAGE on the page whose permissions were changed. Restore is a new plan a person approves on the Web; it is refused when a page the original change re-pointed has since changed (RESTORE_CONFLICT) or when the change cannot be undone (RESTORE_UNAVAILABLE).';

export const accessRestoreTools: ToolDescriptor[] = [
  {
    name: 'crowi_preview_policy_restore',
    description: `Evaluate restoring a page permission change made by a completed plan, without saving anything: the diff, who gains or loses access and risk. ${COMMON}`,
    method: 'POST',
    path: '/access-change-plans/restore-policy/preview',
    schema: z.object({ operationId }).strict(),
    kind: 'body',
    scope: 'page-access:propose',
    resultMapper: mapAccessChangeResult('preview'),
    errorMapper: mapAccessChangeError,
  },
  {
    name: 'crowi_propose_policy_restore',
    description: `Save a restore of a completed plan's page permission change as a new plan for a person to approve. Before calling, make your own 16-128 character URL-safe idempotencyKey and keep it. If the response is lost, call again with the same key and the same operationId to get the same plan. This tool cannot approve: a person approves at the reviewUrl. An unapproved plan expires after 24 hours, and at most 20 plans can wait for approval at once. ${COMMON}`,
    method: 'POST',
    path: '/access-change-plans/restore-policy',
    schema: z.object({ operationId, idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN) }).strict(),
    kind: 'body',
    scope: 'page-access:propose',
    requestFrom: (args) => ({ headers: { 'Idempotency-Key': String(args.idempotencyKey) }, omitFromBody: ['idempotencyKey'] }),
    resultMapper: mapAccessChangeResult('propose'),
    errorMapper: mapAccessChangeError,
  },
];
