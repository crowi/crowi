/**
 * What the personal settings MCP section shows, under the `/me/*` prefix.
 *
 * **Web-session only**, like `/me/oauth-sessions`: a PAT or OAuth bearer is rejected with 403 `FORBIDDEN`. The 403 union also carries `UserStatusErrorSchema` for the shared `createJwtAuth` boundary.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, ForbiddenErrorSchema, InternalServerErrorSchema, UserStatusErrorSchema } from '../schemas/common';
import { McpConnectionResponseSchema } from '../schemas/mcp-connection';

const ForbiddenOrUserStatusSchema = z.union([ForbiddenErrorSchema, UserStatusErrorSchema]);

export const getMcpConnectionRoute = createRoute({
  method: 'get',
  path: '/me/mcp-connection',
  tags: ['me'],
  security: [{ bearerAuth: [] }],
  summary: 'The scope cap and the external AI service hosts allowed on this wiki',
  responses: {
    200: {
      description: 'MCP connection guidance for the current user',
      content: { 'application/json': { schema: McpConnectionResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Only available from a web session, or the account is not active',
      content: { 'application/json': { schema: ForbiddenOrUserStatusSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const mcpConnectionRoutes = {
  getMcpConnectionRoute,
};
