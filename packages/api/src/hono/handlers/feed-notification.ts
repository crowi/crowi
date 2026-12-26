/**
 * RFC-0027 — `/feeds/{id}/notify` routes. Transport only; who may do what lives in the service. Authentication is the
 * `/feeds/*` apply `registerFeedRoutes` installs, so these register after it.
 */
import {
  getFeedNotificationRoute,
  resumeFeedSlackNotificationRoute,
  testFeedSlackNotificationRoute,
  updateFeedCrowiNotificationRoute,
  updateFeedSlackNotificationRoute,
} from '@crowi/api-contract';
import Debug from 'debug';
import type { Context } from 'hono';
import { confirmedEmailOf, type FeedNotificationServices } from 'src/service/feed-notification';

import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { applyScope } from '../middleware/require-scope';
import { FEED_FORBIDDEN_BODY, FEED_NOT_FOUND_BODY, FEED_NOTIFICATION_UNAVAILABLE_BODY } from './_helpers/errors';
import { feedValidationHook, toValidationError } from './feed';

const debug = Debug('crowi:hono:handlers:feed-notification');

export const registerFeedNotificationRoutes = (app: CrowiRouteApp, services: FeedNotificationServices) => {
  applyScope(app, getFeedNotificationRoute, 'feeds:read');
  // Sending reads pages as the owner, so changing what is sent needs `pages:read` too.
  for (const route of [updateFeedSlackNotificationRoute, testFeedSlackNotificationRoute, resumeFeedSlackNotificationRoute]) {
    applyScope(app, route, 'feeds:write');
    applyScope(app, route, 'pages:read');
  }
  applyScope(app, updateFeedCrowiNotificationRoute, 'feeds:read');

  const actorIdOf = (c: Context<CrowiHonoBindings>): string => c.get('user')._id.toString();
  const noStore = (c: Context<CrowiHonoBindings>): void => c.header('Cache-Control', 'private, no-store');

  return app
    .openapi(getFeedNotificationRoute, async (c) => {
      const { id } = c.req.valid('param');
      noStore(c);
      const result = await services.getSettings({ actorId: actorIdOf(c), feedId: id });
      debug('getSettings %s %s', id, result.kind);
      return result.kind === 'ok' ? c.json(result.response, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
    })
    .openapi(
      updateFeedSlackNotificationRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.updateSlackSettings({
          actorId: actorIdOf(c),
          feedId: id,
          request: c.req.valid('json'),
          viewerEmail: confirmedEmailOf(c.get('user')),
          now: new Date(),
        });
        debug('updateSlackSettings %s %s', id, result.kind);
        if (result.kind === 'ok') return c.json(result.response, 200);
        if (result.kind === 'forbidden') return c.json(FEED_FORBIDDEN_BODY, 403);
        if (result.kind === 'not-found') return c.json(FEED_NOT_FOUND_BODY, 404);
        if (result.kind === 'unavailable') return c.json(FEED_NOTIFICATION_UNAVAILABLE_BODY, 503);
        return c.json(toValidationError(result.details), 400);
      },
      feedValidationHook,
    )
    .openapi(
      updateFeedCrowiNotificationRoute,
      async (c) => {
        const { id } = c.req.valid('param');
        noStore(c);
        const result = await services.updateCrowiPreference({ actorId: actorIdOf(c), feedId: id, enabled: c.req.valid('json').enabled, now: new Date() });
        debug('updateCrowiPreference %s %s', id, result.kind);
        return result.kind === 'ok' ? c.json(result.response, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
      },
      feedValidationHook,
    )
    .openapi(testFeedSlackNotificationRoute, async (c) => {
      const { id } = c.req.valid('param');
      noStore(c);
      const result = await services.testSend({ actorId: actorIdOf(c), feedId: id, now: new Date() });
      debug('testSend %s %s', id, result.kind);
      switch (result.kind) {
        case 'ok':
          return c.json({ ok: true as const }, 200);
        case 'not-found':
          return c.json(FEED_NOT_FOUND_BODY, 404);
        case 'forbidden':
          return c.json(FEED_FORBIDDEN_BODY, 403);
        case 'validation-error':
          return c.json(toValidationError(result.details), 400);
        case 'rate-limited':
          return c.json(
            {
              error: {
                code: 'RATE_LIMITED' as const,
                message: 'A test message was sent recently. Try again shortly.',
                details: { retryAfterSeconds: result.retryAfterSeconds },
              },
            },
            429,
          );
        case 'unavailable':
          return c.json(FEED_NOTIFICATION_UNAVAILABLE_BODY, 503);
        case 'send-failed':
          return c.json(
            {
              error: {
                code: 'FEED_DIGEST_SEND_FAILED' as const,
                message: 'The test message could not be sent.',
                details: { reason: result.reason, retryable: result.retryable },
              },
            },
            502,
          );
      }
    })
    .openapi(resumeFeedSlackNotificationRoute, async (c) => {
      const { id } = c.req.valid('param');
      noStore(c);
      const result = await services.resumeSlack({ actorId: actorIdOf(c), feedId: id, now: new Date() });
      debug('resumeSlack %s %s', id, result.kind);
      if (result.kind === 'ok') return c.json(result.response, 200);
      if (result.kind === 'forbidden') return c.json(FEED_FORBIDDEN_BODY, 403);
      return c.json(FEED_NOT_FOUND_BODY, 404);
    });
};
