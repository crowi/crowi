/**
 * Unit coverage for `buildCollabRedisExtension`: whether the relay is attached at all, and the prefix, identifier and
 * ioredis options it gets. The relay itself and `ioredis` are mocked, so no socket is opened; what the relay does is
 * covered by `redis-relay.test.ts`.
 */

interface CapturedRelayOptions {
  identifier: string;
  prefix: string;
  pub: unknown;
  sub: unknown;
  documentEpoch: unknown;
}

let lastRelayOptions: CapturedRelayOptions | null = null;
let ioredisConstructorCalls: Array<Record<string, unknown>> = [];

jest.mock('./redis-relay', () => ({
  createRedisRelay: jest.fn((options: CapturedRelayOptions) => {
    lastRelayOptions = options;
    return { pub: options.pub, sub: options.sub };
  }),
}));

jest.mock('ioredis', () => {
  function FakeIoRedis(this: Record<string, unknown>, opts: Record<string, unknown>) {
    ioredisConstructorCalls.push(opts);
    return this;
  }
  return {
    __esModule: true,
    default: FakeIoRedis,
  };
});

import type Crowi from 'src/crowi';

// The test setup boots Crowi, which has already loaded the module with the real relay. Load it again on the mocks.
let buildCollabRedisExtension!: typeof import('./extension-redis').buildCollabRedisExtension;
let parseRedisUrlForIoredis!: typeof import('./extension-redis').parseRedisUrlForIoredis;
jest.isolateModules(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
  ({ buildCollabRedisExtension, parseRedisUrlForIoredis } = require('./extension-redis') as typeof import('./extension-redis'));
});

beforeEach(() => {
  lastRelayOptions = null;
  ioredisConstructorCalls = [];
});

/**
 * Build the smallest fixture that `buildCollabRedisExtension` reads
 * from a `Crowi`. Casting through `unknown` is the established pattern
 * in api unit tests for narrow Crowi-shaped fixtures.
 *
 * `getBaseUrl` / `getEnv` back `resolveRedisKeyspace()`
 * (feature-redis-key-prefix §1/§2 — the extension's `prefix` is now
 * instance-scoped instead of the literal `crowi:collab`); `clientUrl`
 * defaults to a fixed origin so every pre-existing call site (which only
 * ever passed `redis`/`redisUrl`) keeps resolving the same deterministic
 * slug without having to be updated individually.
 */
function fakeCrowi(redis: unknown, redisUrl: string | null, clientUrl: string | null = 'https://wiki.example.com'): Crowi {
  return { redis, redisUrl, getBaseUrl: () => clientUrl, getEnv: () => ({}) as NodeJS.ProcessEnv } as unknown as Crowi;
}

const documentEpoch = () => 0;

describe('buildCollabRedisExtension', () => {
  it('returns null when crowi.redis is null (single-instance dev)', () => {
    const ext = buildCollabRedisExtension(fakeCrowi(null, 'redis://localhost:6379'), documentEpoch);
    expect(ext).toBeNull();
    expect(lastRelayOptions).toBeNull();
  });

  it('returns null when crowi.redis is set but redisUrl is missing (defensive)', () => {
    const fakeClient = { connected: true };
    const ext = buildCollabRedisExtension(fakeCrowi(fakeClient, null), documentEpoch);
    expect(ext).toBeNull();
    expect(lastRelayOptions).toBeNull();
  });

  it('builds the extension with the instance-scoped prefix (feature-redis-key-prefix §1/§2) and identifier derived from HOSTNAME or pid', () => {
    const fakeClient = { connected: true };
    const ext = buildCollabRedisExtension(fakeCrowi(fakeClient, 'redis://localhost:6379'), documentEpoch);
    expect(ext).not.toBeNull();
    expect(lastRelayOptions?.documentEpoch).toBe(documentEpoch);
    expect(lastRelayOptions?.prefix).toBe('crowi:wiki.example.com:collab');
    // identifier must be present and non-empty regardless of HOSTNAME
    // being set — pid fallback keeps single-host multi-process dev
    // working too.
    expect(typeof lastRelayOptions?.identifier).toBe('string');
    expect((lastRelayOptions?.identifier ?? '').length).toBeGreaterThan(0);
  });

  it('an explicit REDIS_KEY_PREFIX overrides the CLIENT_URL-derived slug in the prefix', () => {
    const fakeClient = { connected: true };
    const crowi = {
      redis: fakeClient,
      redisUrl: 'redis://localhost:6379',
      getBaseUrl: () => 'https://wiki.example.com',
      getEnv: () => ({ REDIS_KEY_PREFIX: 'krswd' }) as unknown as NodeJS.ProcessEnv,
    } as unknown as Crowi;
    buildCollabRedisExtension(crowi, documentEpoch);
    expect(lastRelayOptions?.prefix).toBe('crowi:krswd:collab');
  });

  it('two instances with distinct CLIENT_URLs get distinct prefixes (no cross-instance collab collision)', () => {
    buildCollabRedisExtension(fakeCrowi({ connected: true }, 'redis://localhost:6379', 'https://wiki.krswd.family'), documentEpoch);
    expect(lastRelayOptions?.prefix).toBe('crowi:wiki.krswd.family:collab');
  });

  it('includes HOSTNAME and pid in identifier so bare-metal multi-process setups dedupe correctly', () => {
    const original = process.env.HOSTNAME;
    process.env.HOSTNAME = 'crowi-pod-test-123';
    try {
      buildCollabRedisExtension(fakeCrowi({ connected: true }, 'redis://localhost:6379'), documentEpoch);
      // Shape `<hostname>-<pid>` — `HOSTNAME` is the docker / k8s
      // container identifier; pid guards against the same host
      // running multiple api workers under systemd / pm2 etc.
      expect(lastRelayOptions?.identifier).toBe(`crowi-pod-test-123-${process.pid}`);
    } finally {
      if (original === undefined) {
        delete process.env.HOSTNAME;
      } else {
        process.env.HOSTNAME = original;
      }
    }
  });

  it('builds an ioredis client from the redis URL with host/port', () => {
    buildCollabRedisExtension(fakeCrowi({ connected: true }, 'redis://example.internal:6390'), documentEpoch);
    // One connection publishes, the other subscribes.
    expect(ioredisConstructorCalls).toHaveLength(2);
    expect(lastRelayOptions?.pub).not.toBe(lastRelayOptions?.sub);
    expect(ioredisConstructorCalls[0]).toMatchObject({ host: 'example.internal', port: 6390, lazyConnect: true, autoResubscribe: false });
  });

  it('a connection propagates password from URL auth segment', () => {
    buildCollabRedisExtension(fakeCrowi({ connected: true }, 'redis://default:s3cret@redis.example:6379'), documentEpoch);
    expect(ioredisConstructorCalls[0]).toMatchObject({ host: 'redis.example', port: 6379, password: 's3cret' });
  });

  it('a connection enables TLS with rejectUnauthorized for rediss:// URLs', () => {
    const original = process.env.REDIS_REJECT_UNAUTHORIZED;
    delete process.env.REDIS_REJECT_UNAUTHORIZED;
    try {
      buildCollabRedisExtension(fakeCrowi({ connected: true }, 'rediss://redis.example:6380'), documentEpoch);
      expect(ioredisConstructorCalls[0]).toMatchObject({
        host: 'redis.example',
        port: 6380,
        tls: { rejectUnauthorized: true },
      });
    } finally {
      if (original !== undefined) process.env.REDIS_REJECT_UNAUTHORIZED = original;
    }
  });

  it('a connection honours REDIS_REJECT_UNAUTHORIZED=0 for rediss:// URLs', () => {
    const original = process.env.REDIS_REJECT_UNAUTHORIZED;
    process.env.REDIS_REJECT_UNAUTHORIZED = '0';
    try {
      buildCollabRedisExtension(fakeCrowi({ connected: true }, 'rediss://redis.example:6380'), documentEpoch);
      expect(ioredisConstructorCalls[0]).toMatchObject({
        tls: { rejectUnauthorized: false },
      });
    } finally {
      if (original === undefined) {
        delete process.env.REDIS_REJECT_UNAUTHORIZED;
      } else {
        process.env.REDIS_REJECT_UNAUTHORIZED = original;
      }
    }
  });

  it('a connection carries the REDIS_URL database pathname (feature-redis-key-prefix §3) into ioredis db', () => {
    buildCollabRedisExtension(fakeCrowi({ connected: true }, 'redis://redis.example:6379/1'), documentEpoch);
    expect(ioredisConstructorCalls[0]).toMatchObject({ db: 1 });
  });
});

describe('parseRedisUrlForIoredis', () => {
  it('an absent pathname resolves db to 0, matching node-redis buildRedisOpts default', () => {
    expect(parseRedisUrlForIoredis('redis://localhost:6379')).toStrictEqual({ host: 'localhost', port: 6379, db: 0 });
  });

  it('"/0" and "/1" resolve db to the parsed integer', () => {
    expect(parseRedisUrlForIoredis('redis://localhost:6379/0')).toStrictEqual({ host: 'localhost', port: 6379, db: 0 });
    expect(parseRedisUrlForIoredis('redis://localhost:6379/1')).toStrictEqual({ host: 'localhost', port: 6379, db: 1 });
  });

  it('rediss:// with ACL userinfo + "/1" resolves credentials, tls, AND db together', () => {
    const original = process.env.REDIS_REJECT_UNAUTHORIZED;
    delete process.env.REDIS_REJECT_UNAUTHORIZED;
    try {
      expect(parseRedisUrlForIoredis('rediss://ACL-user:password@host/1')).toStrictEqual({
        host: 'host',
        port: 6379,
        db: 1,
        username: 'ACL-user',
        password: 'password',
        tls: { rejectUnauthorized: true },
      });
    } finally {
      if (original !== undefined) process.env.REDIS_REJECT_UNAUTHORIZED = original;
    }
  });

  it('an invalid database pathname throws instead of silently connecting to DB 0 — same error class buildRedisOpts throws for the same REDIS_URL', () => {
    expect(() => parseRedisUrlForIoredis('redis://localhost:6379/foo')).toThrow(/database pathname/);
    expect(() => parseRedisUrlForIoredis('redis://localhost:6379/-1')).toThrow(/database pathname/);
    expect(() => parseRedisUrlForIoredis('redis://localhost:6379/1/extra')).toThrow(/database pathname/);
  });
});
