import { createClient } from 'redis';
import {
  type AuthorizationInvalidationRuntime,
  createAuthorizationInvalidationRuntime,
  type RecheckTarget,
} from 'src/service/page-access/realtime-invalidation';
import { REDIS_SMOKE_URLS, redisSmokeReachable, uniqueRedisSmokeId, waitUntil } from 'src/test/redis-smoke';
import { buildRedisOpts } from 'src/util/redis-opts';

/**
 * D-4 against a real Redis: two runtimes stand for two replicas. A publish on one reaches the other's attachments
 * through the one channel; losing the subscriber makes a runtime unready until it is back; a replica that missed a
 * notification still converges on its own tick; and a PUBLISH that nobody (or a slow subscriber) receives is still an
 * accepted publish — no delivery acknowledgement is ever waited for.
 *
 * This file requires the test Redis: an unreachable one fails the file instead of skipping it.
 */

type RedisClient = ReturnType<typeof createClient>;

/** Records every delivered target; a blocked recorder never finishes a delivery. */
function recording(blocked = false) {
  const calls: RecheckTarget[] = [];
  return {
    calls,
    attachment: {
      recheckConnections: async (target: RecheckTarget) => {
        if (blocked) await new Promise(() => undefined);
        calls.push(target);
      },
    },
  };
}

describe('realtime invalidation over a real Redis (D-4)', () => {
  const url = REDIS_SMOKE_URLS.config;
  const clients: RedisClient[] = [];
  const runtimes: AuthorizationInvalidationRuntime[] = [];

  /**
   * One replica. Its primary client is configured the way the boot configures it (RESP2, the production reconnect
   * curve) and named, so the server lists this replica's subscriber connection under that name; the subscriber the
   * runtime duplicates from it is captured so a test can observe the driver's own connection events.
   */
  const replica = async (options: { tickMs?: number } = {}) => {
    const name = uniqueRedisSmokeId('invalidation');
    const client: RedisClient = createClient({ ...buildRedisOpts(url, false), name });
    client.on('error', () => undefined);
    const subscribers: RedisClient[] = [];
    const duplicate = client.duplicate.bind(client);
    client.duplicate = (() => {
      const subscriber = duplicate();
      subscribers.push(subscriber);
      return subscriber;
    }) as typeof client.duplicate;
    await client.connect();
    clients.push(client);
    const runtime = createAuthorizationInvalidationRuntime({ redis: client, redisUrl: url }, options);
    const rec = recording();
    runtime.register({ collab: rec.attachment, presence: null });
    await runtime.start();
    runtimes.push(runtime);
    expect(subscribers).toHaveLength(1);
    return { runtime, rec, client, name, subscriber: subscribers[0] };
  };

  const adminClient = async () => {
    const admin = createClient({ url });
    admin.on('error', () => undefined);
    await admin.connect();
    clients.push(admin);
    return admin;
  };

  /** The server-side ids of the pub/sub connections that carry these client names. */
  const subscriberIds = async (admin: RedisClient, names: string[]): Promise<string[]> =>
    String(await admin.sendCommand(['CLIENT', 'LIST', 'TYPE', 'pubsub']))
      .split('\n')
      .filter((line) => names.some((name) => line.includes(` name=${name} `)))
      .flatMap((line) => /\bid=(\d+)/.exec(line)?.[1] ?? []);

  beforeAll(() => {
    if (!redisSmokeReachable.config) throw new Error(`the test Redis at ${url} is not reachable: start it with docker compose up -d`);
  });

  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.shutdown();
    for (const client of clients.splice(0)) await client.quit().catch(() => undefined);
  });

  describe('D-4: 実Redis二runtimeと切断、片側notification欠落→tick収束、subscriber0は配送ACKでない', () => {
    it('delivers a publish on one replica to the other, and to itself only once', async () => {
      const a = await replica();
      const b = await replica();
      expect([a.runtime.ready, b.runtime.ready]).toEqual([true, true]);
      const pageId = uniqueRedisSmokeId('page')
        .replace(/[^0-9a-f]/g, '')
        .padEnd(24, 'a')
        .slice(0, 24);
      await a.runtime.publish({ kind: 'page', pageId });
      await waitUntil(() => b.rec.calls.some((call) => typeof call === 'object' && 'pageId' in call && call.pageId === pageId));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(a.rec.calls.filter((call) => typeof call === 'object' && 'pageId' in call && call.pageId === pageId)).toHaveLength(1);
      expect(b.rec.calls.filter((call) => typeof call === 'object' && 'pageId' in call && call.pageId === pageId)).toHaveLength(1);
    });

    it('becomes unready when its subscriber connection is killed, and ready again once the client reconnected and resubscribed', async () => {
      const a = await replica();
      const b = await replica();
      const admin = await adminClient();
      // The kill reaches the client only after the admin's reply, and the driver reconnects and resubscribes within a
      // millisecond or so, so polling `ready` cannot see the outage. The driver's own events can: 'error' on the killed
      // socket, then 'ready' once the new connection's subscription is confirmed. The runtime's listeners were
      // registered first, so these observe its `ready` after it reacted.
      const outage = (r: Awaited<ReturnType<typeof replica>>) =>
        new Promise<{ atLoss: boolean; atRecovery: boolean }>((resolve) => {
          r.subscriber.once('error', () => {
            const atLoss = r.runtime.ready;
            r.subscriber.once('ready', () => resolve({ atLoss, atRecovery: r.runtime.ready }));
          });
        });
      const outages = Promise.all([outage(a), outage(b)]);
      // Only these two connections: the test Redis is shared with other files and worktrees, whose subscribers stay up.
      const ids = await subscriberIds(admin, [a.name, b.name]);
      expect(ids).toHaveLength(2);
      for (const id of ids) expect(await admin.sendCommand(['CLIENT', 'KILL', 'ID', id])).toBe(1);
      expect(await outages).toEqual([
        { atLoss: false, atRecovery: true },
        { atLoss: false, atRecovery: true },
      ]);
      expect([a.runtime.ready, b.runtime.ready]).toEqual([true, true]);
      const pageId = 'b'.repeat(24);
      await a.runtime.publish({ kind: 'page', pageId });
      await waitUntil(() => b.rec.calls.some((call) => typeof call === 'object' && 'pageId' in call && call.pageId === pageId));
    });

    it('a replica that missed a notification still converges on its own tick', async () => {
      const a = await replica();
      // A replica configured for Redis whose client is missing: never subscribed, never ready.
      const missed = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: url }, { tickMs: 50 });
      const rec = recording();
      missed.register({ collab: rec.attachment, presence: null });
      await missed.start();
      runtimes.push(missed);
      expect(missed.ready).toBe(false);
      await a.runtime.publish({ kind: 'page', pageId: 'c'.repeat(24) });
      await waitUntil(() => rec.calls.includes('all'), 5000);
    });

    it('treats an answered PUBLISH as accepted without waiting for any subscriber to finish its delivery', async () => {
      const a = await replica();
      const slow = createClient({ url });
      slow.on('error', () => undefined);
      await slow.connect();
      clients.push(slow);
      const slowRuntime = createAuthorizationInvalidationRuntime({ redis: slow, redisUrl: url });
      const blocked = recording(true);
      slowRuntime.register({ collab: blocked.attachment, presence: null });
      await slowRuntime.start();
      runtimes.push(slowRuntime);
      const started = Date.now();
      await a.runtime.publish({ kind: 'actor', userId: 'd'.repeat(24) });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(blocked.calls).toEqual([]);
    });
  });
});
