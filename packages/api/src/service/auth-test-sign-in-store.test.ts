import type { RedisKeyspace } from 'src/util/redis-keyspace';
import * as envSchema from 'src/util/env-schema';
import type Crowi from 'src/crowi';
import {
  AUTH_TEST_RESULT_CODE_PATTERN,
  AUTH_TEST_RESULT_TTL_MS,
  type AuthTestResultRecord,
  createAuthTestResultStore,
  createAuthTestResultStoreGetter,
} from './auth-test-sign-in-store';

const record: AuthTestResultRecord = {
  userId: 'user',
  authVersion: 1,
  provider: 'discord',
  result: {
    provider: 'discord',
    exchange: { status: 'passed' },
    profile: { status: 'rejected' },
    group: null,
    requiredRoles: null,
    mappings: null,
    roles: null,
  },
};

const keyspace = { key: (...segments: string[]) => `test:${segments.join(':')}` } as RedisKeyspace;

function fakeRedis() {
  const values = new Map<string, { value: string; expiresAt: number }>();
  return {
    values,
    set: async (key: string, value: string, { PX }: { PX: number }) => {
      values.set(key, { value, expiresAt: Date.now() + PX });
    },
    get: async (key: string) => {
      const entry = values.get(key);
      return entry && entry.expiresAt > Date.now() ? entry.value : null;
    },
  };
}

afterEach(() => jest.restoreAllMocks());

describe.each([
  ['in memory', () => createAuthTestResultStore()],
  ['in Redis', () => createAuthTestResultStore({ redisClient: fakeRedis(), keyspace })],
])('test sign-in results %s', (_label, create) => {
  it('can be read any number of times until they expire', async () => {
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const store = create();

    const code = await store.put(record);
    expect(code).toMatch(AUTH_TEST_RESULT_CODE_PATTERN);
    expect(await store.find(code)).toEqual(record);
    clock.mockReturnValue(start + AUTH_TEST_RESULT_TTL_MS - 1);
    expect(await store.find(code)).toEqual(record);
    clock.mockReturnValue(start + AUTH_TEST_RESULT_TTL_MS);
    expect(await store.find(code)).toBeNull();
    expect(await store.find('unknown')).toBeNull();
  });
});

describe('createAuthTestResultStore', () => {
  it('keys Redis by the hash of the code, never the code', async () => {
    const redis = fakeRedis();
    const code = await createAuthTestResultStore({ redisClient: redis, keyspace }).put(record);

    const [key] = [...redis.values.keys()];
    expect(key).toMatch(/^test:auth-test:[0-9a-f]{64}$/);
    expect(key).not.toContain(code);
  });

  it('throws instead of falling back to memory when Redis is required, or when a keyspace is missing', () => {
    expect(() => createAuthTestResultStore({ requireRedis: true })).toThrow(/Redis/);
    expect(() => createAuthTestResultStore({ redisClient: fakeRedis() })).toThrow(/keyspace/);
  });
});

describe('createAuthTestResultStoreGetter', () => {
  const crowi = { redis: null } as unknown as Crowi;

  it('builds one store, on first use', async () => {
    const declared = jest.spyOn(envSchema, 'isMultiInstanceDeclared').mockReturnValue(false);
    const get = createAuthTestResultStoreGetter(crowi);
    expect(declared).not.toHaveBeenCalled();

    expect(await get()).toBe(await get());
    expect(declared).toHaveBeenCalledTimes(1);
  });

  it('fails on use, not on creation, for a multi-instance deployment without Redis', async () => {
    jest.spyOn(envSchema, 'isMultiInstanceDeclared').mockReturnValue(true);
    const get = createAuthTestResultStoreGetter(crowi);

    await expect(get()).rejects.toThrow(/Redis/);
  });
});
