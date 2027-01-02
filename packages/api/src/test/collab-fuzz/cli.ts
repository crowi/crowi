/** `pnpm --filter @crowi/api collab:fuzz`: the randomized collaboration test outside jest. See `--help`. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { TEST_SECRET_TOKEN } from 'src/test/secret-token-env';
import { seedLegacyActivationRow } from 'src/test/legacy-activation-row';
import type { ViolationKind } from './model';
import type { RunContext, RunResult } from './run';
import { describeStep, generate, type Mode, type OpName, type Schedule, shorten } from './schedule';

const HELP = `Runs random editing sessions against real collaboration servers and checks that nothing is lost, doubled or mixed up.

  --minutes N          keep going for N minutes with new seeds (default 1)
  --runs N             or for N runs
  --seed N             start from this seed (default: the clock); the next runs take N+1, N+2, ...
  --mode serial|concurrent   each step waits for the one before, or not (default: concurrent)
  --replicas N         at most N servers (default 3)
  --exactly N          always N servers
  --steps A-B          steps per run (default 6-35)
  --restarts N         at most N restarts of a server per run
  --without a,b        leave these steps out, e.g. kill,term
  --ignore a,b         pass over these kinds of failure, e.g. save-refused
  --keep-going         do not stop at the first failure
  --shorten            leave out steps of a failing run for as long as it still fails
  --repeat N           run a failing sequence again N times and say how often it fails
  --replay FILE        run the sequence of a report instead of new ones
  --log                write a report for every run, not only for a failing one
  --out DIR            where reports go (default: .reviews/collab-fuzz of the repository)

Needs the test MongoDB (27018) and the test Redis (6380): docker compose up -d.
The same seed always makes the same steps. What the servers do in between is not replayed: a failure that depends on timing
comes back in some runs only, most of all with --mode concurrent. --repeat measures how often.`;

const MONGO = process.env.TEST_MONGO_URI ?? 'mongodb://127.0.0.1:27018';
const REDIS = 'redis://127.0.0.1:6380';

const list = (value: string | undefined): string[] => (value ? value.split(',').map((one) => one.trim()) : []);

/** The shared test MongoDB turns connections away for a moment when several suites start at once. */
async function patiently<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      minutes: { type: 'string' },
      runs: { type: 'string' },
      seed: { type: 'string' },
      mode: { type: 'string', default: 'concurrent' },
      replicas: { type: 'string', default: '3' },
      exactly: { type: 'string' },
      steps: { type: 'string', default: '6-35' },
      restarts: { type: 'string' },
      without: { type: 'string' },
      ignore: { type: 'string' },
      'keep-going': { type: 'boolean', default: false },
      shorten: { type: 'boolean', default: false },
      repeat: { type: 'string' },
      replay: { type: 'string' },
      log: { type: 'boolean', default: false },
      out: { type: 'string', default: path.join(__dirname, '../../../../../.reviews/collab-fuzz') },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.mode !== 'serial' && values.mode !== 'concurrent') throw new Error('--mode is serial or concurrent');
  const mode: Mode = values.mode;
  const [least, most] = values.steps.split('-').map(Number);
  const runs = values.runs ? Number(values.runs) : values.replay ? 1 : Number.POSITIVE_INFINITY;
  const until = Date.now() + Number(values.minutes ?? (values.runs || values.replay ? 24 * 60 : 1)) * 60_000;
  const firstSeed = values.seed ? Number(values.seed) : Date.now() % 1_000_000_000;

  // The name of a jest run's database, so that the next one sweeps it away if this process is killed.
  const database = `crowi_test_0_t${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const url = new URL(MONGO);
  url.pathname = `/${database}`;
  url.searchParams.set('maxPoolSize', '10');
  process.env.SECRET_TOKEN ??= TEST_SECRET_TOKEN;
  delete process.env.DEBUG;
  // `realtime-harness-client.ts` reads what the jest environment sets.
  (globalThis as { MONGO_URI?: string }).MONGO_URI = url.toString();
  const connection = await patiently(async () => {
    await seedLegacyActivationRow(url.toString());
    return mongoose.createConnection(url.toString(), { serverSelectionTimeoutMS: 5000 }).asPromise();
  });
  const { Fleet, Store } = await import('./world');
  const { runScheduleSoundly } = await import('./run');
  const { writeReport } = await import('./report');

  const fleet = new Fleet(REDIS, true);
  const store = new Store(connection.getClient().db(database));
  const context: RunContext = {
    fleet,
    store,
    redisUrl: REDIS,
    userId: await store.makeUser(),
    toolUserId: await store.makeUser(),
    ignore: new Set(list(values.ignore) as ViolationKind[]),
  };
  let stopping = false;
  const finish = async (): Promise<void> => {
    await fleet.stop();
    await connection.dropDatabase().catch(() => undefined);
    await connection.close();
  };
  process.once('SIGINT', () => {
    stopping = true;
    console.log('stopping after this run');
  });

  const runOnce = (schedule: Schedule): Promise<RunResult> => runScheduleSoundly(schedule, context);
  const failsLike = async (schedule: Schedule, like: RunResult, tries: number): Promise<RunResult | null> => {
    for (let i = 0; i < tries && !stopping; i += 1) {
      const result = await runOnce(schedule);
      if (result.violation?.kind === like.violation?.kind) return result;
    }
    return null;
  };

  let done = 0;
  let failed = 0;
  const started = Date.now();
  try {
    while (done < runs && Date.now() < until && !stopping) {
      const schedule: Schedule = values.replay
        ? (JSON.parse(fs.readFileSync(values.replay, 'utf8')) as { schedule: Schedule }).schedule
        : generate(firstSeed + done, {
            mode,
            steps: [least, most],
            maxReplicas: Number(values.replicas),
            ...(values.exactly ? { replicas: Number(values.exactly), maxReplicas: Number(values.exactly) } : {}),
            ...(values.restarts ? { maxRestarts: Number(values.restarts) } : {}),
            without: new Set(list(values.without) as OpName[]),
          });
      const result = await runOnce(schedule);
      done += 1;
      const after = `${done} run(s), ${((Date.now() - started) / 1000).toFixed(0)} s`;
      if (!result.violation) {
        if (values.log) writeReport(values.out, schedule, result);
        console.log(`ok   seed ${schedule.seed} (${schedule.mode}, ${schedule.start.replicas} server(s), ${schedule.steps.length} steps) ${result.ms} ms`);
        continue;
      }
      failed += 1;
      console.log(`FAIL seed ${schedule.seed} after ${after}: ${result.violation.kind}: ${result.violation.detail.slice(0, 1000)}`);
      let report: { schedule: Schedule; result: RunResult } = { schedule, result };
      if (values.shorten) {
        const limit = Date.now() + 10 * 60_000;
        const short = await shorten(
          schedule,
          async (candidate) => {
            const again = await failsLike(candidate, result, schedule.mode === 'serial' ? 2 : 4);
            if (again) report = { schedule: candidate, result: again };
            return again !== null;
          },
          () => stopping || Date.now() > limit,
        );
        console.log(`shortened from ${schedule.steps.length} to ${short.steps.length} steps, from ${JSON.stringify(short.start)}:`);
        for (const step of short.steps) console.log(`  ${describeStep(step)}`);
      }
      let rate: { failed: number; of: number } | undefined;
      if (values.repeat) {
        rate = { failed: 0, of: Number(values.repeat) };
        for (let i = 0; i < rate.of; i += 1) if (await failsLike(report.schedule, result, 1)) rate.failed += 1;
        console.log(`fails the same way in ${rate.failed} of ${rate.of} runs`);
      }
      console.log(`report: ${writeReport(values.out, report.schedule, report.result, { original: schedule, rate })}`);
      if (!values['keep-going']) break;
    }
  } finally {
    await finish();
  }
  console.log(`${done} run(s), ${failed} failed, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  return failed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(2);
  },
);
