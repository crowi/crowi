/**
 * `GET /wiki-guidelines` — the wiki's page-organization guidelines, read by
 * the web admin screen, the MCP `crowi_get_wiki_guidelines` tool and the CLI.
 * Requires JWT authentication and the `pages:read` scope.
 */
import { createRoute } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { WikiGuidelinesResponseSchema } from '../schemas/wiki-guidelines';

export const getWikiGuidelinesRoute = createRoute({
  method: 'get',
  path: '/wiki-guidelines',
  tags: ['wiki-guidelines'],
  security: [{ bearerAuth: [] }],
  summary: "Get the wiki's page-organization guidelines",
  responses: {
    200: {
      description: 'The effective guidelines (the built-in default when the administrators have not set one)',
      content: { 'application/json': { schema: WikiGuidelinesResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'The token lacks the `pages:read` scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const wikiGuidelinesRoutes = {
  getWikiGuidelinesRoute,
};
