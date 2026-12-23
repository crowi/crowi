/**
 * Standalone process for `service/mfa-operator-recovery.test.ts`: a second Crowi cannot boot inside the jest
 * worker, which already owns the one global Mongoose instance. Boots the CLI runtime against the database
 * named by `MONGO_URI` and, given a user id, runs the operator recovery on it. Run through `tsx`.
 *
 * argv: `without-config` | `default`, then an optional user id.
 */
import path from 'node:path';
import Crowi from 'src/crowi';
import { disableTwoFactorByOperator, resolveTwoFactorRecoveryTarget } from 'src/service/mfa-operator-recovery';
import { TEST_SECRET_TOKEN } from './secret-token-env';

async function main(): Promise<void> {
  const [mode, userId] = process.argv.slice(2);
  if (mode !== 'without-config' && mode !== 'default') throw new Error(`unknown boot mode: ${String(mode)}`);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  const crowi = new Crowi(path.join(__dirname, '../..'), {
    ...process.env,
    SECRET_TOKEN: process.env.SECRET_TOKEN ?? TEST_SECRET_TOKEN,
    PORT: '13002',
    BASE_URL: 'http://localhost:13002',
    CLIENT_URL: 'http://localhost:13002',
  } as unknown as NodeJS.ProcessEnv);
  await crowi.initForCli({ withoutConfig: mode === 'without-config' });

  if (userId) {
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
