import { createRoute } from '@hono/zod-openapi';

import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, InvalidPageIdErrorSchema, UserStatusErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { PageNotFoundErrorSchema } from '../schemas/page';
import { PageReadRequestSchema, PageReadResponseSchema, PageUnreadRequestSchema, PageUnreadResponseSchema } from '../schemas/page-read';

const json = <T>(description: string, schema: T) => ({ description, content: { 'application/json': { schema } } });

const errors = {
  400: json('Invalid page_id or revision_id', InvalidPageIdErrorSchema),
  401: json('Authentication required', AuthenticationRequiredErrorSchema),
  403: json('Insufficient scope or inactive user', InsufficientScopeErrorSchema.or(UserStatusErrorSchema)),
  404: json('Page not found (also covers grant-denied)', PageNotFoundErrorSchema),
  500: json('Internal server error', InternalServerErrorSchema),
};

export const markPageReadRoute = createRoute({
  method: 'post',
  path: '/pages/read',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: "Record that the caller has read a page's current revision",
  request: { body: { required: true, content: { 'application/json': { schema: PageReadRequestSchema } } } },
  responses: { 200: json('The read state before and after', PageReadResponseSchema), ...errors },
});

export const markPageUnreadRoute = createRoute({
  method: 'post',
  path: '/pages/unread',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Mark a page as unread for the caller',
  request: { body: { required: true, content: { 'application/json': { schema: PageUnreadRequestSchema } } } },
  responses: { 200: json('The page is unread', PageUnreadResponseSchema), ...errors },
});

export const pageReadRoutes = { markPageReadRoute, markPageUnreadRoute };
