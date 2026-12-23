/**
 * `page.batchMove` — moving many Pages by a mapping table (`/pages/batch-moves*`).
 *
 * Auth rides on the `/pages/*` JWT apply the revision handler installs; scopes are attached per route. Planning and
 * the refusal rules live in `batch-move-planner`; this module only shapes requests and answers.
 */
import { BATCH_MOVE_CONFLICT_MESSAGES, batchMovePreviewRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import type Crowi from 'src/crowi';
import { assertBatchMoveNotBusy, type BatchPlanRefusal, planBatchMove, toBatchMovePreview } from 'src/service/page-access/batch-move-planner';
import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';
import { answerRefusal, sendHierarchyAnswer } from './page-hierarchy-responses';

const debug = Debug('crowi:hono:handlers:batch-move');

const POLICY_MODEL_REQUIRED_BODY = {
  error: { code: 'POLICY_MODEL_REQUIRED' as const, message: 'Page access policies are not in effect on this server yet' as const },
};

/** The answer of a request the planner refused as a whole. */
function answerPlanRefusal(c: Context, refusal: BatchPlanRefusal): Response {
  switch (refusal.status) {
    case 400:
      return c.json({ error: { code: refusal.code, message: BATCH_MOVE_CONFLICT_MESSAGES[refusal.code] } }, 400);
    case 409:
      if (refusal.code === 'POLICY_MODEL_REQUIRED') return c.json(POLICY_MODEL_REQUIRED_BODY, 409);
      return sendHierarchyAnswer(c, answerRefusal({ status: 409, code: refusal.code }));
    case 'stopped':
      // Only a caller that passes `onEntry` can stop a plan; a route does not.
      return c.json(INTERNAL_ERROR_BODY, 500);
  }
}

export const registerBatchMoveRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  applyScope(app, batchMovePreviewRoute, 'pages:write');

  return app.openapi(batchMovePreviewRoute, async (c) => {
    try {
      const result = await planBatchMove(crowi, { actor: c.get('user'), moves: c.req.valid('json').moves });
      if (!result.ok) return answerPlanRefusal(c, result.refusal) as never;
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
};
