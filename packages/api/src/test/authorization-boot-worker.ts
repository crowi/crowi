/**
 * Standalone process for `crowi/boot-steps.test.ts`. The jest worker already owns the one global Mongoose
 * instance, so a second Crowi cannot boot inside it; this script boots a real `Crowi` in a genuinely
 * separate OS process against the database named by `MONGO_URI` and prints one JSON line describing what
 * it did and what it found. Run through `tsx` (see `spawnBootWorker` in the test).
 *
 * `CROWI_BOOT_WORKER_MODE`:
 * - `cli`: `initForCli()` exactly as `@crowi/admin-cli` runs it, then report the collections that exist.
 * - `server`: the server's boot steps up to and including `accessPolicyBootstrap` (everything that needs no
 *   Redis, plugin or mail service), in the order `resolveBootOrder` derives from `ALL_BOOT_STEPS`.
 */
import path from 'node:path';
import mongoose from 'mongoose';
import Crowi from 'src/crowi';
import { ALL_BOOT_STEPS, resolveBootOrder } from 'src/crowi/boot-steps';
import { getCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { TEST_SECRET_TOKEN } from './secret-token-env';

const SERVER_SLICE_SKIP: ReadonlySet<string> = new Set(['redis', 'artifactPolicy', 'seedOAuthClients', 'renderer', 'plugins', 'mailer', 'lru']);

async function main(): Promise<void> {
  const mode = process.env.CROWI_BOOT_WORKER_MODE;
  if (mode !== 'cli' && mode !== 'server') throw new Error(`unknown CROWI_BOOT_WORKER_MODE: ${String(mode)}`);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  const crowi = new Crowi(path.join(__dirname, '../..'), {
    ...process.env,
    SECRET_TOKEN: process.env.SECRET_TOKEN ?? TEST_SECRET_TOKEN,
    PORT: '13002',
    BASE_URL: 'http://localhost:13002',
    CLIENT_URL: 'http://localhost:13002',
  } as unknown as NodeJS.ProcessEnv);

  const executed: string[] = [];
  if (mode === 'cli') {
    await crowi.initForCli();
  } else {
    for (const step of resolveBootOrder(ALL_BOOT_STEPS, { skip: SERVER_SLICE_SKIP })) {
      await step.run(crowi, { mode: 'server' });
      executed.push(step.name);
    }
  }

  const db = mongoose.connection.db;
  if (!db) throw new Error('no database after boot');
  const collections = (await db.listCollections().toArray()).map((c) => c.name);
  const everyone = await db.collection('roles').findOne({ normalizedName: 'everyone' });
  const root = await db.collection('pageaccesspolicies').findOne({ scopeKey: 'root' });
  process.stdout.write(
    `${JSON.stringify({
      mode,
      executed,
      collections,
      everyoneId: everyone?._id.toHexString() ?? null,
      rootId: root?._id.toHexString() ?? null,
      authority: getCutoverSnapshot(crowi).mode,
    })}\n`,
  );
  await crowi.teardownForCli();
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
