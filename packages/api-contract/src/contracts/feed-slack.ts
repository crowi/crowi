/** RFC-0027 — `GET /feeds/{id}/notify/slack/channels`. */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AuthenticationRequiredErrorSchema,
  ForbiddenErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  UserStatusErrorSchema,
} from '../schemas/common';
import { SlackChannelListResponseSchema } from '../schemas/feed-slack';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { FeedIdParamSchema } from './feed';

const json = <T>(description: string, schema: T) => ({ description, content: { 'application/json': { schema } } });

export const getFeedSlackChannelsRoute = createRoute({
  method: 'get',
  path: '/feeds/{id}/notify/slack/channels',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'List the Slack channels a feed digest can be addressed to: public ones, and the private ones the owner shares with the app',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('The channels, or why there is no list (owner only)', SlackChannelListResponseSchema),
    401: json('Authentication required', AuthenticationRequiredErrorSchema),
    403: json('Insufficient scope, not the owner or inactive user', z.union([InsufficientScopeErrorSchema, ForbiddenErrorSchema, UserStatusErrorSchema])),
    404: json('Feed not found', NotFoundErrorSchema),
    500: json('Internal server error', InternalServerErrorSchema),
  },
});

export const feedSlackRoutes = { getFeedSlackChannelsRoute };
