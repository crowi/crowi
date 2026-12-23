/**
 * `page.batchMove` — moving many Pages by a mapping table (`/pages/batch-moves*`).
 *
 * Auth rides on the `/pages/*` JWT apply the revision handler installs; scopes are attached per route. Planning and
 * the refusal rules live in `batch-move-planner`; this module only shapes requests and answers.
 */
import { BATCH_MOVE_CONFLICT_MESSAGES, batchMoveExecuteRoute, batchMovePreviewRoute, batchMoveStatusRoute, IDEMPOTENCY_KEY_PATTERN } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { type BatchMoveRefusal, executeBatchMoveCommand, readBatchMoveResult, readBatchMoveStatus } from 'src/service/page-access/batch-move-operations';
import { assertBatchMoveNotBusy, planBatchMove, toBatchMovePreview } from 'src/service/page-access/batch-move-planner';
import { toPageHistoryEventSource } from 'src/service/page-history/page-event-command';
import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INTERNAL_ERROR_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { answerFailure, answerRefusal, hierarchyConflictBody, IDEMPOTENCY_KEY_CONFLICT_BODY, sendHierarchyAnswer } from './page-hierarchy-responses';

const debug = Debug('crowi:hono:handlers:batch-move');

const POLICY_MODEL_REQUIRED_BODY = {
  error: { code: 'POLICY_MODEL_REQUIRED' as const, message: 'Page access policies are not in effect on this server yet' as const },
};

/** The answer of a request refused before any operation existed. */
function answerBatchRefusal(c: Context, refusal: BatchMoveRefusal): Response {
  switch (refusal.status) {
    case 400:
      return c.json({ error: { code: refusal.code, message: BATCH_MOVE_CONFLICT_MESSAGES[refusal.code] } }, 400);
    case 403:
    case 404:
      return sendHierarchyAnswer(c, answerRefusal({ status: refusal.status }));
    case 409:
      if (refusal.code === 'POLICY_MODEL_REQUIRED') return c.json(POLICY_MODEL_REQUIRED_BODY, 409);
      if (refusal.code === 'PREVIEW_STALE') return c.json(hierarchyConflictBody('PREVIEW_STALE'), 409);
      return sendHierarchyAnswer(c, answerRefusal({ status: 409, code: refusal.code }));
    case 'stopped':
      // Only a caller that passes `onEntry` can stop a plan; a route does not.
      return c.json(INTERNAL_ERROR_BODY, 500);
  }
}

export const registerBatchMoveRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  applyScope(app, batchMovePreviewRoute, 'pages:write');
  applyScope(app, batchMoveExecuteRoute, 'pages:write');
  applyScope(app, batchMoveStatusRoute, 'pages:write');

  const withPreview = app.openapi(batchMovePreviewRoute, async (c) => {
    try {
      const result = await planBatchMove(crowi, { actor: c.get('user'), moves: c.req.valid('json').moves });
      if (!result.ok) return answerBatchRefusal(c, result.refusal) as never;
      // Only a batch that could run asks whether it would have to wait; an unresolved entry names no path to check.
      if (result.plan.conflicts.length === 0) {
        const busy = await assertBatchMoveNotBusy(crowi, result.plan);
        if (busy) return sendHierarchyAnswer(c, answerRefusal(busy)) as never;
      }
      return c.json(toBatchMovePreview(result.plan), 200);
    } catch (err) {
      debug('batchMovePreview failed: %s', (err as Error).name);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });

  const withExecute = withPreview.openapi(batchMoveExecuteRoute, async (c) => {
    try {
      const idempotencyKey = c.req.header('idempotency-key');
      if (!idempotencyKey) {
        return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
      }
      if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        return c.json({ error: { code: 'VALIDATION_ERROR' as const, message: 'Idempotency-Key must be 16-128 URL-safe characters.' } }, 400) as never;
      }
      const body = c.req.valid('json');
      const outcome = await executeBatchMoveCommand(crowi, {
        actor: c.get('user'),
        moves: body.moves,
        previewToken: body.previewToken,
        idempotencyKey,
        source: toPageHistoryEventSource(c.get('authContext')?.kind),
        dispatcher: createAdminAuthorizationDispatcher(crowi),
      });
      switch (outcome.kind) {
        case 'completed':
          return c.json(await readBatchMoveResult(crowi, new Types.ObjectId(outcome.operationId)), 200);
        case 'pending':
          return c.json({ outcome: 'pending' as const, operationId: outcome.operationId, retryAt: outcome.retryAt?.toISOString() ?? null }, 202);
        case 'refused':
          return answerBatchRefusal(c, outcome.refusal) as never;
        case 'failed':
          return sendHierarchyAnswer(c, answerFailure(outcome.code, outcome.details)) as never;
        case 'invalid-envelope':
          return c.json({ error: { code: 'VALIDATION_ERROR' as const, message: 'The request is too large to accept.' } }, 400) as never;
        case 'idempotency-conflict':
          return c.json(IDEMPOTENCY_KEY_CONFLICT_BODY, 409);
      }
    } catch (err) {
      debug('batchMoveExecute failed: %s', (err as Error).name);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });

  return withExecute.openapi(batchMoveStatusRoute, async (c) => {
    try {
      const status = await readBatchMoveStatus(crowi, c.req.valid('param').operationId, c.get('user')._id);
      return status ? c.json(status, 200) : c.json(PAGE_NOT_FOUND_BODY, 404);
    } catch (err) {
      debug('batchMoveStatus failed: %s', (err as Error).name);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
