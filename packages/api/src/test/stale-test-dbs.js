// A test file drops its own database when it ends, but a worker that is killed never gets there. On the long-lived
// `crowi-test-mongodb` those databases pile up, and mongod keeps every one of their collections and indexes open:
// about 240 of them held 8 GB of its memory. The creation time in the name is what lets a later run tell a leftover
// from a database another worktree is using right now.

const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const PER_FILE_DB = /^crowi_(?:collab_|plugin_search_mongo_)?test_\d+_t([0-9a-z]+)_[0-9a-f]{8}$/;

/** `packages/collab` and `packages/plugin-search-mongo` build the same shape in their own `setup.ts`. */
function perFileDbName(workerId, suffix, now = Date.now()) {
  return `crowi_test_${workerId}_t${now.toString(36)}_${suffix}`;
}

function staleTestDbs(names, now = Date.now()) {
  return names.filter((name) => {
    const createdAt = PER_FILE_DB.exec(name)?.[1];
    return createdAt !== undefined && now - Number.parseInt(createdAt, 36) > MAX_AGE_MS;
  });
}

const SWEEP_TIMEOUT_MS = 20_000;

/** Best effort: a sweep that fails or stalls must never fail or hold up the run. */
async function dropStaleTestDbs(uri) {
  const mongoose = require('mongoose');
  let conn;
  let timer;
  const sweep = async () => {
    conn = await mongoose.createConnection(uri, { maxPoolSize: 1, serverSelectionTimeoutMS: 5000, socketTimeoutMS: 10_000 }).asPromise();
    const client = conn.getClient();
    const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true });
    const stale = staleTestDbs(databases.map((d) => d.name));
    for (const name of stale) await client.db(name).dropDatabase();
    if (stale.length > 0) console.log(`[test] dropped ${stale.length} database(s) left by runs that were killed.`);
  };
  try {
    await Promise.race([
      sweep(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), SWEEP_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.warn(`[test] could not drop leftover test databases (${err.message}).`);
  } finally {
    clearTimeout(timer);
    conn?.close(true).catch(() => {});
  }
}

module.exports = { perFileDbName, staleTestDbs, dropStaleTestDbs, MAX_AGE_MS };
