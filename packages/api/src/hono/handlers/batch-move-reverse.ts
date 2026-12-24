/**
 * `GET /pages/batch-moves/{operationId}/reverse` — the table that moves the caller's own batch back.
 *
 * Auth rides on the `/pages/*` JWT apply the revision handler installs, like the other batch-move routes; only the
 * scope is attached here. The table is built by `batch-move-reverse`.
 */
import { BATCH_MOVE_NOT_FINISHED_MESSAGE, batchMoveReverseRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import { buildBatchMoveReverse } from 'src/service/page-access/batch-move-reverse';
import type { CrowiHonoBindings } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INTERNAL_ERROR_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:batch-move-reverse');

const NOT_FINISHED_BODY = {
  error: { code: 'BATCH_MOVE_NOT_FINISHED', message: BATCH_MOVE_NOT_FINISHED_MESSAGE },
} as const;

export const registerBatchMoveReverseRoute = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  applyScope(app, batchMoveReverseRoute, 'pages:write');

  return app.openapi(batchMoveReverseRoute, async (c) => {
    try {
      const outcome = await buildBatchMoveReverse(crowi, { operationId: c.req.valid('param').operationId, actor: c.get('user') });
      if (outcome.kind === 'not-found') return c.json(PAGE_NOT_FOUND_BODY, 404);
      if (outcome.kind === 'not-finished') return c.json(NOT_FINISHED_BODY, 409);
      return c.json(outcome.reverse, 200);
    } catch (err) {
      debug('batchMoveReverse failed: %s', (err as Error).name);
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
};
