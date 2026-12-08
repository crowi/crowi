/**
 * `access.self` — `GET /access/me`: the caller's own Roles, Wiki-default access and readable policy anchors. Needs
 * `pages:read` and nothing else (no admin, `profile:read` or `roles:read`). Read-only; every failure answers a fixed
 * body, never an id, a path or a driver message.
 */
import { getMyAccessRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { AuthorizationModelError } from 'src/models/authorization-model-support';
import { SelfAccessReadError, readSelfAccessOverview } from 'src/service/page-access/self-access';
import { createLogger } from 'src/util/logger';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';
import { callerCredentialOf } from './_helpers/caller-credential';

const logger = () => createLogger('crowi:hono:handlers:self-access');

const POLICY_MODEL_REQUIRED_BODY = {
  error: { code: 'POLICY_MODEL_REQUIRED' as const, message: 'Page access policies are not in effect on this server yet' as const },
};
const STALE_BODY = { error: { code: 'POLICY_REVISION_STALE' as const, message: 'Access information changed; retry the request' as const } };
const UNAVAILABLE_BODY = {
  error: { code: 'AUTHORIZATION_UNAVAILABLE' as const, message: 'Access information is temporarily unavailable' as const },
};
const AUTH_REQUIRED_BODY = { error: { code: 'AUTHENTICATION_REQUIRED' as const, message: 'Authentication is required' as const } };
const INTERNAL_BODY = { error: { code: 'INTERNAL_ERROR' as const, message: 'Internal server error' as const } };

export const registerSelfAccessRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  app.use('/access/me', createJwtAuth(crowi));
  applyScope(app, getMyAccessRoute, 'pages:read');

  return app.openapi(getMyAccessRoute, async (c) => {
    c.header('Cache-Control', 'private, no-store');
    const { after, limit } = c.req.valid('query');
    try {
      const result = await readSelfAccessOverview(crowi, {
        actorId: c.get('user')._id as Types.ObjectId,
        credential: callerCredentialOf(c),
        after: after ? new Types.ObjectId(after) : undefined,
        limit,
      });
      if (result.kind === 'model-required') return c.json(POLICY_MODEL_REQUIRED_BODY, 409);
      if (result.kind === 'actor-unavailable') return c.json(AUTH_REQUIRED_BODY, 401);
      return c.json(result.body, 200);
    } catch (err) {
      if (err instanceof SelfAccessReadError) {
        logger().warn('self access read refused', { route: '/access/me', code: err.code, module: 'self-access' });
        return err.code === 'stale' ? c.json(STALE_BODY, 409) : c.json(UNAVAILABLE_BODY, 503);
      }
      logger().warn('self access read failed', {
        route: '/access/me',
        code: err instanceof AuthorizationModelError ? err.code : 'unexpected',
        module: 'self-access',
      });
      return c.json(INTERNAL_BODY, 500);
    }
  });
};
