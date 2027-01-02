/**
 * RFC-0027 — customized feeds. Twelve `/feeds` routes.
 *
 * The literal paths `/feeds/schema` and `/feeds/preview` come before `/feeds/{id}`. Request validation failures are
 * answered by a hook passed to `app.openapi` at registration; a `hook` in the route config is not read.
 */
import { createRoute, z } from '@hono/zod-openapi';

import {
  AuthenticationRequiredErrorSchema,
  ForbiddenErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
  UserStatusErrorSchema,
  ValidationErrorSchema,
} from '../schemas/common';
import {
  CreateFeedRequestSchema,
  FeedItemsRequestSchema,
  FeedItemsResponseSchema,
  FeedListResponseSchema,
  FeedPreviewRequestSchema,
  FeedPreviewResponseSchema,
  FeedRateLimitedErrorSchema,
  FeedReadAllRequestSchema,
  FeedReadAllResponseSchema,
  FeedReadRequestSchema,
  FeedReadResponseSchema,
  FeedReadUndoRequestSchema,
  FeedReadUndoResponseSchema,
  FeedResponseSchema,
  FeedSchemaResponseSchema,
  FeedServiceUnavailableErrorSchema,
  FeedUnreadCountsResponseSchema,
  FeedValidationErrorSchema,
  FeedVersionConflictErrorSchema,
  ListFeedsRequestSchema,
  UpdateFeedRequestSchema,
} from '../schemas/feed';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';

export const FeedIdParamSchema = z.object({ id: z.string() });

export const FeedDeleteResponseSchema = z.object({ ok: z.literal(true) });
export type FeedDeleteResponse = z.infer<typeof FeedDeleteResponseSchema>;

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
const definitionInvalid = json('Validation error. `keywordUnavailableCode` says why a `text` condition cannot be used', FeedValidationErrorSchema);
const unavailable = json('Feed evaluation timed out, or the search engine is unavailable', FeedServiceUnavailableErrorSchema);
const writeUnavailable = json('The search engine could not be asked whether keyword feeds are available', FeedServiceUnavailableErrorSchema);

export const listFeedsRoute = createRoute({
  method: 'get',
  path: '/feeds',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'List own feeds and the feeds shared with the caller (`shared` includes workspace and restricted feeds)',
  request: { query: ListFeedsRequestSchema },
  responses: {
    200: json('Feeds, without their definitions', FeedListResponseSchema),
    400: invalid,
    401: unauthorized,
    403: forbidden,
    500: internal,
  },
});

export const createFeedRoute = createRoute({
  method: 'post',
  path: '/feeds',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Create a feed, optionally shared with named users and roles',
  request: { body: { required: true, content: { 'application/json': { schema: CreateFeedRequestSchema } } } },
  responses: {
    201: json('Created feed. Roles the caller cannot select are returned as hidden; `audience` is returned to the owner only', FeedResponseSchema),
    400: definitionInvalid,
    401: unauthorized,
    403: forbidden,
    500: internal,
    503: writeUnavailable,
  },
});

export const getFeedSchemaRoute = createRoute({
  method: 'get',
  path: '/feeds/schema',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Describe the feed definition grammar',
  responses: {
    200: json('Machine readable description of the grammar, with the roles the caller may select', FeedSchemaResponseSchema),
    401: unauthorized,
    403: forbidden,
    500: internal,
  },
});

export const previewFeedRoute = createRoute({
  method: 'post',
  path: '/feeds/preview',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Evaluate a definition without saving it',
  request: { body: { required: true, content: { 'application/json': { schema: FeedPreviewRequestSchema } } } },
  responses: {
    200: json(
      'Matching pages the caller may read, evaluated for this reader and the roles they can select. A request without `cursor` also carries `count`, counted up to `limits.maxCount`',
      FeedPreviewResponseSchema,
    ),
    400: definitionInvalid,
    401: unauthorized,
    403: forbidden,
    429: json('Rate limited', FeedRateLimitedErrorSchema),
    500: internal,
    503: unavailable,
  },
});

export const getFeedRoute = createRoute({
  method: 'get',
  path: '/feeds/{id}',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Get a feed with its definition',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('Feed, as this reader sees it: roles the reader cannot select are returned as hidden', FeedResponseSchema),
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
  },
});

export const updateFeedRoute = createRoute({
  method: 'patch',
  path: '/feeds/{id}',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Update a feed, including who it is shared with (owner only)',
  request: {
    params: FeedIdParamSchema,
    body: { required: true, content: { 'application/json': { schema: UpdateFeedRequestSchema } } },
  },
  responses: {
    200: json('Updated feed. Roles the caller cannot select are returned as hidden; `audience` is returned to the owner only', FeedResponseSchema),
    400: definitionInvalid,
    401: unauthorized,
    403: ownerForbidden,
    404: notFound,
    409: json('The feed has another version than the one sent; nothing changed. `details.feed` is the current feed', FeedVersionConflictErrorSchema),
    500: internal,
    503: writeUnavailable,
  },
});

export const deleteFeedRoute = createRoute({
  method: 'delete',
  path: '/feeds/{id}',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Delete a feed (owner only)',
  request: { params: FeedIdParamSchema },
  responses: {
    200: json('Feed deleted', FeedDeleteResponseSchema),
    401: unauthorized,
    403: ownerForbidden,
    404: notFound,
    500: internal,
  },
});

export const listFeedItemsRoute = createRoute({
  method: 'get',
  path: '/feeds/{id}/items',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Evaluate a feed',
  request: { params: FeedIdParamSchema, query: FeedItemsRequestSchema },
  responses: {
    200: json('Matching pages the caller may read, evaluated for this reader and the roles they can select', FeedItemsResponseSchema),
    400: definitionInvalid,
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
    503: unavailable,
  },
});

export const getFeedUnreadCountsRoute = createRoute({
  method: 'get',
  // Literal path: registered before `/feeds/{id}`.
  path: '/feeds/unread-counts',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Unread page counts of the feeds the caller sees',
  responses: {
    200: json('Unread counts per feed; each is capped, and `truncated` marks a lower bound or a feed left out', FeedUnreadCountsResponseSchema),
    401: unauthorized,
    403: forbidden,
    500: internal,
  },
});

export const markFeedReadRoute = createRoute({
  method: 'post',
  path: '/feeds/{id}/read',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Mark pages as read',
  request: { params: FeedIdParamSchema, body: { required: true, content: { 'application/json': { schema: FeedReadRequestSchema } } } },
  responses: {
    200: json('One result per requested page, in order; a page the caller cannot read reads like a missing one', FeedReadResponseSchema),
    400: invalid,
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
  },
});

export const markFeedReadAllRoute = createRoute({
  method: 'post',
  path: '/feeds/{id}/read-all',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Mark the unread pages of a feed as read',
  request: { params: FeedIdParamSchema, body: { required: false, content: { 'application/json': { schema: FeedReadAllRequestSchema } } } },
  responses: {
    200: json('The pages marked, with their earlier state for undo', FeedReadAllResponseSchema),
    400: definitionInvalid,
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
    503: unavailable,
  },
});

export const undoFeedReadAllRoute = createRoute({
  method: 'post',
  path: '/feeds/{id}/read-all/undo',
  tags: ['feed'],
  security: [{ bearerAuth: [] }],
  summary: 'Undo "mark all read"',
  request: { params: FeedIdParamSchema, body: { required: true, content: { 'application/json': { schema: FeedReadUndoRequestSchema } } } },
  responses: {
    200: json("The caller's read state restored", FeedReadUndoResponseSchema),
    400: invalid,
    401: unauthorized,
    403: forbidden,
    404: notFound,
    500: internal,
  },
});

export const feedRoutes = {
  listFeedsRoute,
  createFeedRoute,
  getFeedSchemaRoute,
  previewFeedRoute,
  getFeedUnreadCountsRoute,
  getFeedRoute,
  updateFeedRoute,
  deleteFeedRoute,
  listFeedItemsRoute,
  markFeedReadRoute,
  markFeedReadAllRoute,
  undoFeedReadAllRoute,
};
