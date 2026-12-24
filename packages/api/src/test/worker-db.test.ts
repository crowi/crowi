/**
 * `worker-db.js` against the real test MongoDB: a worker's database is emptied between files, dropped when a file
 * changed its shape, and only this run's databases are ever touched. Every case uses a stamp and a baseline file of
 * its own, so nothing here reaches the databases the surrounding run is using.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import mongoose from 'mongoose';

import { MONGO_URI } from './setup';

type Db = ReturnType<mongoose.mongo.MongoClient['db']>;
type Catalog = { collections: Record<string, { type: string; options: string; indexes: string }> };
type ResetResult = { dropped: boolean; reason: string | null };

// Plain CJS, no type declarations — required directly (same pattern as `global-setup.test.ts`).
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const workerDb = require('./worker-db') as {
  newDbStamp: () => string;
  workerDbName: (workerId: string, stamp?: string) => string;
  assertRunDbName: (name: string, stamp?: string) => void;
  baselineCatalogPath: (runId?: string, stamp?: string) => string;
  readCatalog: (db: Db) => Promise<Catalog>;
  resetWorkerDb: (args: {
    uri: string;
    dbName: string;
    stamp?: string;
    baselinePath?: string;
    faults?: { before: (step: string) => void | Promise<void> };
  }) => Promise<ResetResult>;
  recordBaselineCatalog: (args: { uri: string; dbName: string; stamp?: string; baselinePath?: string }) => Promise<void>;
  dropRunDbs: (args: { uri: string; stamp?: string }) => Promise<string[]>;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const globalTeardown = require('./global-teardown') as () => Promise<void>;
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { getSentinelPath } = require('./test-mongo-sentinel') as { getSentinelPath: () => string };

const newStamp = workerDb.newDbStamp;

let conn: mongoose.Connection;
const stamps: string[] = [];
const files: string[] = [];

function freshRun() {
  const stamp = newStamp();
  stamps.push(stamp);
  const baselinePath = path.join(os.tmpdir(), `worker-db-test-baseline.${randomUUID()}.json`);
  files.push(baselinePath);
  const dbName = workerDb.workerDbName('1', stamp);
  return { stamp, baselinePath, dbName, db: conn.getClient().db(dbName) };
}

/** Stands in for the boot: the collections, options and indexes every file starts with. */
async function buildShape(db: Db) {
  const items = await db.createCollection('items');
  await items.createIndex({ owner: 1, createdAt: -1 });
  await items.createIndex({ slug: 1 }, { unique: true });
  await items.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 3600 });
  await db.createCollection('validated', { validator: { $jsonSchema: { bsonType: 'object' } } });
  await db.createCollection('plain');
  await db.collection('plain').createIndex({ body: 'text' }, { name: 'body_text' });
}

async function writeRows(db: Db) {
  await db.collection('items').insertMany([
    { slug: 'a', owner: 1 },
    { slug: 'b', owner: 2 },
  ]);
  await db.collection('plain').insertOne({ written: true });
}

async function collectionNames(db: Db) {
  return (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
}

/** A worker after its first file: the boot's shape recorded as the baseline, and rows the file wrote. */
async function afterFirstFile() {
  const run = freshRun();
  await buildShape(run.db);
  await workerDb.recordBaselineCatalog({ uri: MONGO_URI, dbName: run.dbName, stamp: run.stamp, baselinePath: run.baselinePath });
  await writeRows(run.db);
  const baseline = JSON.parse(fs.readFileSync(run.baselinePath, 'utf8')) as Catalog;
  const reset = (faults?: { before: (step: string) => void | Promise<void> }) =>
    workerDb.resetWorkerDb({ uri: MONGO_URI, dbName: run.dbName, stamp: run.stamp, baselinePath: run.baselinePath, faults });
  return { ...run, baseline, reset };
}

beforeAll(async () => {
  conn = await mongoose.createConnection(MONGO_URI, { maxPoolSize: 4 }).asPromise();
});

afterAll(async () => {
  for (const stamp of stamps) await workerDb.dropRunDbs({ uri: MONGO_URI, stamp });
  for (const file of files) fs.rmSync(file, { force: true });
  await conn.close();
});

describe('resetWorkerDb', () => {
  it('AC-1: the next file on the worker gets the same database, with none of the rows the previous file wrote', async () => {
    const run = await afterFirstFile();

    const result = await run.reset();

    expect(result).toEqual({ dropped: false, reason: null });
    expect(workerDb.workerDbName('1', run.stamp)).toBe(run.dbName);
    expect(await run.db.collection('items').countDocuments()).toBe(0);
    expect(await run.db.collection('plain').countDocuments()).toBe(0);
    expect(await workerDb.readCatalog(run.db)).toEqual(run.baseline);
  });

  it('drops the database when there is no baseline yet (the first file on the worker)', async () => {
    const run = freshRun();
    await writeRows(run.db);

    const result = await workerDb.resetWorkerDb({ uri: MONGO_URI, dbName: run.dbName, stamp: run.stamp, baselinePath: run.baselinePath });

    expect(result).toEqual({ dropped: true, reason: 'no baseline yet' });
    expect(await collectionNames(run.db)).toEqual([]);
  });

  it.each<[string, (db: Db) => Promise<unknown>]>([
    ['an index is added', (db) => db.collection('items').createIndex({ extra: 1 })],
    ['an index is dropped', (db) => db.collection('items').dropIndex('slug_1')],
    [
      'an index is redefined under the same name',
      async (db) => {
        await db.collection('items').dropIndex('slug_1');
        await db.collection('items').createIndex({ slug: 1 }, { name: 'slug_1' });
      },
    ],
    ['an index option is changed', (db) => db.command({ collMod: 'items', index: { name: 'expiresAt_1', expireAfterSeconds: 60 } })],
    ['an index is hidden', (db) => db.command({ collMod: 'items', index: { name: 'slug_1', hidden: true } })],
    [
      'a text index is reweighted under the same name',
      async (db) => {
        await db.collection('plain').dropIndex('body_text');
        await db.collection('plain').createIndex({ body: 'text' }, { name: 'body_text', weights: { body: 5 } });
      },
    ],
    ['a collection is dropped', (db) => db.collection('plain').drop()],
    ['collection options are changed', (db) => db.command({ collMod: 'validated', validator: { $jsonSchema: { bsonType: 'object', required: ['x'] } } })],
  ])('AC-2: drops the database when %s, and the next boot starts from the baseline shape', async (_label, change) => {
    const run = await afterFirstFile();
    await change(run.db);

    const result = await run.reset();

    expect(result.dropped).toBe(true);
    expect(await collectionNames(run.db)).toEqual([]);
    await buildShape(run.db);
    expect(await workerDb.readCatalog(run.db)).toEqual(run.baseline);
  });

  it('AC-2: drops a collection the baseline does not have on its own, and keeps the rest of the database', async () => {
    const run = await afterFirstFile();
    await run.db.collection('created_by_a_test').insertOne({ x: 1 });

    const result = await run.reset();

    expect(result).toEqual({ dropped: false, reason: null });
    expect(await collectionNames(run.db)).toEqual(['items', 'plain', 'validated']);
    expect(await workerDb.readCatalog(run.db)).toEqual(run.baseline);
    expect(await run.db.collection('items').countDocuments()).toBe(0);
  });

  it.each(['readCatalog', 'deleteMany', 'dropCollection'])('AC-3: drops the database when %s fails', async (failing) => {
    const run = await afterFirstFile();
    await run.db.collection('created_by_a_test').insertOne({ x: 1 });

    const result = await run.reset({
      before: (step) => {
        if (step === failing) throw new Error(`injected ${step} failure`);
      },
    });

    expect(result).toEqual({ dropped: true, reason: `emptying failed (injected ${failing} failure)` });
    expect(await collectionNames(run.db)).toEqual([]);
  });

  it('AC-3: fails the file when emptying fails and dropping fails too', async () => {
    const run = await afterFirstFile();

    await expect(
      run.reset({
        before: (step) => {
          if (step === 'deleteMany' || step === 'dropDatabase') throw new Error(`injected ${step} failure`);
        },
      }),
    ).rejects.toThrow(/injected deleteMany failure.*injected dropDatabase failure.*refusing to start this file/);
  });
});

describe('AC-4: only this run’s databases are touched', () => {
  it('rejects a name with another run’s stamp, the dev database, and a malformed one', () => {
    const stamp = newStamp();
    expect(() => workerDb.assertRunDbName(`crowi_test_1_t${stamp}`, stamp)).not.toThrow();
    expect(() => workerDb.assertRunDbName(`crowi_test_1_t${newStamp()}`, stamp)).toThrow(/refusing to touch/);
    expect(() => workerDb.assertRunDbName('crowi', stamp)).toThrow(/refusing to touch/);
    expect(() => workerDb.assertRunDbName(`crowi_test_x_t${stamp}`, stamp)).toThrow(/refusing to touch/);
    expect(() => workerDb.assertRunDbName(`crowi_test_1_t${stamp}`, '.*')).toThrow(/malformed stamp/);
  });

  it('refuses to reset another run’s database and leaves its rows alone', async () => {
    const own = freshRun();
    const other = freshRun();
    await writeRows(other.db);

    await expect(workerDb.resetWorkerDb({ uri: MONGO_URI, dbName: other.dbName, stamp: own.stamp, baselinePath: own.baselinePath })).rejects.toThrow(
      /refusing to touch/,
    );
    expect(await other.db.collection('plain').countDocuments()).toBe(1);
  });
});

describe('AC-5: nothing of the run is left at its end', () => {
  async function listDatabaseNames() {
    const { databases } = await conn.getClient().db('admin').admin().listDatabases({ nameOnly: true });
    return databases.map((d) => d.name);
  }

  it('dropRunDbs drops every worker’s database of the run and no other run’s', async () => {
    const own = freshRun();
    const other = freshRun();
    const ownSecondWorker = workerDb.workerDbName('2', own.stamp);
    await writeRows(own.db);
    await writeRows(conn.getClient().db(ownSecondWorker));
    await writeRows(other.db);

    const dropped = await workerDb.dropRunDbs({ uri: MONGO_URI, stamp: own.stamp });

    expect(dropped.sort()).toEqual([own.dbName, ownSecondWorker].sort());
    const names = await listDatabaseNames();
    expect(names).not.toContain(own.dbName);
    expect(names).not.toContain(ownSecondWorker);
    expect(names).toContain(other.dbName);
  });

  it('the global teardown drops the run’s databases and removes its baseline file', async () => {
    const saved = { runId: process.env.CROWI_TEST_RUN_ID, stamp: process.env.CROWI_TEST_DB_STAMP, ci: process.env.CI };
    const run = freshRun();
    process.env.CROWI_TEST_RUN_ID = `worker-db-test-${randomUUID()}`;
    process.env.CROWI_TEST_DB_STAMP = run.stamp;
    // The CI-only Redis coverage gate would fail this fake run, which never ran a smoke suite.
    delete process.env.CI;
    const baselinePath = workerDb.baselineCatalogPath();
    files.push(baselinePath);
    try {
      fs.writeFileSync(getSentinelPath(), JSON.stringify({ strategy: 'env-override', uri: MONGO_URI }));
      await buildShape(run.db);
      await workerDb.recordBaselineCatalog({ uri: MONGO_URI, dbName: run.dbName });
      expect(fs.existsSync(baselinePath)).toBe(true);

      await globalTeardown();

      expect(await listDatabaseNames()).not.toContain(run.dbName);
      expect(fs.existsSync(baselinePath)).toBe(false);
    } finally {
      fs.rmSync(getSentinelPath(), { force: true });
      for (const [key, value] of [
        ['CROWI_TEST_RUN_ID', saved.runId],
        ['CROWI_TEST_DB_STAMP', saved.stamp],
        ['CI', saved.ci],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
