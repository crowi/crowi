const fs = require('node:fs');
const net = require('node:net');
const { getSentinelPath } = require('./mongo-sentinel');

// `@crowi/collab`'s OWN jest `globalSetup` — a deliberate, protocol-identical
// DUPLICATE of `packages/api/src/test/global-setup.js` and
// `packages/plugin-search-mongo/src/__tests__/global-setup.js`
// (feature-test-parallel-db-flake-hardening, Phase 3 / B1). Before this,
// every collab test file spun up its own `MongoMemoryServer` independently
// (`setup.ts`'s `startInMemoryMongo()`), which meant `root pnpm test`'s
// `@crowi/collab` suite (10 files) spawned 10 native mongod processes on top
// of whatever `@crowi/api`'s suite was already doing. Probing here — once,
// centrally, before this package's own jest workers fork — and handing the
// result to every test file via a sentinel lets collab's tests share the
// SAME docker Mongo `@crowi/api` uses (or fall back to memory-server
// per-file only when `CROWI_TEST_ALLOW_MEMORY_MONGO=1` opts in), without
// ever reading `@crowi/api`'s own sentinel (that package's jest process may
// not even be running — see the design doc's B1 section for why a
// read-only shared helper was rejected in favor of each package probing
// independently).
//
// THIS FILE MUST STAY IN SYNC WITH:
//   - packages/api/src/test/global-setup.js
//   - packages/plugin-search-mongo/src/__tests__/global-setup.js
// If you change the protocol here (probe order, run-id generation, sentinel
// naming, maxPoolSize splice), check the other two.
//
// Same ports as `@crowi/api` — both point at the SAME docker-compose
// services (`docker-compose.yml`'s `crowi-test-mongodb` on 27018 and
// `mongodb` on 27017), so no new infra is needed for collab specifically.
const TEST_MONGODB_URI = 'mongodb://localhost:27018/?maxPoolSize=10';
const DEV_MONGO_URI = 'mongodb://localhost:27017/?maxPoolSize=10';

/**
 * TCP liveness probe. A connect to a listening localhost port resolves in
 * ~1ms; a closed port rejects immediately with ECONNREFUSED — so this only
 * spends the timeout when the host is up but momentarily unresponsive.
 */
function probeTcp(uri, timeoutMs) {
  return new Promise((resolve) => {
    let host;
    let port;
    try {
      const url = new URL(uri);
      host = url.hostname;
      port = Number(url.port) || 27017;
    } catch {
      resolve(false);
      return;
    }
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

// Generous enough for a forwarded/remote port under heavy CPU load (a false
// negative here would otherwise silently route the run to local mongod
// processes). A closed port still fails immediately with ECONNREFUSED, so the
// timeout is only ever spent on a host that is up but slow to answer.
const PROBE_TIMEOUT_MS = 4000;

/** Two attempts (each up to `PROBE_TIMEOUT_MS`) against the SAME candidate — see `packages/api`'s equivalent for the full rationale. */
async function probeReachable(uri, probe) {
  return (await probe(uri, PROBE_TIMEOUT_MS)) || (await probe(uri, PROBE_TIMEOUT_MS));
}

function isNonBlank(value) {
  return Boolean(value && value.trim());
}

const MEMORY_MONGO_OPT_IN_ENV = 'CROWI_TEST_ALLOW_MEMORY_MONGO';

/**
 * Per-file `mongodb-memory-server` spawns a local `mongod` per test file, which
 * is slow and can starve the machine on a full parallel run — so it is never
 * adopted implicitly. Only `CROWI_TEST_ALLOW_MEMORY_MONGO=1` opts in.
 */
function isMemoryMongoAllowed(env = process.env) {
  return env[MEMORY_MONGO_OPT_IN_ENV] === '1';
}

/**
 * Error thrown when no external Mongo answered and the memory-server fallback
 * was not opted into. Names every candidate that was probed and the three ways
 * out. `probed` is the candidate list actually tried (just the override when
 * `TEST_MONGO_URI` is set — the 27018/27017 cascade is never tried then).
 */
function buildNoMongoError(probed) {
  return new Error(
    `[test] no external MongoDB reachable (probed: ${probed.join(', ')}). Options: ` +
      '(1) start the test MongoDB on localhost:27018 (`docker compose up -d`, or tunnel that port to a host running it); ' +
      '(2) set TEST_MONGO_URI (probed) or MONGO_URI (used as-is) to a reachable server; ' +
      `(3) set ${MEMORY_MONGO_OPT_IN_ENV}=1 to fall back to a per-file mongodb-memory-server (spawns a local mongod per test file; slow).`,
  );
}

/** Pure resolution of the docker candidate — see `packages/api/src/test/global-setup.js`'s equivalent for the full doc comment. */
async function resolveDockerCandidateUri({ testMongoUriEnv, probe }) {
  if (isNonBlank(testMongoUriEnv)) {
    return (await probeReachable(testMongoUriEnv, probe)) ? testMongoUriEnv : null;
  }
  if (await probeReachable(TEST_MONGODB_URI, probe)) return TEST_MONGODB_URI;
  if (await probeReachable(DEV_MONGO_URI, probe)) return DEV_MONGO_URI;
  return null;
}

/**
 * Write the run-scoped sentinel as a JSON `{ strategy, uri }` record —
 * protocol-identical to `@crowi/api`'s `global-setup.js` `writeSentinel()`
 * (Phase 3 / B3-2, synchronized across all three packages per Phase 3
 * rework: an earlier revision of this file kept a simpler plain-URI-text
 * format on the theory that collab has no B3-4-equivalent loud-warn
 * requirement on the reader side — true, but irrelevant to the WRITE side,
 * and "protocol-identical" duplication across the three packages means the
 * wire format itself, not just probe order / run-id generation / sentinel
 * naming, must match). `strategy` is one of `docker-test` / `docker-dev` /
 * `env-override` / `memory-server`; `uri` is `null` for `memory-server`.
 * `setup.ts`'s `resolvedExternalMongoUri()` parses this record (without
 * adding a B3-4-style loud warn — see that file's doc comment for why that
 * part intentionally stays simpler than `@crowi/api`'s).
 */
function writeSentinel(payload) {
  const sentinelPath = getSentinelPath();
  const content = JSON.stringify(payload);
  const tmp = `${sentinelPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, sentinelPath);
}

/**
 * jest `globalSetup` for `@crowi/collab`. Runs ONCE in this package's own
 * jest main process, before any of ITS worker forks — entirely independent
 * of whether `@crowi/api`'s jest process is running at all.
 *
 * Resolution order (identical to `packages/api/src/test/global-setup.js` —
 * do not reorder without updating that file too):
 *
 *   1. `MONGO_URI` already set (CI `services.mongo` sets this at the JOB
 *      level, so every `pnpm test` step in that job — including this
 *      package's — inherits it; a local override works the same way) →
 *      leave detection alone entirely; `setup.ts` reads `MONGO_URI`
 *      directly, NOT this sentinel's `uri` field. No probe of any kind.
 *      Sentinel strategy: `env-override`, `uri: process.env.MONGO_URI`.
 *   2. `TEST_MONGO_URI` set → probed as the sole candidate, regardless of
 *      `CI`. Reachable: use it (sentinel strategy `env-override`).
 *      Unreachable: fall straight to the memory-server (step 5) WITHOUT
 *      trying 27018/27017.
 *   3. Neither set AND `process.env.CI === 'true'` → the 27018/27017
 *      auto-detect cascade never runs there (see `packages/api`'s
 *      equivalent doc comment for the full rationale). Sentinel strategy:
 *      `memory-server`.
 *   4. No override, not CI → probe `crowi-test-mongodb` (27018), then dev
 *      `mongodb` (27017), in that order. Sentinel strategy: `docker-test` or
 *      `docker-dev` respectively.
 *   5. Nothing reachable (including an unreachable `TEST_MONGO_URI`) → THROWS
 *      a clear error naming the probed candidates and the ways out, unless
 *      `CROWI_TEST_ALLOW_MEMORY_MONGO=1` opts in: then sentinel strategy
 *      `memory-server`, `uri: null`, and `setup.ts` falls back to a per-file
 *      in-process `mongodb-memory-server` (spawns a local `mongod` per file).
 *
 * `deps.probeTcp` is a test-only injection point (defaults to the real
 * `probeTcp` above) — jest itself only ever calls this with the standard
 * `(globalConfig, projectConfig)` arguments, so production behaviour is
 * unchanged.
 */
async function globalSetup(_globalConfig, _projectConfig, deps = {}) {
  const probe = deps.probeTcp ?? probeTcp;

  // Run-scope the sentinel BEFORE the first `writeSentinel()` call — see
  // `packages/api/src/test/global-setup.js`'s equivalent for the full
  // jest-internals citation proving every forked worker inherits this.
  process.env.CROWI_TEST_RUN_ID ??= `${process.pid}-${Date.now().toString(36)}`;

  if (isNonBlank(process.env.MONGO_URI)) {
    // env wins; don't also auto-detect. Recorded (not `''`) so `setup.ts`'s
    // reader always has a real strategy to parse on this branch too.
    writeSentinel({ strategy: 'env-override', uri: process.env.MONGO_URI });
    return;
  }

  const testMongoUriEnv = process.env.TEST_MONGO_URI;
  const hasTestMongoUriOverride = isNonBlank(testMongoUriEnv);

  if (!hasTestMongoUriOverride && process.env.CI === 'true') {
    writeSentinel({ strategy: 'memory-server', uri: null });
    return;
  }

  const candidateUri = await resolveDockerCandidateUri({ testMongoUriEnv, probe });

  if (!candidateUri) {
    if (!isMemoryMongoAllowed()) {
      throw buildNoMongoError(hasTestMongoUriOverride ? [testMongoUriEnv] : [TEST_MONGODB_URI, DEV_MONGO_URI]);
    }
    writeSentinel({ strategy: 'memory-server', uri: null });
    // eslint-disable-next-line no-console
    console.log(
      `[collab-test] no external MongoDB reachable and ${MEMORY_MONGO_OPT_IN_ENV}=1 — falling back to mongodb-memory-server per file ` +
        '(slower; spawns a local mongod per test file).',
    );
    return;
  }

  // Strategy naming (Phase 3 / B3-2, protocol-identical to `@crowi/api`'s
  // equivalent): `env-override` when `TEST_MONGO_URI` itself was the
  // reachable candidate, else `docker-test` (27018) / `docker-dev` (27017)
  // depending on which rung of the auto-detect cascade answered.
  const strategy = hasTestMongoUriOverride ? 'env-override' : candidateUri === TEST_MONGODB_URI ? 'docker-test' : 'docker-dev';
  writeSentinel({ strategy, uri: candidateUri });
  if (hasTestMongoUriOverride) {
    // eslint-disable-next-line no-console
    console.log(`[collab-test] using TEST_MONGO_URI override at ${candidateUri} (per-file dbs).`);
  } else if (candidateUri === TEST_MONGODB_URI) {
    // eslint-disable-next-line no-console
    console.log(`[collab-test] using crowi-test-mongodb at ${candidateUri} (per-file dbs).`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`[collab-test] crowi-test-mongodb (27018) unreachable — using dev Mongo at ${candidateUri} (per-file dbs).`);
  }
}

module.exports = globalSetup;

// Test-only hooks — see `packages/api/src/test/global-setup.js`'s equivalent for the pattern.
globalSetup.__test__ = {
  resolveDockerCandidateUri,
  probeTcp,
  TEST_MONGODB_URI,
  DEV_MONGO_URI,
  isMemoryMongoAllowed,
  buildNoMongoError,
  MEMORY_MONGO_OPT_IN_ENV,
};
