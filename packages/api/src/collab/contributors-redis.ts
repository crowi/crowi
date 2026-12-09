import type { ContributorsTracker } from '@crowi/collab';
import type { RedisKeyspace } from 'src/util/redis-keyspace';

/** Records of a generation nobody saves again evaporate on their own. */
const TTL_SECONDS = 86400;

/** A save waits on the drain, and the editor gives up on the save after 5 seconds. */
const DRAIN_TIMEOUT_MS = 1000;

/** The node-redis commands the tracker uses. */
export interface ContributorsRedisClient {
  /** `false` while node-redis reconnects, when it would hold commands in its offline queue instead of rejecting them. */
  readonly isReady: boolean;
  sAdd(key: string, member: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  sMembers(key: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  multi(): {
    sMembers(key: string): unknown;
    del(key: string): unknown;
    exec(): Promise<unknown>;
  };
}

const membersOf = (reply: unknown): string[] => (Array.isArray(reply) ? reply.map(String) : []);

/** The error's text can carry the Redis host: only its name is logged. */
const warn = (operation: string, pageId: string, err: unknown): void => {
  console.warn(`[crowi:collab] contributors ${operation} failed for page ${pageId}: ${err instanceof Error ? err.name : 'unknown'}`);
};

const withDeadline = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('deadline exceeded'), { name: 'TimeoutError' })), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The contributors tracker of a Redis-backed deployment: one set per page and document epoch, shared by every replica,
 * so a save sees the editors connected to the others.
 */
export function createRedisContributorsTracker(options: {
  redisClient: ContributorsRedisClient;
  keyspace: RedisKeyspace;
  drainTimeoutMs?: number;
}): ContributorsTracker {
  const { redisClient, keyspace, drainTimeoutMs = DRAIN_TIMEOUT_MS } = options;
  const keyFor = (pageId: string, epoch: number): string => keyspace.key('collab', 'contributors', pageId, String(epoch));

  return {
    record(pageId, epoch, userId) {
      // A record made during an outage is dropped: queued, it would pile up with every edit.
      if (!pageId || !userId || !redisClient.isReady) return;
      const key = keyFor(pageId, epoch);
      // Sent without waiting; commands on one client keep their order, so a drain that follows sees the record.
      Promise.all([redisClient.sAdd(key, userId), redisClient.expire(key, TTL_SECONDS)]).catch((err: unknown) => warn('record', pageId, err));
    },
    async drain(pageId, epoch) {
      const key = keyFor(pageId, epoch);
      try {
        // Not sent at all while down: a queued DEL would run on reconnect and discard records nobody has read.
        if (!redisClient.isReady) throw Object.assign(new Error('not connected'), { name: 'NotReadyError' });
        const transaction = redisClient.multi();
        transaction.sMembers(key);
        transaction.del(key);
        // node-redis applies no command timeout to MULTI. One abandoned here may still run, which costs only this save's
        // contributors.
        const replies = await withDeadline(transaction.exec(), drainTimeoutMs);
        return membersOf(Array.isArray(replies) ? replies[0] : null);
      } catch (err) {
        // Contributors are never worth failing a save over.
        warn('drain', pageId, err);
        return [];
      }
    },
    async clear(pageId, epoch) {
      await redisClient.del(keyFor(pageId, epoch));
    },
    async _peek(pageId, epoch) {
      return membersOf(await redisClient.sMembers(keyFor(pageId, epoch)));
    },
  };
}
