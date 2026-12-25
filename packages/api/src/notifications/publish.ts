import { type NotificationsServerMessage, NotificationsServerMessageSchema } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';

import { channelForUser } from './channel';

const debug = Debug('crowi:notifications:publish');

/**
 * Publish a signal on the user's notifications channel. No-op when `crowi.redis` is null. Fire-and-forget: a failed
 * publish must not fail the write that caused it, and the screens catch up when they next read over REST.
 */
export const publishUserSignal = (crowi: Crowi, userId: string, message: NotificationsServerMessage): void => {
  const redis = crowi.redis as { publish?: (channel: string, message: string) => Promise<number> } | null | undefined;
  if (!redis || typeof redis.publish !== 'function') return;
  // `resolveRedisKeyspace` only reads the base URL and env, both resolvable once Redis is in play.
  const channel = channelForUser(userId, resolveRedisKeyspace(crowi));
  const payload = JSON.stringify(NotificationsServerMessageSchema.parse(message));
  crowi.trackSideEffect(
    Promise.resolve()
      .then(() => redis.publish!(channel, payload))
      .catch((err: unknown) => {
        debug('publish failed for user %s: %s', userId, err instanceof Error ? err.message : String(err));
      }),
  );
};
