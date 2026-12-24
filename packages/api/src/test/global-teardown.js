const fs = require('node:fs');
const { getSentinelPath } = require('./test-mongo-sentinel');
const { REDIS_SMOKE_CATEGORIES, listMarkedCategories, removeAllMarkersAndSentinel } = require('./redis-smoke-sentinel');
const { baselineCatalogPath, dropRunDbs, runMongoUri } = require('./worker-db');

/**
 * feature-redis-8-upgrade Phase 2 — CI-gate the 9 Redis smoke categories
 * (8 Redis-backed features + `boot`, including the account-link completion
 * store's `link-completion` category).
 * jest `globalTeardown` runs ONCE, in the main process, strictly AFTER every
 * worker's every test file has finished (same jest-internals guarantee
 * `test-mongo-sentinel.js` documents for `globalSetup`, mirrored here for
 * the tail end of the run) — so this is race-free by construction: no
 * category marker can still be "in flight" from a worker by the time this
 * runs, unlike a dedicated counter-assertion test file racing the smoke
 * files under `--maxWorkers=5` would be (see the spec's "CI sentinel の非
 * レース化" for why that design was rejected).
 *
 * Local (non-CI): never throws — a developer without `docker compose up -d`
 * running sees 0 (or a partial set of) markers and that's expected; only CI
 * (where Phase 1 guarantees all 3 Redis instances exist) treats a shortfall
 * as an infra regression.
 */
function checkRedisSmokeCategoryCoverage() {
  if (process.env.CI !== 'true') return;
  const ran = listMarkedCategories();
  // A sharded CI run sees only its own shard's categories, so it hands them
  // to `scripts/check-redis-smoke-coverage.mjs`, which checks the union of
  // every shard once they have all finished.
  const coverageFile = process.env.CROWI_TEST_REDIS_SMOKE_COVERAGE_FILE;
  if (coverageFile) {
    fs.writeFileSync(coverageFile, JSON.stringify({ categories: ran }));
    return;
  }
  if (ran.length >= REDIS_SMOKE_CATEGORIES.length) return;
  const missing = REDIS_SMOKE_CATEGORIES.filter((category) => !ran.includes(category));
  throw new Error(
    `[test] Redis smoke categories missing in CI (ran ${ran.length}/${REDIS_SMOKE_CATEGORIES.length}): ${missing.join(', ')} — ` +
      'each category records a marker in its own `beforeAll` (proof the describe block was not skipped); a missing ' +
      'marker means that smoke suite never ran even though CI (per feature-redis-8-upgrade Phase 1) guarantees the ' +
      'underlying Redis instances are reachable.',
  );
}

const DROP_RUN_DBS_TIMEOUT_MS = 20_000;

/**
 * Drops the databases this run's workers reused and removes the baseline they were compared against. Best effort: a
 * failure must not change the run's result, and a database left behind is dropped by a run six hours later
 * (`stale-test-dbs.js`). Must run before the sentinel is removed, since the server address is read from it.
 */
async function dropThisRunsDbs() {
  let timer;
  try {
    const uri = runMongoUri();
    if (uri) {
      await Promise.race([
        dropRunDbs({ uri }),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), DROP_RUN_DBS_TIMEOUT_MS);
        }),
      ]);
    }
  } catch (err) {
    console.warn(`[test] could not drop this run's test databases (${err.message}).`);
  } finally {
    clearTimeout(timer);
  }
  try {
    fs.rmSync(baselineCatalogPath(), { force: true });
  } catch {
    // best-effort — including an unset CROWI_TEST_RUN_ID / CROWI_TEST_DB_STAMP.
  }
}

module.exports = async function globalTeardown() {
  await dropThisRunsDbs();

  // Best-effort: remove the Mongo-strategy sentinel written by
  // global-setup.js for THIS run only. Safe now that the sentinel path is
  // run-scoped (`CROWI_TEST_RUN_ID`, set in global-setup.js before any
  // worker forks) — a concurrent full-suite run on the same machine (e.g.
  // main worktree + a feature worktree) generated its own id and therefore
  // owns a different sentinel path, so this can never delete another run's
  // in-flight file (the bug this scoping fixes — see the design doc's "未報
  // 告バグ: sentinel の cross-run race"). Non-fatal if it's already gone.
  try {
    fs.rmSync(getSentinelPath(), { force: true });
  } catch {
    // ignore — including a possibly-unset CROWI_TEST_RUN_ID; this cleanup
    // must never throw and mask the real result.
  }

  // The CI category-count check below is allowed to throw (that's the
  // whole point — it's what fails the run on a coverage regression), but
  // this run's own marker files + connectivity sentinel must be cleaned up
  // regardless of whether it does.
  try {
    checkRedisSmokeCategoryCoverage();
  } finally {
    try {
      removeAllMarkersAndSentinel();
    } catch {
      // best-effort — including a possibly-unset CROWI_TEST_RUN_ID.
    }
  }
};
