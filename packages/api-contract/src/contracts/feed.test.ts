import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FeedItemsResponseSchema,
  FeedPreviewResponseSchema,
  FeedSchemaResponseSchema,
  FeedServiceUnavailableErrorSchema,
  FeedTimeConditionSchema,
  FeedValidationErrorSchema,
  FeedVersionConflictErrorSchema,
} from '../schemas/feed';
import { adminFeedRoutes } from './admin/feed';
import { feedRoutes } from './feed';

const shapeOf = (route: { method: string; path: string; security?: unknown; responses: Record<string, unknown> }) => ({
  method: route.method,
  path: route.path,
  security: route.security,
  statuses: Object.keys(route.responses).map(Number).sort(),
});

const bearer = [{ bearerAuth: [] }];

describe('feed route contract', () => {
  it('lists the twelve routes with the literal paths ahead of /feeds/{id}', () => {
    assert.deepEqual(Object.keys(feedRoutes), [
      'listFeedsRoute',
      'createFeedRoute',
      'getFeedSchemaRoute',
      'previewFeedRoute',
      'getFeedUnreadCountsRoute',
      'getFeedRoute',
      'updateFeedRoute',
      'deleteFeedRoute',
      'listFeedItemsRoute',
      'markFeedReadRoute',
      'markFeedReadAllRoute',
      'undoFeedReadAllRoute',
    ]);
    assert.deepEqual(
      Object.values(feedRoutes).map((route) => shapeOf(route)),
      [
        { method: 'get', path: '/feeds', security: bearer, statuses: [200, 400, 401, 403, 500] },
        { method: 'post', path: '/feeds', security: bearer, statuses: [201, 400, 401, 403, 500, 503] },
        { method: 'get', path: '/feeds/schema', security: bearer, statuses: [200, 401, 403, 500] },
        { method: 'post', path: '/feeds/preview', security: bearer, statuses: [200, 400, 401, 403, 429, 500, 503] },
        { method: 'get', path: '/feeds/unread-counts', security: bearer, statuses: [200, 401, 403, 500] },
        { method: 'get', path: '/feeds/{id}', security: bearer, statuses: [200, 401, 403, 404, 500] },
        { method: 'patch', path: '/feeds/{id}', security: bearer, statuses: [200, 400, 401, 403, 404, 409, 500, 503] },
        { method: 'delete', path: '/feeds/{id}', security: bearer, statuses: [200, 401, 403, 404, 500] },
        { method: 'get', path: '/feeds/{id}/items', security: bearer, statuses: [200, 400, 401, 403, 404, 500, 503] },
        { method: 'post', path: '/feeds/{id}/read', security: bearer, statuses: [200, 400, 401, 403, 404, 500] },
        { method: 'post', path: '/feeds/{id}/read-all', security: bearer, statuses: [200, 400, 401, 403, 404, 500, 503] },
        { method: 'post', path: '/feeds/{id}/read-all/undo', security: bearer, statuses: [200, 400, 401, 403, 404, 500] },
      ],
    );
    for (const route of Object.values(feedRoutes)) assert.ok(!('hook' in route));
  });

  it('lets a 400 or 503 name why keyword feeds are unavailable, and stay as before without it', () => {
    const invalid = { code: 'VALIDATION_ERROR', message: 'm' };
    const unavailable = { code: 'SERVICE_UNAVAILABLE', feature: 'feed', message: 'm' };
    for (const [schema, error] of [
      [FeedValidationErrorSchema, invalid],
      [FeedServiceUnavailableErrorSchema, unavailable],
    ] as const) {
      assert.equal(schema.safeParse({ error }).success, true);
      assert.equal(schema.safeParse({ error: { ...error, keywordUnavailableCode: 'unreachable' } }).success, true);
      assert.equal(schema.safeParse({ error: { ...error, keywordUnavailableCode: 'other' } }).success, false);
    }
  });

  it('answers a preview with a count, an update conflict with the feed, and leaves the items response as it was', () => {
    const schemaOf = (route: { responses: object }, status: number) =>
      (route.responses as Record<number, { content: { 'application/json': { schema: unknown } } }>)[status].content['application/json'].schema;
    assert.equal(schemaOf(feedRoutes.previewFeedRoute, 200), FeedPreviewResponseSchema);
    assert.equal(schemaOf(feedRoutes.listFeedItemsRoute, 200), FeedItemsResponseSchema);
    assert.equal(schemaOf(feedRoutes.updateFeedRoute, 409), FeedVersionConflictErrorSchema);
    assert.match((feedRoutes.previewFeedRoute.responses as Record<number, { description: string }>)[200].description, /`count`/);
  });

  it('has one admin route', () => {
    assert.deepEqual(Object.keys(adminFeedRoutes), ['adminDeleteFeedRoute']);
    assert.deepEqual(shapeOf(adminFeedRoutes.adminDeleteFeedRoute), {
      method: 'delete',
      path: '/admin/feeds/{id}',
      security: bearer,
      statuses: [200, 401, 403, 404, 500],
    });
  });

  it('describes what each reader can select and see of roles', () => {
    const described = (route: { responses: object }, status: number) => (route.responses as Record<number, { description: string }>)[status].description;
    for (const [route, status] of [
      [feedRoutes.createFeedRoute, 201],
      [feedRoutes.getFeedRoute, 200],
      [feedRoutes.updateFeedRoute, 200],
    ] as const) {
      assert.match(described(route, status), /[Rr]oles the (caller|reader) cannot select are returned as hidden/);
    }
    for (const route of [feedRoutes.previewFeedRoute, feedRoutes.listFeedItemsRoute]) {
      assert.match(described(route, 200), /evaluated for this reader and the roles they can select/);
    }
    assert.match(described(feedRoutes.getFeedSchemaRoute, 200), /with the roles the caller may select/);
  });

  it('states that after and before include their boundary', () => {
    assert.match(FeedTimeConditionSchema.shape.after.description ?? '', /inclusive.*within includes the exact instant now - duration/);
    assert.match(FeedTimeConditionSchema.shape.before.description ?? '', /inclusive/);
    assert.equal(FeedSchemaResponseSchema.description, 'after and before are inclusive of their boundary.');
  });
});
