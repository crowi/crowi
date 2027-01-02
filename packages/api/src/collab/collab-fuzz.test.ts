import path from 'node:path';
import mongoose from 'mongoose';
import { writeReport } from 'src/test/collab-fuzz/report';
import { runScheduleSoundly } from 'src/test/collab-fuzz/run';
import { describeStep, generate } from 'src/test/collab-fuzz/schedule';
import { Fleet, Store } from 'src/test/collab-fuzz/world';
import { REDIS_SMOKE_URLS, redisSmokeReachable } from 'src/test/redis-smoke';
// Boots Crowi on this file's database, which builds the collections the servers below use.
import 'src/test/setup';

/**
 * Random editing sessions against real collaboration servers, with the same few seeds every time and each step waiting for
 * the one before. `src/test/collab-fuzz/model.ts` says what has to hold. For new seeds, more servers and steps that
 * overlap, run `pnpm --filter @crowi/api collab:fuzz`; a sequence that fails there belongs here, by name, in its shortened
 * form, and not in this list: another weight in the generator makes another sequence of the same seed.
 *
 * Each seed was picked for the defects it finds when their fix is undone. Pick them again when the generator changes. A
 * page served without Redis, three servers, and overlapping steps are the command's alone.
 */
const SEEDS: ReadonlyArray<readonly [seed: number, replicas: number, restarts: number, edits: 'no edits' | 'edits', finds: string]> = [
  [6, 2, 1, 'no edits', 'a body seeded twice, an edit left in the journal after a SIGKILL, a store that is retried for ever'],
  [14, 2, 1, 'no edits', 'two generations mixed, a store not waited for on SIGTERM'],
  [36, 2, 1, 'no edits', 'an edit that came over Redis and was never stored, two generations mixed'],
  [13, 2, 1, 'edits', 'a tool writing into a page without what another server had stored of it'],
  [6, 2, 1, 'edits', 'a tool writing over what someone is typing, or taking out what was merged into its last write'],
];

describe('random editing sessions', () => {
  const redisUrl = REDIS_SMOKE_URLS.config;
  const fleet = new Fleet(redisUrl, false);
  let store: Store;
  let userId: string;
  let toolUserId: string;

  beforeAll(async () => {
    if (!redisSmokeReachable.config) throw new Error(`the test Redis at ${redisUrl} is not reachable: start it with docker compose up -d`);
    store = new Store(mongoose.connection.getClient().db(mongoose.connection.name));
    userId = await store.makeUser();
    toolUserId = await store.makeUser();
    await fleet.take(2, true);
  }, 120_000);

  afterAll(() => fleet.stop(), 60_000);

  it.each(SEEDS)(
    'seed %i on %i server(s), %i restart(s), %s',
    async (seed, replicas, maxRestarts, edits) => {
      const schedule = generate(seed, {
        mode: 'serial',
        steps: [30, 30],
        replicas,
        maxReplicas: replicas,
        maxRestarts,
        without: new Set(edits === 'edits' ? [] : ['edit']),
      });
      const result = await runScheduleSoundly(schedule, { fleet, store, redisUrl, userId, toolUserId });
      if (!result.violation) return;
      const report = writeReport(path.join(__dirname, '../../../../.reviews/collab-fuzz'), schedule, result);
      throw new Error(
        [
          `${result.violation.kind}: ${result.violation.detail}`,
          `steps, from ${JSON.stringify(schedule.start)}:`,
          ...schedule.steps.map(describeStep),
          `run it again, and make it shorter: pnpm --filter @crowi/api collab:fuzz --replay ${report} --shorten`,
        ].join('\n'),
      );
    },
    120_000,
  );
});
