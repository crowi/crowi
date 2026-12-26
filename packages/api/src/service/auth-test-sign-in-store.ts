/**
 * Where the result of an administrator's test sign-in waits between the provider's callback, which writes
 * it, and the settings page, which reads it. A result lives for 10 minutes and reading does not consume it.
 *
 * Redis when it is configured; otherwise an in-process `Map`, so the writer and the reader must share one
 * instance (`createAuthTestResultStoreGetter`). A declared multi-instance deployment without Redis gets no
 * store at all. A storage failure throws rather than read as "no such result".
 */
import crypto from 'node:crypto';
import type { AuthTestSignInResult } from '@crowi/api-contract';
import type Crowi from 'src/crowi';
import { isMultiInstanceDeclared } from 'src/util/env-schema';
import { type RedisKeyspace, resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';

export const AUTH_TEST_RESULT_TTL_MS = 10 * 60 * 1000;

export const AUTH_TEST_RESULT_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const CODE_BYTES = 32;

export interface AuthTestResultRecord {
  /** The administrator who started the test, and the session generation it was started in. */
  userId: string;
  authVersion: number;
  provider: string;
  result: AuthTestSignInResult;
}

export interface AuthTestResultStore {
  /** Returns the code the record is read with. Only its hash is stored. */
  put(record: AuthTestResultRecord): Promise<string>;
  /** `null` for an unknown or expired code. */
  find(code: string): Promise<AuthTestResultRecord | null>;
}

export interface MinimalAuthTestRedisClient {
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
}

export interface CreateAuthTestResultStoreOptions {
  /** Pass `crowi.redis`. `null`/`undefined` → in-memory. */
  redisClient?: MinimalAuthTestRedisClient | null;
  /** Required whenever `redisClient` is supplied. */
  keyspace?: RedisKeyspace;
  requireRedis?: boolean;
}

const hashCode = (code: string): string => crypto.createHash('sha256').update(code).digest('hex');

const newCode = (): string => crypto.randomBytes(CODE_BYTES).toString('base64url');

function createRedisStore(client: MinimalAuthTestRedisClient, keyspace: RedisKeyspace): AuthTestResultStore {
  const keyFor = (code: string) => keyspace.key('auth-test', hashCode(code));
  return {
    async put(record) {
      const code = newCode();
      await client.set(keyFor(code), JSON.stringify(record), { PX: AUTH_TEST_RESULT_TTL_MS });
      return code;
    },
    async find(code) {
      const raw = await client.get(keyFor(code));
      return raw == null ? null : (JSON.parse(raw) as AuthTestResultRecord);
    },
  };
}

function createInMemoryStore(): AuthTestResultStore {
  const entries = new Map<string, { raw: string; expiresAt: number }>();
  const dropExpired = (now: number) => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  };
  return {
    async put(record) {
      const code = newCode();
      const now = Date.now();
      dropExpired(now);
      entries.set(hashCode(code), { raw: JSON.stringify(record), expiresAt: now + AUTH_TEST_RESULT_TTL_MS });
      return code;
    },
    async find(code) {
      dropExpired(Date.now());
      const entry = entries.get(hashCode(code));
      return entry ? (JSON.parse(entry.raw) as AuthTestResultRecord) : null;
    },
  };
}

export function createAuthTestResultStore(options: CreateAuthTestResultStoreOptions = {}): AuthTestResultStore {
  if (options.redisClient) {
    if (!options.keyspace) {
      throw new Error('createAuthTestResultStore: `keyspace` is required whenever `redisClient` is supplied');
    }
    return createRedisStore(options.redisClient, options.keyspace);
  }
  if (options.requireRedis) {
    throw new Error('createAuthTestResultStore: a declared multi-instance deployment needs Redis to hold test sign-in results');
  }
  return createInMemoryStore();
}

/**
 * Builds the store on first use and keeps it. Lazy so that a deployment whose store cannot be built still
 * boots, and only the test sign-in routes fail.
 */
export function createAuthTestResultStoreGetter(crowi: Crowi): () => Promise<AuthTestResultStore> {
  let store: Promise<AuthTestResultStore> | null = null;
  return () => {
    store ??= (async () =>
      createAuthTestResultStore({
        redisClient: crowi.redis,
        keyspace: resolveRedisKeyspaceIfEnabled(crowi),
        requireRedis: isMultiInstanceDeclared(process.env),
      }))();
    return store;
  };
}
