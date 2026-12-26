/**
 * `PUT /admin/wiki-guidelines` — save the wiki's page-organization
 * guidelines. The handler installs `createJwtAdminRequired(crowi)`.
 */
import { createRoute } from '@hono/zod-openapi';

import { AdminRequiredErrorSchema, AuthenticationRequiredErrorSchema, InternalServerErrorSchema, ValidationErrorSchema } from '../../schemas/common';
import { UpdateWikiGuidelinesRequestSchema, WikiGuidelinesResponseSchema } from '../../schemas/wiki-guidelines';

export const updateWikiGuidelinesRoute = createRoute({
  method: 'put',
  path: '/admin/wiki-guidelines',
  tags: ['admin.wiki-guidelines'],
  security: [{ bearerAuth: [] }],
  summary: 'Save the wiki page-organization guidelines',
  description: 'An empty, whitespace-only or default-identical text is stored as an empty string, which resets the guidelines to the built-in default.',
  request: {
    body: {
      content: { 'application/json': { schema: UpdateWikiGuidelinesRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The effective guidelines after saving',
      content: { 'application/json': { schema: WikiGuidelinesResponseSchema } },
    },
    400: {
      description: 'Validation error (text longer than the limit)',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Admin permission required',
      content: { 'application/json': { schema: AdminRequiredErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const adminWikiGuidelinesRoutes = {
  updateWikiGuidelinesRoute,
};
