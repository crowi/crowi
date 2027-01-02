/**
 * RFC-0027 OQ-3: measures the feed selection query on a synthetic corpus of 10,000 Pages under both authorities.
 * The role cases are the plan a role author condition expands to: one creator clause naming every member.
 * Run by hand (`pnpm --filter @crowi/api feed:measure`), never in CI. It uses TEST_MONGO_URI / MONGO_URI only, in a
 * scratch database of its own that it drops.
 */
import { mongo } from 'mongoose';

import { buildFeedPageFilter, buildFeedPageOptions } from 'src/repository/mongoose/feed-query-filter';
import type { FeedPosition } from 'src/service/feed-cursor';
import type { FeedQueryClause, FeedQueryPlan } from 'src/service/feed-query-plan';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

const { MongoClient, ObjectId } = mongo;
type ObjectId = InstanceType<typeof mongo.ObjectId>;
type Db = InstanceType<typeof mongo.Db>;

const PAGE_COUNT = 10_000;
const ANCHORED_EVERY = 10; // nPrefix = PAGE_COUNT / ANCHORED_EVERY
const N_PREFIX = PAGE_COUNT / ANCHORED_EVERY;
const LIMIT = 50;
const RUNS = 20;

// The indexes `ensurePageIndexes` builds that a feed query can be planned on.
const PAGE_INDEXES: Record<string, 1 | -1>[] = [
  { path: 1 },
  { redirectTo: 1 },
  { status: 1 },
  { grant: 1 },
  { creator: 1 },
  { lastUpdateUser: 1 },
  { creator: 1, status: 1, createdAt: -1 },
  { updatedAt: -1 },
  { updatedAt: -1, _id: -1 },
  { effectiveAccessPolicyId: 1, status: 1 },
  { authorizationPath: 1, status: 1 },
];

type Stats = { stages: string[]; nReturned: number; docs: number; keys: number; p95: number };

const stagesOf = (node: unknown, stages: string[] = []): string[] => {
  if (node === null || typeof node !== 'object') return stages;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'stage') stages.push(value as string);
    else stagesOf(value, stages);
  }
  return stages;
};

type ExecutionStage = { stage?: string; docsExamined?: number; alreadyHasObj?: number; inputStage?: ExecutionStage; inputStages?: ExecutionStage[] };

// Documents the plan actually loaded: a FETCH handed an already loaded document counts it again in `totalDocsExamined`.
const fetchedDocsOf = (node: ExecutionStage): number => {
  const own = node.stage === 'FETCH' ? (node.docsExamined ?? 0) - (node.alreadyHasObj ?? 0) : 0;
  const inputs = [...(node.inputStage ? [node.inputStage] : []), ...(node.inputStages ?? [])];
  return inputs.reduce((sum, input) => sum + fetchedDocsOf(input), own);
};

async function seed(db: Db, alice: ObjectId, bob: ObjectId, admitted: ObjectId, hidden: ObjectId): Promise<void> {
  const pages = db.collection('pages');
  for (const index of PAGE_INDEXES) await pages.createIndex(index, index.path === 1 ? { unique: true } : {});
  const base = Date.UTC(2026, 0, 1);
  for (let start = 0; start < PAGE_COUNT; start += 1000) {
    await pages.insertMany(
      Array.from({ length: 1000 }, (_, offset) => {
        const i = start + offset;
        const path = i % ANCHORED_EVERY === 0 ? `/bench/anchored/p${i}` : `/bench/other/p${i}`;
        const ownerOnly = i % 7 === 0;
        return {
          path,
          status: 'published',
          grant: ownerOnly ? 4 : 1,
          grantedUsers: ownerOnly ? [alice] : [],
          creator: i % 2 === 0 ? alice : bob,
          lastUpdateUser: alice,
          redirectTo: null,
          createdAt: new Date(base + i * 60_000),
          updatedAt: new Date(base + i * 60_000),
          effectiveAccessPolicyId: ownerOnly ? hidden : admitted,
          authorizationPath: path,
        };
      }),
    );
  }
}

async function measure(db: Db, scope: PageListReadScope, plan: FeedQueryPlan, cursor?: FeedPosition): Promise<Stats> {
  const { sort, fetchLimit, maxTimeMS } = buildFeedPageOptions(LIMIT);
  const filter = buildFeedPageFilter({ scope, plan, ...(cursor ? { cursor } : {}) }) as Record<string, unknown>;
  const find = () =>
    db
      .collection('pages')
      .find(filter, { projection: { yjsState: 0 } })
      .sort(sort)
      .limit(fetchLimit)
      .maxTimeMS(maxTimeMS);
  const explained = await find().explain('executionStats');
  const times: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    const started = performance.now();
    await find().toArray();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return {
    stages: stagesOf(explained.queryPlanner.winningPlan),
    nReturned: explained.executionStats.nReturned,
    docs: fetchedDocsOf(explained.executionStats.executionStages),
    keys: explained.executionStats.totalKeysExamined,
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
}

type Case = {
  name: string;
  plan: FeedQueryPlan;
  cursor?: FeedPosition;
  check: (stats: Stats) => string[];
};

const noCollscan = (stats: Stats) => (stats.stages.includes('COLLSCAN') ? ['COLLSCAN'] : []);
const within = (label: string, value: number, limit: number) => (value <= limit ? [] : [`${label} ${value} > ${limit}`]);
const fastEnough = (stats: Stats) => (stats.p95 < 2000 ? [] : [`p95 ${stats.p95.toFixed(0)}ms >= 2000ms`]);

const pathPlan = (...segments: string[]): FeedQueryPlan => ({ match: [{ kind: 'path', values: [{ op: 'prefix', segments }] }], exclude: [] });

const creatorClause = (userIds: readonly string[]): FeedQueryClause => ({ kind: 'user', field: 'creator', userIds });

async function runFeedQueryMeasurement(): Promise<boolean> {
  const uri = process.env.TEST_MONGO_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('set TEST_MONGO_URI or MONGO_URI');
  const client = await MongoClient.connect(uri);
  const db = client.db(`crowi_feed_measure_${process.pid}_${Date.now()}`);
  try {
    const [alice, bob, admitted, hidden] = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()];
    await seed(db, alice, bob, admitted, hidden);
    const scopes: PageListReadScope[] = [
      { kind: 'legacy', authority: 'legacy', actorId: bob.toHexString(), lifecycle: 'live' },
      {
        kind: 'model',
        authority: 'model',
        actorId: bob.toHexString(),
        lifecycle: 'live',
        allowedPolicyIds: [admitted.toHexString()],
        allowedClaims: [],
      },
    ];
    // Two real authors among 499 members who wrote nothing: an `$in` of 501 ids.
    const members = [alice, bob, ...Array.from({ length: 499 }, () => new ObjectId())].map((id) => id.toHexString());
    const deep = await db.collection('pages').find().sort({ updatedAt: -1, _id: -1 }).skip(8000).limit(1).next();
    if (!deep) throw new Error('no deep cursor position');
    const cases: Case[] = [
      {
        name: 'broad newest-first',
        plan: { match: [], exclude: [] },
        check: (s) => [
          ...noCollscan(s),
          ...(s.stages.includes('SORT') ? ['blocking SORT'] : []),
          ...within('docsFetched', s.docs, Math.max(5 * s.nReturned, s.nReturned + 100)),
          ...within('keysExamined', s.keys, Math.max(10 * s.nReturned, s.nReturned + 200)),
          ...fastEnough(s),
        ],
      },
      {
        name: 'anchored path',
        plan: pathPlan('bench', 'anchored'),
        check: (s) => [
          ...noCollscan(s),
          ...within('docsFetched', s.docs, Math.max(10 * s.nReturned, N_PREFIX)),
          ...within('keysExamined', s.keys, Math.max(20 * s.nReturned, 2 * N_PREFIX)),
          ...fastEnough(s),
        ],
      },
      { name: 'deep cursor', plan: { match: [], exclude: [] }, cursor: { updatedAt: deep.updatedAt, id: deep._id.toString() }, check: noCollscan },
      { name: 'rare/empty', plan: pathPlan('nowhere'), check: noCollscan },
      { name: 'role (501 members)', plan: { match: [creatorClause(members)], exclude: [] }, check: (s) => [...noCollscan(s), ...fastEnough(s)] },
      {
        name: 'role (501 members) and anchored path',
        plan: { match: [...pathPlan('bench', 'anchored').match, creatorClause(members)], exclude: [] },
        check: (s) => [...noCollscan(s), ...fastEnough(s)],
      },
      { name: 'role (no member)', plan: { match: [creatorClause([])], exclude: [] }, check: (s) => [...within('nReturned', s.nReturned, 0), ...fastEnough(s)] },
    ];

    let passed = true;
    for (const scope of scopes) {
      for (const { name, plan, cursor, check } of cases) {
        const stats = await measure(db, scope, plan, cursor);
        const failures = check(stats);
        passed &&= failures.length === 0;
        console.log(
          `[${scope.kind}] ${name}: nReturned=${stats.nReturned} docsFetched=${stats.docs} keysExamined=${stats.keys} ` +
            `p95=${stats.p95.toFixed(1)}ms stages=${[...new Set(stats.stages)].join('>')} ${failures.length === 0 ? 'PASS' : `FAIL (${failures.join(', ')})`}`,
        );
      }
    }
    return passed;
  } finally {
    await db.dropDatabase();
    await client.close();
  }
}

runFeedQueryMeasurement()
  .then((passed) => {
    process.exitCode = passed ? 0 : 1;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
