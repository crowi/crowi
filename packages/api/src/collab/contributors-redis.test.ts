import { createClient } from 'redis';
import type Crowi from 'src/crowi';
import { REDIS_SMOKE_URLS, redisSmokeReachable, uniqueRedisSmokeId, waitUntil } from 'src/test/redis-smoke';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';
import { createRedisContributorsTracker } from './contributors-redis';

/** This file requires the test Redis: an unreachable one fails the file instead of skipping it. */
describe('Redis contributors tracker', () => {
  const url = REDIS_SMOKE_URLS.config;
  const keyspace = resolveRedisKeyspace({
    getBaseUrl: () => null,
    getEnv: () => ({ REDIS_KEY_PREFIX: 'contributors-test' }) as unknown as NodeJS.ProcessEnv,
  } as unknown as Crowi);
  const clients: Array<ReturnType<typeof createClient>> = [];

  const replica = async () => {
    const client = createClient({ url, RESP: 2 });
    client.on('error', () => undefined);
    await client.connect();
    clients.push(client);
    return createRedisContributorsTracker({ redisClient: client, keyspace });
  };

  beforeAll(() => {
    if (!redisSmokeReachable.config) throw new Error(`the test Redis at ${url} is not reachable: start it with docker compose up -d`);
  });

  afterAll(async () => {
    for (const client of clients.splice(0)) await client.quit().catch(() => undefined);
  });

  it('union across trackers per page and epoch, drained once', async () => {
    const [a, b] = [await replica(), await replica()];
    const pageId = uniqueRedisSmokeId('contributors');

    a.record(pageId, 1, 'alice');
    a.record(pageId, 1, 'carol');
    b.record(pageId, 1, 'bob');
    b.record(pageId, 1, 'alice');
    b.record(pageId, 2, 'dave');
    await waitUntil(async () => (await a._peek(pageId, 1)).length === 3 && (await a._peek(pageId, 2)).length === 1);
    expect(await clients[0].ttl(keyspace.key('collab', 'contributors', pageId, '1'))).toBeGreaterThan(86000);

    expect((await a.drain(pageId, 1)).sort()).toEqual(['alice', 'bob', 'carol']);
    expect(await b.drain(pageId, 1)).toEqual([]);
    expect(await b.drain(pageId, 2)).toEqual(['dave']);

    a.record(pageId, 1, 'alice');
    await a.clear(pageId, 1);
    expect(await a._peek(pageId, 1)).toEqual([]);
  });

  const fakeClient = (isReady: boolean, command: () => Promise<unknown>) => {
    const transaction = { sMembers: jest.fn(), del: jest.fn(), exec: jest.fn(command) };
    return { isReady, sAdd: jest.fn(command), expire: jest.fn(command), sMembers: jest.fn(command), del: jest.fn(command), multi: jest.fn(() => transaction) };
  };

  it('a Redis failure drains to nobody instead of failing the save', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tracker = createRedisContributorsTracker({ redisClient: fakeClient(true, () => Promise.reject(new Error('down'))), keyspace });

    expect(() => tracker.record('page', 0, 'alice')).not.toThrow();
    expect(await tracker.drain('page', 0)).toEqual([]);
    await waitUntil(async () => warn.mock.calls.length === 2);
    warn.mockRestore();
  });

  it('a Redis that never answers drains to nobody within the bound', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tracker = createRedisContributorsTracker({ redisClient: fakeClient(true, () => new Promise(() => undefined)), keyspace, drainTimeoutMs: 20 });

    expect(await tracker.drain('page', 0)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('sends nothing while the connection is down, so no command waits in the offline queue', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = fakeClient(false, () => new Promise(() => undefined));
    const tracker = createRedisContributorsTracker({ redisClient: client, keyspace });

    tracker.record('page', 0, 'alice');
    expect(await tracker.drain('page', 0)).toEqual([]);
    expect([client.sAdd, client.expire, client.multi].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
    warn.mockRestore();
  });
});
