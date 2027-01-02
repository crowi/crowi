/** RFC-0027 — the five `/feeds/{id}/notify` routes. */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AuthenticationRequiredErrorSchema,
  ForbiddenErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  ServiceUnavailableErrorSchema,
  UserStatusErrorSchema,
  ValidationErrorSchema,
} from '../schemas/common';
import { FeedRateLimitedErrorSchema } from '../schemas/feed';
import {
  FeedDigestSendFailedErrorSchema,
  FeedNotificationCrowiResponseSchema,
  FeedNotificationSettingsResponseSchema,
  UpdateFeedCrowiNotificationRequestSchema,
  UpdateFeedSlackNotificationRequestSchema,
} from '../schemas/feed-notification';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { FeedIdParamSchema } from './feed';

const json = <T>(description: string, schema: T) => ({ description, content: { 'application/json': { schema } } });

const unauthorized = json('Authentication required', AuthenticationRequiredErrorSchema);
const forbidden = json('Insufficient scope or inactive user', z.union([InsufficientScopeErrorSchema, UserStatusErrorSchema]));
const ownerForbidden = json(
  'Insufficient scope, not the owner or inactive user',
  z.union([InsufficientScopeErrorSchema, ForbiddenErrorSchema, UserStatusErrorSchema]),
);
const invalid = json('Validation error', ValidationErrorSchema);
const notFound = json('Feed not found', NotFoundErrorSchema);
const internal = json('Internal server error', InternalServerErrorSchema);

export const getFeedNotificationRoute = createRoute({
  method: 'get',
  path: '/feeds/{id}/notify',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Get the notification settings of a feed',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('Settings. Delivery state is returned to the owner only', FeedNotificationSettingsResponseSchema),
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
  },
});

export const updateFeedSlackNotificationRoute = createRoute({
  method: 'patch',
  path: '/feeds/{id}/notify/slack',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Change the Slack digest settings of a feed (owner only)',
  request: { params: FeedIdParamSchema, body: { required: true, content: { 'application/json': { schema: UpdateFeedSlackNotificationRequestSchema } } } },
  responses: {
    200: json('Updated settings', FeedNotificationSettingsResponseSchema),
    400: invalid,
    401: unauthorized,
    403: ownerForbidden,
    404: notFound,
    500: internal,
    503: json('Slack could not be asked about the channel; nothing was saved', ServiceUnavailableErrorSchema),
  },
});

export const updateFeedCrowiNotificationRoute = createRoute({
  method: 'patch',
  path: '/feeds/{id}/notify/crowi',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: "Turn the caller's own Crowi notification of a feed on or off",
  request: { params: FeedIdParamSchema, body: { required: true, content: { 'application/json': { schema: UpdateFeedCrowiNotificationRequestSchema } } } },
  responses: {
    200: json('The new setting', FeedNotificationCrowiResponseSchema),
    400: invalid,
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
  },
});

export const testFeedSlackNotificationRoute = createRoute({
  method: 'post',
  path: '/feeds/{id}/notify/slack/test',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Send one test digest now (owner only)',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('Sent', z.object({ ok: z.literal(true) })),
    400: invalid,
    401: unauthorized,
    403: ownerForbidden,
    404: notFound,
    429: json('A test message was sent recently', FeedRateLimitedErrorSchema),
    500: internal,
    502: json('The destination refused or failed the message', FeedDigestSendFailedErrorSchema),
    503: json('No plugin can post digests, or the feed cannot be evaluated', ServiceUnavailableErrorSchema),
  },
});

export const resumeFeedSlackNotificationRoute = createRoute({
  method: 'post',
  path: '/feeds/{id}/notify/slack/resume',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Resume a paused Slack digest from the next scheduled time (owner only)',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('Settings after resuming', FeedNotificationSettingsResponseSchema),
    401: unauthorized,
    403: ownerForbidden,
    404: notFound,
    500: internal,
  },
});

export const feedNotificationRoutes = {
  getFeedNotificationRoute,
  updateFeedSlackNotificationRoute,
  updateFeedCrowiNotificationRoute,
  testFeedSlackNotificationRoute,
  resumeFeedSlackNotificationRoute,
};
