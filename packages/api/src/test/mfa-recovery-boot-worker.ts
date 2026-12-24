/**
 * Standalone process for `service/mfa-operator-recovery.test.ts`: a second Crowi cannot boot inside the jest
 * worker, which already owns the one global Mongoose instance. Boots the CLI runtime against the database
 * named by `MONGO_URI` and, given a user id, runs the operator recovery on it. Run through `tsx`.
 *
 * argv: `without-config` | `default`, then an optional user id, `purge`, or `notice`. `notice` boots without
 * Config from an empty directory, as the CLI runs from a runner's, and mails the passkey notice to a capturing sender.
 */
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Crowi from 'src/crowi';
import {
  disableTwoFactorByOperator,
  purgePasskeysWhileStopped,
  resolveTwoFactorRecoveryTarget,
  trySendOperatorPasskeyNotice,
} from 'src/service/mfa-operator-recovery';
import { TEST_SECRET_TOKEN } from './secret-token-env';

async function main(): Promise<void> {
  const [mode, userId] = process.argv.slice(2);
  if (mode !== 'without-config' && mode !== 'default') throw new Error(`unknown boot mode: ${String(mode)}`);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  const notice = userId === 'notice';
  const rootDir = notice ? mkdtempSync(path.join(os.tmpdir(), 'crowi-runner-')) : path.join(__dirname, '../..');
  const crowi = new Crowi(rootDir, {
    ...process.env,
    SECRET_TOKEN: process.env.SECRET_TOKEN ?? TEST_SECRET_TOKEN,
    PORT: '13002',
    BASE_URL: 'http://localhost:13002',
    CLIENT_URL: 'http://localhost:13002',
  } as unknown as NodeJS.ProcessEnv);
  await crowi.initForCli({ withoutConfig: notice || mode === 'without-config' });

  if (notice) {
    const sent: { html?: string }[] = [];
    // The mail driver is the plugin's concern; what is under test is finding the templates.
    crowi.setupPlugins = async () => {
      crowi.pluginManager = { isMailReady: () => true } as unknown as Crowi['pluginManager'];
      crowi.getPlugins = () => ({ active: { mail: { send: async (message: { html?: string }) => void sent.push(message) } } }) as never;
    };
    const outcome = await trySendOperatorPasskeyNotice(crowi, { to: 'owner@example.com', lang: 'ja', removedCount: 2 });
    process.stdout.write(`${JSON.stringify({ outcome, html: sent[0]?.html })}\n`);
  } else if (userId === 'purge') {
    process.stdout.write(`${JSON.stringify({ purged: await purgePasskeysWhileStopped(crowi) })}\n`);
  } else if (userId) {
    const resolved = await resolveTwoFactorRecoveryTarget(crowi, { identifier: userId });
    const result = await disableTwoFactorByOperator(crowi, { userId, reason: 'ac-6' });
    process.stdout.write(`${JSON.stringify({ resolved, result })}\n`);
  }
  await crowi.teardownForCli();
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
