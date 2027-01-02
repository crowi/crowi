import { createRoute, z } from '@hono/zod-openapi';

import {
  AdminRequiredErrorSchema,
  AuthenticationRequiredErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  UserStatusErrorSchema,
} from '../../schemas/common';
import { FeedDeleteResponseSchema, FeedIdParamSchema } from '../feed';

export const adminDeleteFeedRoute = createRoute({
  method: 'delete',
  path: '/admin/feeds/{id}',
  tags: ['admin.feeds'],
  security: [{ bearerAuth: [] }],
  summary: 'Delete a workspace feed',
  request: { params: FeedIdParamSchema },
  responses: {
    200: { description: 'Feed deleted', content: { 'application/json': { schema: FeedDeleteResponseSchema } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } } },
    403: {
      description: 'Admin web session required or inactive user',
      content: { 'application/json': { schema: z.union([AdminRequiredErrorSchema, UserStatusErrorSchema]) } },
    },
    404: { description: 'Feed not found', content: { 'application/json': { schema: NotFoundErrorSchema } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: InternalServerErrorSchema } } },
  },
});

export const adminFeedRoutes = { adminDeleteFeedRoute };
