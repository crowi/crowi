import Debug from 'debug';
import type Crowi from 'src/crowi';
import { parseRedisDatabaseOrThrow } from 'src/util/redis-database';
import { resolveRedisKeyspace } from 'src/util/redis-keyspace';
import { createRedisRelay, type RedisRelay, type RedisRelayOptions, type RelayRedisClient } from './redis-relay';

const debug = Debug('crowi:collab:extension-redis');

/**
 * Build the relay of live documents between replicas (`createRedisRelay`) on its own pair of Redis connections, or
 * `null` when this process is not wired to Redis (`crowi.redis === null`: `REDIS_URL` unset, or unreachable at boot),
 * which leaves the engine in single-instance mode.
 *
 * The relay uses ioredis while `crowi.redis` is a node-redis client, so the connections cannot be shared;
 * `crowi.redisUrl` is parsed into the options ioredis accepts. Its channels are
 * `crowi:<instance-slug>:collab:<pageId>:<collabLifecycleVersion>`.
 */
export function buildCollabRedisExtension(crowi: Crowi, documentEpoch: RedisRelayOptions['documentEpoch']): RedisRelay | null {
  if (crowi.redis === null) {
    debug('skip the Redis relay: crowi.redis is null (single-instance mode)');
    return null;
  }
  if (!crowi.redisUrl) {
    // Defensive: `crowi.redis` non-null without `redisUrl` should be
    // unreachable today, but guard so a future refactor that injects
    // a client without an URL doesn't silently mint a relay with
    // no connection target. `debug` instead of `console.warn` because
    // this only fires on bug, not on operator misconfiguration.
    debug('skip the Redis relay: crowi.redis set but redisUrl missing (likely a refactor regression)');
    return null;
  }

  // Always include `pid` so two api processes on the same host (= same
  // `HOSTNAME`, common in systemd / bare-metal multi-worker setups)
  // don't dedupe their relayed messages under the same
  // identifier. In docker / k8s the `HOSTNAME` part is the container
  // / pod id and pid is typically `1`, but the suffix keeps the shape
  // consistent across runtimes.
  const identifier = `${process.env.HOSTNAME ?? 'crowi'}-${process.pid}`;
  const ioredisOptions = parseRedisUrlForIoredis(crowi.redisUrl);
  const prefix = resolveRedisKeyspace(crowi).prefix('collab');

  // Lazy `require()`: the api boot graph reaches this file without Redis, and no ioredis types are needed here.
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports
  const IORedisModule = require('ioredis') as any;
  // ioredis exports both CJS (default) and ESM (named) shapes; pick
  // whichever the loader handed us.
  const IORedisCtor: new (opts: unknown) => RelayRedisClient = IORedisModule.default ?? IORedisModule.Redis ?? IORedisModule;

  // `lazyConnect`: a slow or misconfigured Redis must not hang the api's `start()`, which awaits `attachCollabServer`.
  // `connectTimeout` turns a permanent outage into a logged error instead of a silent stall.
  // `autoResubscribe: false`: ioredis does not handle a failure of its own resubscription, which would be an unhandled
  // rejection when Redis goes away again. The relay subscribes again itself.
  const createClient = () => new IORedisCtor({ ...ioredisOptions, lazyConnect: true, connectTimeout: 10_000, autoResubscribe: false });

  debug('attaching the Redis relay (identifier=%s, prefix=%s)', identifier, prefix);
  return createRedisRelay({ pub: createClient(), sub: createClient(), prefix, identifier, documentEpoch });
}

/**
 * Parse a `redis://` / `rediss://` URL into the option shape ioredis
 * accepts via its constructor.  Mirrors the field-level translation
 * `src/util/redis-opts.ts` does for node-redis v4, with ioredis-native
 * keys: `host`, `port`, `username`, `password`, `tls`, `db`. ioredis also
 * accepts a URL string directly but going through this parse lets us
 * apply the same `REDIS_REJECT_UNAUTHORIZED` env override the api's
 * primary client respects.
 *
 * `db` (feature-redis-key-prefix §3) is `redisUrl`'s pathname, parsed by
 * the shared `parseRedisDatabaseOrThrow()` so this and `util/redis-opts.ts`'s
 * `buildRedisOpts()` can never independently pick a different DB for the
 * same `REDIS_URL`. Exported (rather than kept module-private) so it can
 * be unit-tested directly instead of only indirectly through
 * `buildCollabRedisExtension()`'s `createClient` callback.
 */
export function parseRedisUrlForIoredis(redisUrl: string): {
  host: string;
  port: number;
  db: number;
  username?: string;
  password?: string;
  tls?: { rejectUnauthorized: boolean };
} {
  // WHATWG URL, not legacy url.parse — the legacy parser pre-decoded the
  // userinfo, double-decoding credentials and breaking passwords that
  // contain ':' or '@' (same defect class fixed in util/redis-opts.ts;
  // both parsers must stay credential-identical for the same REDIS_URL).
  const u = new URL(redisUrl);
  const host = u.hostname ? u.hostname.replace(/^\[|\]$/g, '') : '127.0.0.1';
  const portNumber = u.port ? Number.parseInt(u.port, 10) : 6379;

  const opts: ReturnType<typeof parseRedisUrlForIoredis> = { host, port: portNumber, db: parseRedisDatabaseOrThrow(redisUrl) };
  if (u.username) opts.username = decodeURIComponent(u.username);
  if (u.password) opts.password = decodeURIComponent(u.password);
  if (u.protocol === 'rediss:') {
    const rejectUnauthorized = process.env.REDIS_REJECT_UNAUTHORIZED !== '0';
    opts.tls = { rejectUnauthorized };
  }
  return opts;
}
