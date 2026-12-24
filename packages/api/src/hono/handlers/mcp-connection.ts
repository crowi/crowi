/**
 * What the personal settings MCP section needs to guide a user.
 *
 *   GET /me/mcp-connection — the scope cap and, while external clients are on, the allowed hosts
 *
 * Rides `registerMeRoutes`'s broad `/me/*` `createJwtAuth` apply (see `hono/index.ts`) and answers a web session only, like `/me/oauth-sessions`.
 *
 * Only the administrator's cap and allowed hosts are returned, never the client catalogue. While external clients are off the hosts are empty, so a switched-off setting is not shown to users.
 */
import type { ForbiddenError } from '@crowi/api-contract';
import { getMcpConnectionRoute } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { readExternalOAuthPolicy } from 'src/service/external-oauth-policy';

import type { CrowiRouteApp } from '../app';
import { INTERNAL_ERROR_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:mcp-connection');

const FORBIDDEN_BODY: ForbiddenError = {
  error: {
    code: 'FORBIDDEN',
    message: 'MCP connection details are only available from a web session.',
  },
};

export const registerMcpConnectionRoutes = (app: CrowiRouteApp, crowi: Crowi) =>
  app.openapi(getMcpConnectionRoute, async (c) => {
    if (c.get('authContext').kind !== 'web') {
      return c.json(FORBIDDEN_BODY, 403);
    }
    try {
      const policy = await readExternalOAuthPolicy(crowi);
      return c.json({ scopeCap: policy.scopeCap, externalHosts: policy.enabled ? [...policy.allowedHosts] : [] }, 200);
    } catch {
      debug('getMcpConnection: policy read failed');
      return c.json(INTERNAL_ERROR_BODY, 500);
    }
  });
