/**
 * Mongo resolution in this package's `global-setup.js`: with nothing
 * reachable, the per-file `mongodb-memory-server` fallback is taken only when
 * `CROWI_TEST_ALLOW_MEMORY_MONGO=1`; otherwise global setup throws. Driven
 * with an injected fake probe and a run-scoped sentinel — no real sockets.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const globalSetup = require('./global-setup');
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { getSentinelPath } = require('./mongo-sentinel') as { getSentinelPath: () => string };

const { TEST_MONGODB_URI, DEV_MONGO_URI } = globalSetup.__test__ as { TEST_MONGODB_URI: string; DEV_MONGO_URI: string };

type ProbeFn = (uri: string, timeoutMs: number) => Promise<boolean>;

function fakeProbe(reachable: Set<string>): { probe: ProbeFn; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    probe: async (uri) => {
      calls.push(uri);
      return reachable.has(uri);
    },
  };
}

describe('globalSetup Mongo resolution', () => {
  const saved = {
    runId: process.env.CROWI_TEST_RUN_ID,
    mongo: process.env.MONGO_URI,
    testMongo: process.env.TEST_MONGO_URI,
    ci: process.env.CI,
    allow: process.env.CROWI_TEST_ALLOW_MEMORY_MONGO,
  };

  function restore(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  beforeEach(() => {
    process.env.CROWI_TEST_RUN_ID = `global-setup-test-${randomUUID()}`;
    delete process.env.MONGO_URI;
    delete process.env.TEST_MONGO_URI;
    delete process.env.CI;
    delete process.env.CROWI_TEST_ALLOW_MEMORY_MONGO;
  });

  afterEach(() => {
    try {
      rmSync(getSentinelPath(), { force: true });
    } catch {
      // best-effort cleanup
    }
    restore('CROWI_TEST_RUN_ID', saved.runId);
    restore('MONGO_URI', saved.mongo);
    restore('TEST_MONGO_URI', saved.testMongo);
    restore('CI', saved.ci);
    restore('CROWI_TEST_ALLOW_MEMORY_MONGO', saved.allow);
  });

  it('adopts crowi-test-mongodb (27018) when reachable', async () => {
    const { probe } = fakeProbe(new Set([TEST_MONGODB_URI]));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await globalSetup(undefined, undefined, { probeTcp: probe });
    log.mockRestore();
    expect(JSON.parse(readFileSync(getSentinelPath(), 'utf8'))).toEqual({ strategy: 'docker-test', uri: TEST_MONGODB_URI });
  });

  it('throws naming the probed candidates and all three ways out when nothing is reachable and there is no opt-in', async () => {
    const { probe } = fakeProbe(new Set());
    const err = await globalSetup(undefined, undefined, { probeTcp: probe }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain(TEST_MONGODB_URI);
    expect(err?.message).toContain(DEV_MONGO_URI);
    expect(err?.message).toContain('TEST_MONGO_URI');
    expect(err?.message).toContain('CROWI_TEST_ALLOW_MEMORY_MONGO=1');
    expect(() => readFileSync(getSentinelPath(), 'utf8')).toThrow();
  });

  it('falls back to the memory-server sentinel with CROWI_TEST_ALLOW_MEMORY_MONGO=1', async () => {
    process.env.CROWI_TEST_ALLOW_MEMORY_MONGO = '1';
    const { probe } = fakeProbe(new Set());
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await globalSetup(undefined, undefined, { probeTcp: probe });
    log.mockRestore();
    expect(JSON.parse(readFileSync(getSentinelPath(), 'utf8'))).toEqual({ strategy: 'memory-server', uri: null });
  });

  it('MONGO_URI still wins without probing', async () => {
    process.env.MONGO_URI = 'mongodb://example.invalid:27017/x';
    const { probe, calls } = fakeProbe(new Set());
    await globalSetup(undefined, undefined, { probeTcp: probe });
    expect(calls).toEqual([]);
    expect(JSON.parse(readFileSync(getSentinelPath(), 'utf8'))).toEqual({ strategy: 'env-override', uri: 'mongodb://example.invalid:27017/x' });
  });
});
