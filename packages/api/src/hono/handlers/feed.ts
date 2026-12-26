/**
 * RFC-0027 — `/feeds` routes. Transport only: authentication, scopes, the preview rate limit, request validation and
 * the mapping of a `FeedServices` result to an HTTP response. Visibility, ownership and evaluation live in the service.
 */
import {
  createFeedRoute,
  deleteFeedRoute,
  FEED_LIMITS,
  FEED_SCHEMA_VERSION,
  type FeedKeywordUnavailableCode,
  type FeedSchemaResponse,
  type FeedValidationError,
  feedValidationDetails,
  getFeedRoute,
  getFeedSchemaRoute,
  getFeedUnreadCountsRoute,
  listFeedItemsRoute,
  listFeedsRoute,
  markFeedReadAllRoute,
  markFeedReadRoute,
  previewFeedRoute,
  scopeSatisfies,
  undoFeedReadAllRoute,
  updateFeedRoute,
  type ValidationError,
} from '@crowi/api-contract';
import Debug from 'debug';
import type { Context, TypedResponse } from 'hono';
import type Crowi from 'src/crowi';
import type { FeedNotificationServices } from 'src/service/feed-notification';
import { FEED_ROLES_UNAVAILABLE_REASON, FEED_VISIBILITY_DISCLOSURE, type FeedServices } from 'src/service/feed';
import type { FeedRoleActor, FeedRoleCatalog } from 'src/service/feed-role-reader';
import { type FeedKeywordAvailability, feedKeywordUnavailableMessage } from 'src/service/feed-search';
import { createRateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import type { ZodError } from 'zod';

import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { withRateLimit } from '../middleware/rate-limit';
import { applyScope, insufficientScope } from '../middleware/require-scope';
import { callerCredentialOf } from './_helpers/caller-credential';
import { FEED_FORBIDDEN_BODY, FEED_NOT_FOUND_BODY, feedUnavailableBody, feedVersionConflictBody } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:feed');

export const FEED_PREVIEW_RATE_LIMIT = 60;
export const FEED_PREVIEW_RATE_WINDOW_MS = 60_000;

export const toValidationError = (
  details: ReturnType<typeof feedValidationDetails>,
  keywordUnavailableCode?: FeedKeywordUnavailableCode,
): FeedValidationError => ({
  error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details, ...(keywordUnavailableCode ? { keywordUnavailableCode } : {}) },
});

export const feedValidationHook = (
  result: { success: boolean; error?: ZodError },
  c: Context<CrowiHonoBindings>,
): TypedResponse<ValidationError, 400, 'json'> | undefined => {
  if (result.success || !result.error) return undefined;
  return c.json(toValidationError(feedValidationDetails(result.error)), 400);
};

const conditionDoc = (field: FeedSchemaResponse['conditions'][number]['field'], unavailableReason?: string) =>
  unavailableReason === undefined ? { field, available: true } : { field, available: false, unavailableReason };

const textConditionDoc = (availability: FeedKeywordAvailability): FeedSchemaResponse['conditions'][number] =>
  availability.available
    ? { field: 'text', available: true, indexLagMs: availability.indexLagMs }
    : { field: 'text', available: false, unavailableReason: feedKeywordUnavailableMessage(availability.reason), unavailableCode: availability.reason };

export const buildFeedSchemaResponse = (catalog: FeedRoleCatalog, availability: FeedKeywordAvailability): FeedSchemaResponse => ({
  schemaVersion: FEED_SCHEMA_VERSION,
  description:
    'Evaluate a feed definition over the pages the caller may read. Items are ordered by (updatedAt desc, _id desc); ' +
    'a page with no updatedAt sorts after every dated page. after and before are inclusive of their boundary, ' +
    "and { within: '<n><h|d|w>' } includes the exact instant now - duration. " +
    'since is a timestamp watermark, not a complete change log: a permission, path or role membership change makes pages appear ' +
    "or disappear without producing a new item (no backfill), a move that keeps a page's updatedAt is invisible to since, " +
    'and there are no removal events. To poll, follow nextCursor with the same since until it is absent, ' +
    'then store newestCursor as the next since. ' +
    'author.roles selects the pages created by members of the roles named, by the display names listed in roles. ' +
    'A client that picked an id from that list also sends expectedRoleIds, in the same order as roles. ' +
    'Membership is read on every evaluation: a change applies from the next read, without backfill through since, ' +
    'and readers may infer role membership from the authors of the pages a condition matches. ' +
    'text is one keyword per definition, in match only, and keeps the order above (no relevance ranking). The default mongo ' +
    'driver matches it literally and case-insensitively against the path or the current body; a search engine driver reads ' +
    'it as its search syntax, so a query with no positive word or phrase matches nothing. A search engine index trails saves ' +
    'by the indexLagMs of the text condition (the settle time). A keyword evaluation stops after a bounded search scan, so ' +
    'a response may hold few or no items and still carry nextCursor: keep following it. When polling, keep the newestCursor ' +
    'of the first response and store it only once nextCursor is absent; a degraded or failed response does not advance it.',
  sort: { by: 'updatedAt', dir: 'desc' },
  limits: { ...FEED_LIMITS },
  withinUnits: ['h', 'd', 'w'],
  visibility: { values: ['private', 'restricted', 'workspace'], default: 'private', disclosure: FEED_VISIBILITY_DISCLOSURE },
  conditions: [
    conditionDoc('path'),
    conditionDoc('depth'),
    conditionDoc('author'),
    conditionDoc('author.roles', catalog.available ? undefined : FEED_ROLES_UNAVAILABLE_REASON),
    conditionDoc('lastUpdater'),
    conditionDoc('createdAt'),
    conditionDoc('updatedAt'),
    conditionDoc('type'),
    textConditionDoc(availability),
  ],
  roles: catalog.roles.map(({ id, name }) => ({ id, name })),
  createdAtMeaning:
    'createdAt is the time the page document was first created (a web editor draft is created when the editor opens), ' +
    'not the time it was published; a page opened before the window and published inside it is excluded. ' +
    'It is a filter only, never a sort key or a cursor key.',
});

export const registerFeedRoutes = (
  app: CrowiRouteApp,
  crowi: Crowi,
  services: FeedServices,
  notifications: Pick<FeedNotificationServices, 'hasEnabledSlackNotification' | 'removeByFeed'>,
) => {
  // `/feeds/*` also matches the bare `/feeds`, so a second apply there would authenticate twice.
  app.use('/feeds/*', createJwtAuth(crowi));

  applyScope(app, listFeedsRoute, 'feeds:read');
  applyScope(app, createFeedRoute, 'feeds:write');
  applyScope(app, getFeedSchemaRoute, 'feeds:read');
  applyScope(app, previewFeedRoute, 'feeds:read');
  applyScope(app, previewFeedRoute, 'pages:read');
  applyScope(app, getFeedRoute, 'feeds:read');
  applyScope(app, updateFeedRoute, 'feeds:write');
  applyScope(app, deleteFeedRoute, 'feeds:write');
  applyScope(app, listFeedItemsRoute, 'feeds:read');
  applyScope(app, listFeedItemsRoute, 'pages:read');
  // Read state is the caller's own, so reading scopes are enough for it.
  for (const route of [getFeedUnreadCountsRoute, markFeedReadRoute, markFeedReadAllRoute, undoFeedReadAllRoute]) {
    applyScope(app, route, 'feeds:read');
    applyScope(app, route, 'pages:read');
  }

  // One limiter per app, after the scope guards (a refused token spends nothing) and before body validation.
  const previewLimiter = createRateLimiter({
    name: 'feed-preview',
    limit: FEED_PREVIEW_RATE_LIMIT,
    windowMs: FEED_PREVIEW_RATE_WINDOW_MS,
    redisClient: crowi.redis ?? null,
    keyspace: resolveRedisKeyspaceIfEnabled(crowi),
  });
  app.use(
    '/feeds/preview',
    withRateLimit({ limiter: previewLimiter, wireShape: 'feed-envelope', message: () => 'Feed preview rate limit exceeded. Try again shortly.' }),
  );

  const actorIdOf = (c: Context<CrowiHonoBindings>): string => c.get('user')._id.toString();
  const roleActorOf = (c: Context<CrowiHonoBindings>): FeedRoleActor => ({
    actorId: actorIdOf(c),
    hasRolesReadScope: scopeSatisfies('roles:read', callerCredentialOf(c).scopes),
  });
  // Feed responses differ by reader and by the credential's scopes.
  const noStore = (c: Context<CrowiHonoBindings>): void => c.header('Cache-Control', 'private, no-store');

  return app
    .openapi(
      listFeedsRoute,
      async (c) => {
        const result = await services.listFeeds({ actorId: actorIdOf(c), query: c.req.valid('query') });
        debug('listFeeds %s', result.kind);
        return result.kind === 'ok' ? c.json(result.response, 200) : c.json(toValidationError(result.details), 400);
      },
      feedValidationHook,
    )
    .openapi(
      createFeedRoute,
      async (c) => {
        noStore(c);
        const result = await services.createFeed({ ...roleActorOf(c), request: c.req.valid('json') });
        debug('createFeed %s', result.kind);
        if (result.kind === 'ok') return c.json(result.response, 201);
        if (result.kind === 'unavailable') return c.json(feedUnavailableBody(result.keywordUnavailableCode), 503);
        return c.json(toValidationError(result.details, result.keywordUnavailableCode), 400);
      },
      feedValidationHook,
    )
    .openapi(getFeedSchemaRoute, async (c) => {
      noStore(c);
      const [catalog, availability] = await Promise.all([services.readRoleCatalog(roleActorOf(c)), services.getKeywordAvailability()]);
      return c.json(buildFeedSchemaResponse(catalog, availability), 200);
    })
    .openapi(
      previewFeedRoute,
      async (c) => {
        noStore(c);
        const result = await services.previewFeed({
          ...roleActorOf(c),
          credential: callerCredentialOf(c),
          request: c.req.valid('json'),
          now: new Date(),
        });
        debug('previewFeed %s', result.kind);
        if (result.kind === 'ok') return c.json(result.response, 200);
        if (result.kind === 'unavailable') return c.json(feedUnavailableBody(result.keywordUnavailableCode), 503);
        return c.json(toValidationError(result.details, result.keywordUnavailableCode), 400);
      },
      feedValidationHook,
    )
    .openapi(getFeedUnreadCountsRoute, async (c) => {
      noStore(c);
      const response = await services.countUnreadForVisibleFeeds({ ...roleActorOf(c), now: new Date() });
      debug('countUnreadForVisibleFeeds %d', response.counts.length);
      return c.json(response, 200);
    })
    .openapi(getFeedRoute, async (c) => {
      const { id } = c.req.valid('param');
      noStore(c);
      const result = await services.getFeed({ ...roleActorOf(c), feedId: id });
      debug('getFeed %s %s', id, result.kind);
      return result.kind === 'ok' ? c.json(result.response, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
    })
    .openapi(
      updateFeedRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        // A definition change widens what the owner's digest sends, so it needs `pages:read` while Slack is on.
        if (
          !scopeSatisfies('pages:read', callerCredentialOf(c).scopes) &&
          (await notifications.hasEnabledSlackNotification({ actorId: actorIdOf(c), feedId: id }))
        ) {
          return insufficientScope(c, 'pages:read');
        }
        const result = await services.updateFeed({ ...roleActorOf(c), feedId: id, request: c.req.valid('json') });
        debug('updateFeed %s %s', id, result.kind);
        if (result.kind === 'ok') return c.json(result.response, 200);
        if (result.kind === 'conflict') return c.json(feedVersionConflictBody(result.response.feed), 409);
        if (result.kind === 'forbidden') return c.json(FEED_FORBIDDEN_BODY, 403);
        if (result.kind === 'not-found') return c.json(FEED_NOT_FOUND_BODY, 404);
        if (result.kind === 'unavailable') return c.json(feedUnavailableBody(result.keywordUnavailableCode), 503);
        return c.json(toValidationError(result.details, result.keywordUnavailableCode), 400);
      },
      feedValidationHook,
    )
    .openapi(deleteFeedRoute, async (c) => {
      const { id } = c.req.valid('param');
      const result = await services.deleteFeed({ actorId: actorIdOf(c), feedId: id });
      debug('deleteFeed %s %s', id, result.kind);
      if (result.kind === 'ok') {
        crowi.trackSideEffect(
          Promise.resolve()
            .then(() => notifications.removeByFeed(id))
            .catch(() => debug('notification cleanup failed %s', id)),
        );
        return c.json({ ok: true as const }, 200);
      }
      return result.kind === 'forbidden' ? c.json(FEED_FORBIDDEN_BODY, 403) : c.json(FEED_NOT_FOUND_BODY, 404);
    })
    .openapi(
      listFeedItemsRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.listFeedItems({
          ...roleActorOf(c),
          credential: callerCredentialOf(c),
          feedId: id,
          query: c.req.valid('query'),
          now: new Date(),
        });
        debug('listFeedItems %s %s', id, result.kind);
        if (result.kind === 'ok') return c.json(result.response, 200);
        if (result.kind === 'not-found') return c.json(FEED_NOT_FOUND_BODY, 404);
        if (result.kind === 'unavailable') return c.json(feedUnavailableBody(result.keywordUnavailableCode), 503);
        return c.json(toValidationError(result.details, result.keywordUnavailableCode), 400);
      },
      feedValidationHook,
    )
    .openapi(
      markFeedReadRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.markFeedRead({ actorId: actorIdOf(c), feedId: id, request: c.req.valid('json'), now: new Date() });
        debug('markFeedRead %s %s', id, result.kind);
        return result.kind === 'ok' ? c.json(result.response, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
      },
      feedValidationHook,
    )
    .openapi(
      markFeedReadAllRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.markFeedAllRead({ ...roleActorOf(c), feedId: id, request: c.req.valid('json'), now: new Date() });
        debug('markFeedReadAll %s %s', id, result.kind);
        if (result.kind === 'ok') return c.json(result.response, 200);
        if (result.kind === 'not-found') return c.json(FEED_NOT_FOUND_BODY, 404);
        if (result.kind === 'unavailable') return c.json(feedUnavailableBody(result.keywordUnavailableCode), 503);
        return c.json(toValidationError(result.details, result.keywordUnavailableCode), 400);
      },
      feedValidationHook,
    )
    .openapi(
      undoFeedReadAllRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.undoFeedAllRead({ actorId: actorIdOf(c), feedId: id, request: c.req.valid('json'), now: new Date() });
        debug('undoFeedReadAll %s %s', id, result.kind);
        return result.kind === 'ok' ? c.json(result.response, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
      },
      feedValidationHook,
    );
};
