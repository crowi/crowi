// One database per jest worker for the whole run, emptied before each test file instead of being created and dropped
// per file. A database costs mongod one table per collection and per index (about 230 for a booted Crowi), and it only
// releases a dropped one at a checkpoint, so creating one per file grew a full run past the test MongoDB's memory limit.

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { perFileDbName } = require('./stale-test-dbs');
const { getSentinelPath } = require('./test-mongo-sentinel');

const STAMP = /^([0-9a-z]+)_([0-9a-f]{8})$/;

function newDbStamp() {
  return `${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

function currentStamp() {
  const stamp = process.env.CROWI_TEST_DB_STAMP;
  if (!stamp || !STAMP.test(stamp)) {
    throw new Error(
      `[test-harness] worker-db: CROWI_TEST_DB_STAMP is ${JSON.stringify(stamp ?? null)}; global-setup.js sets it before any worker forks, so a missing or malformed value means the run was not started through it.`,
    );
  }
  return stamp;
}

function workerDbName(workerId, stamp = currentStamp()) {
  const [, createdAt, suffix] = STAMP.exec(stamp) ?? [];
  if (!createdAt) throw new Error(`[test-harness] worker-db: malformed stamp ${JSON.stringify(stamp)}`);
  return perFileDbName(workerId, suffix, Number.parseInt(createdAt, 36));
}

function isRunDbName(name, stamp) {
  if (typeof stamp !== 'string' || !STAMP.test(stamp)) throw new Error(`[test-harness] worker-db: malformed stamp ${JSON.stringify(stamp)}`);
  return new RegExp(`^crowi_test_\\d+_t${stamp}$`).test(name);
}

/** Every drop and every reset goes through this: a name that is not this run's must never be touched. */
function assertRunDbName(name, stamp = currentStamp()) {
  if (typeof name !== 'string' || !isRunDbName(name, stamp)) {
    throw new Error(`[test-harness] worker-db: refusing to touch database ${JSON.stringify(name)}: it is not one of this run's (stamp ${stamp}).`);
  }
}

function baselineCatalogPath(runId = process.env.CROWI_TEST_RUN_ID, stamp = currentStamp()) {
  if (!runId) throw new Error('[test-harness] worker-db: CROWI_TEST_RUN_ID is unset.');
  return path.join(os.tmpdir(), `crowi-api-test-db-baseline.${runId}.${stamp}.json`);
}

/** Recursively sorts object keys so two listings of the same shape serialize identically. Arrays keep their order. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function canonical(value) {
  const { EJSON } = require('mongoose').mongo.BSON;
  return stableStringify(EJSON.serialize(value, { relaxed: true }));
}

function normalizeIndex(index) {
  return {
    name: index.name,
    // An index's key order is part of its definition, so it is kept as a list of pairs rather than an object whose
    // keys `stableStringify` would sort.
    key: Object.entries(index.key),
    unique: index.unique ?? false,
    sparse: index.sparse ?? false,
    partialFilterExpression: index.partialFilterExpression ?? null,
    expireAfterSeconds: index.expireAfterSeconds ?? null,
    collation: index.collation ?? null,
    // `collMod` can flip `hidden` in place, and text / wildcard indexes keep their tuning outside `key`; a change to
    // any of these has to rebuild the database just like a changed key.
    hidden: index.hidden ?? false,
    weights: index.weights ?? null,
    default_language: index.default_language ?? null,
    language_override: index.language_override ?? null,
    wildcardProjection: index.wildcardProjection ?? null,
  };
}

/** The shape of `db`: every collection with its type, options and indexes, each as a canonical string. */
async function readCatalog(db) {
  const infos = (await db.listCollections({}, { nameOnly: false }).toArray()).filter((info) => !info.name.startsWith('system.'));
  const entries = await Promise.all(
    infos.map(async (info) => {
      const indexes = info.type !== 'view' ? await db.collection(info.name).listIndexes().toArray() : [];
      const normalized = indexes.map(normalizeIndex).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return [info.name, { type: info.type, options: canonical(info.options ?? {}), indexes: canonical(normalized) }];
    }),
  );
  return { collections: Object.fromEntries(entries) };
}

function readBaseline(baselinePath) {
  let raw;
  try {
    raw = fs.readFileSync(baselinePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const baseline = JSON.parse(raw);
  if (!baseline || typeof baseline.collections !== 'object') throw new Error(`[test-harness] worker-db: unreadable baseline at ${baselinePath}`);
  return baseline;
}

async function openConnection(uri) {
  const mongoose = require('mongoose');
  return mongoose.createConnection(uri, { maxPoolSize: 4 }).asPromise();
}

/**
 * Brings the database back to the shape the first boot of this run left (the baseline) with no rows in it.
 * Returns `null` when the shape already matched and the rows are gone, or the reason the whole database has to go: a
 * collection the baseline has is missing or differs in options or indexes (an extra index counts) — the next boot
 * then rebuilds it. A collection the baseline lacks is dropped on its own.
 */
async function restoreToBaseline(db, baseline, before) {
  await before('readCatalog');
  const current = (await readCatalog(db)).collections;
  for (const [name, expected] of Object.entries(baseline.collections)) {
    const actual = current[name];
    if (!actual) return `collection ${name} is missing`;
    if (actual.type !== expected.type || actual.options !== expected.options) return `collection ${name} has other options`;
    if (actual.indexes !== expected.indexes) return `collection ${name} has other indexes`;
  }
  for (const name of Object.keys(current)) {
    if (baseline.collections[name]) continue;
    await before('dropCollection');
    await db.collection(name).drop();
  }
  const collections = Object.entries(baseline.collections)
    .filter(([, entry]) => entry.type !== 'view')
    .map(([name]) => name);
  await Promise.all(
    collections.map(async (name) => {
      await before('deleteMany');
      await db.collection(name).deleteMany({});
    }),
  );
  return null;
}

/**
 * Called by each test file's environment before Crowi boots. Never lets a file start on a database that may hold
 * another file's rows: when anything here fails the database is dropped, and when that fails too the file fails.
 *
 * `faults.before(step)` is the test seam for failure injection; it runs before each database operation.
 */
async function resetWorkerDb({ uri, dbName, stamp = currentStamp(), baselinePath = baselineCatalogPath(undefined, stamp), faults }) {
  assertRunDbName(dbName, stamp);
  const before = async (step) => {
    if (faults && faults.before) await faults.before(step);
  };
  const conn = await openConnection(uri);
  try {
    const db = conn.getClient().db(dbName);
    const dropDatabase = async () => {
      await before('dropDatabase');
      await db.dropDatabase();
    };
    let reason;
    try {
      const baseline = readBaseline(baselinePath);
      reason = baseline ? await restoreToBaseline(db, baseline, before) : 'no baseline yet';
    } catch (restoreErr) {
      reason = `emptying failed (${restoreErr.message})`;
    }
    if (reason === null) return { dropped: false, reason: null };
    try {
      await dropDatabase();
    } catch (dropErr) {
      throw new Error(`[test-harness] worker-db: ${dbName}: ${reason}, and dropping it failed (${dropErr.message}); refusing to start this file on it.`, {
        cause: dropErr,
      });
    }
    return { dropped: true, reason };
  } finally {
    await conn.close();
  }
}

/**
 * Records the shape the first boot left, for later files to compare against. Called right after a boot on a database
 * `resetWorkerDb` had just dropped, so it never records a shape a test changed. The first worker to get here writes
 * it; every boot builds the same shape, so a second writer replacing it changes nothing.
 */
async function recordBaselineCatalog({ uri, dbName, stamp = currentStamp(), baselinePath = baselineCatalogPath(undefined, stamp) }) {
  assertRunDbName(dbName, stamp);
  if (fs.existsSync(baselinePath)) return;
  const conn = await openConnection(uri);
  try {
    const catalog = await readCatalog(conn.getClient().db(dbName));
    const tmp = `${baselinePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(catalog));
    fs.renameSync(tmp, baselinePath);
  } finally {
    await conn.close();
  }
}

/** The external Mongo URI this run resolved, from its own sentinel only. `null` on the memory-server path. */
function runMongoUri() {
  try {
    const record = JSON.parse(fs.readFileSync(getSentinelPath(), 'utf8'));
    return typeof record.uri === 'string' && record.uri.trim() ? record.uri : null;
  } catch {
    return null;
  }
}

/** Drops every database this run's workers used. Names come from the server and are filtered by this run's stamp. */
async function dropRunDbs({ uri, stamp = currentStamp() }) {
  const conn = await openConnection(uri);
  try {
    const client = conn.getClient();
    const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true });
    const names = databases.map((d) => d.name).filter((name) => isRunDbName(name, stamp));
    for (const name of names) {
      assertRunDbName(name, stamp);
      await client.db(name).dropDatabase();
    }
    return names;
  } finally {
    await conn.close();
  }
}

module.exports = {
  newDbStamp,
  workerDbName,
  assertRunDbName,
  baselineCatalogPath,
  readCatalog,
  resetWorkerDb,
  recordBaselineCatalog,
  runMongoUri,
  dropRunDbs,
};
