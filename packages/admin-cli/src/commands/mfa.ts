import path from 'node:path';
import readline from 'node:readline';
import type { Command } from 'commander';
import dotenv from 'dotenv';

/**
 * `crowi-admin mfa disable` — the operator's way back into an account locked out of two-factor authentication
 * (RFC-0019 §11.3).
 *
 *   crowi-admin mfa disable --user <username|email|id> --reason <text> [--yes] [--json]
 *
 * It removes the account's two-factor authentication and passkeys. Runs while the API is up, and boots without
 * reading Config so that it still works after `CROWI_ENCRYPTION_KEY` was lost or changed. Its authority is shell
 * access plus `MONGO_URI`; it asks for no Crowi account.
 *
 * Output is identifiers, closed codes and fixed lines. An exception is never printed: a driver message can carry
 * the connection string. `--reason` goes into the audit event and is not echoed.
 *
 * | exit | meaning |
 * | --- | --- |
 * | `0` | the account has no two-factor and no passkey now (removed, or it had none) |
 * | `1` | refused or failed |
 * | `2` | the input is invalid |
 *
 *   crowi-admin mfa purge-passkeys [--yes] [--json]
 *
 * The step before going back to a build without passkeys, with every api stopped: removes every passkey of every
 * account and every challenge. Exit 0 means none is left; 1 that it did not finish (run it again); 2 invalid input.
 *
 *   crowi-admin mfa require-off
 *
 * Stops requiring two-step verification, for when nobody can reach the admin settings. It only writes the database
 * (so it works with `CROWI_ENCRYPTION_KEY` lost): every api process has to be restarted to pick it up. Exit 0 or 1.
 */

export type MfaDisableOptions = { user?: string; reason?: string; yes?: boolean; json?: boolean };
export type MfaDisableResult = { lines: string[]; exitCode: 0 | 1 | 2 };
export type MfaDisableConfirmAnswer = 'yes' | 'declined' | 'no-tty';

/** The pieces of `@crowi/api` the command uses, loaded from the runner's installed `dist/` (or injected in tests). */
export interface MfaDisableApi {
  Crowi: new (
    rootDir: string,
    env: NodeJS.ProcessEnv,
  ) => {
    initForCli(options?: { withoutConfig?: boolean }): Promise<void>;
    teardownForCli(): Promise<void>;
  };
  resolveTwoFactorRecoveryTarget(crowi: unknown, input: { identifier: string }): Promise<unknown>;
  disableTwoFactorByOperator(crowi: unknown, input: { userId: string; reason: string }): Promise<unknown>;
  /** Best effort, after the reset removed passkeys. */
  trySendOperatorPasskeyNotice?(crowi: unknown, input: { to: string; lang: string | null; removedCount: number }): Promise<'sent' | 'unavailable'>;
}

export interface MfaPurgeApi {
  Crowi: MfaDisableApi['Crowi'];
  purgePasskeysWhileStopped(crowi: unknown): Promise<{ affectedAccounts: number; remainingPasskeys: number; remainingChallenges: number }>;
}

export interface MfaRequireOffApi {
  Crowi: MfaDisableApi['Crowi'];
  turnOffTwoFactorRequirement(crowi: unknown): Promise<void>;
}

export interface MfaRequireOffDeps {
  loadApi(): MfaRequireOffApi | null;
  cwd(): string;
  env: NodeJS.ProcessEnv;
}

export interface MfaDisableDeps {
  loadApi(): MfaDisableApi | null;
  cwd(): string;
  env: NodeJS.ProcessEnv;
  confirm(text: string): Promise<MfaDisableConfirmAnswer>;
}

export type MfaDisableStatus = 'registered' | 'active' | 'suspended' | 'deleted' | 'invited' | 'unknown';

type MfaDisableAccount = { userId: string; username: string; email: string; name: string; status: MfaDisableStatus };

export type MfaDisableJson =
  | ({ outcome: 'reset' } & MfaDisableAccount & {
        changed: true;
        auditRecorded: boolean;
        linkedProviders: string[] | null;
        passkeysRemoved?: number;
        passkeyNotice?: 'sent' | 'unavailable';
      })
  | ({ outcome: 'no-two-factor' } & MfaDisableAccount & { changed: false })
  | { outcome: 'refused'; code: 'USER_NOT_FOUND' | 'CONFIRMATION_DECLINED' }
  | { outcome: 'invalid'; code: 'IDENTIFIER_INVALID' | 'REASON_INVALID' }
  | { outcome: 'failed'; code: 'INIT_FAILED' | 'RUN_FAILED' };

type ResolveResult =
  | { ok: true; target: MfaDisableAccount & { twoFactorEnabled: boolean; passkeyCount?: number; lang?: string | null } }
  | { ok: false; reason: 'invalid-identifier' | 'user-not-found' };
type DisableResult =
  | { ok: true; changed: true; auditRecorded: boolean; linkedProviders: string[] | null; passkeysRemoved?: number }
  | { ok: true; changed: false }
  | { ok: false; reason: 'user-not-found' | 'invalid-reason' };

const REASON_MAX_LENGTH = 500;
const PREFIX = 'crowi-admin: mfa disable';
const INIT_FAILED_LINES = [
  `${PREFIX}: failed to initialise Crowi.`,
  'crowi-admin: check that SECRET_TOKEN and MONGO_URI are set to the values the api uses, that MongoDB is reachable from here, and that CROWI_ENCRYPTION_KEY is either empty or a valid key.',
];

/** Names are user-controlled: a newline or escape sequence in one must not rewrite what the operator confirms. */
const printable = (value: string): string => value.replace(/\p{Cc}/gu, '?');

const describe = ({ userId, username, email }: MfaDisableAccount): string => `${userId} (${printable(username)} ${printable(email)})`;

function linkedProviderLines(providers: string[] | null): string[] {
  if (providers === null) return ['linked sign-in accounts: could not be read.'];
  if (providers.length === 0) return [];
  return [`linked sign-in accounts still work: ${providers.map(printable).join(', ')}. Unlink any the owner does not recognize (admin > Users).`];
}

const confirmationText = (target: MfaDisableAccount, factors: { twoFactorEnabled: boolean; passkeys: number }): string =>
  [
    `account: id=${target.userId} username=${printable(target.username)} email=${printable(target.email)} name=${printable(target.name)} status=${target.status}`,
    `two-factor: ${factors.twoFactorEnabled ? 'enabled' : 'not enabled'}`,
    ...(factors.passkeys > 0 ? [`passkeys: ${factors.passkeys} (all are removed)`] : []),
    "The removal ends all of this account's web sessions, personal access tokens and OAuth tokens.",
    'Open realtime connections close within 15 seconds. The password stays as it is.',
    `Remove ${removalTarget(factors)} from this account? [y/N] `,
  ].join('\n');

const removalTarget = ({ twoFactorEnabled, passkeys }: { twoFactorEnabled: boolean; passkeys: number }): string => {
  if (passkeys === 0) return 'two-factor authentication';
  return twoFactorEnabled ? 'two-factor authentication and passkeys' : 'passkeys';
};

/**
 * Run one `mfa disable` invocation end to end. Pure with respect to the process (no `process.exit`, no console):
 * the caller prints and exits.
 */
export async function runMfaDisable(options: MfaDisableOptions, deps: MfaDisableDeps): Promise<MfaDisableResult> {
  const finish = (exitCode: MfaDisableResult['exitCode'], json: MfaDisableJson, ...lines: string[]): MfaDisableResult => ({
    lines: options.json ? [JSON.stringify(json)] : lines,
    exitCode,
  });
  const invalidInput = (code: 'IDENTIFIER_INVALID' | 'REASON_INVALID') =>
    finish(2, { outcome: 'invalid', code }, `${PREFIX}: invalid input (${code === 'REASON_INVALID' ? '--reason' : '--user'})`);
  const notFound = () => finish(1, { outcome: 'refused', code: 'USER_NOT_FOUND' }, `${PREFIX}: no user matches "${printable(options.user ?? '')}"`);
  const initFailed = (...lines: string[]) => finish(1, { outcome: 'failed', code: 'INIT_FAILED' }, ...lines);
  const noTwoFactor = (account: MfaDisableAccount) =>
    finish(0, { outcome: 'no-two-factor', ...account, changed: false }, `two-factor is not enabled for ${describe(account)}; nothing was changed.`);

  const reason = options.reason ?? '';
  const identifier = options.user ?? '';
  if (reason.trim() === '' || reason.length > REASON_MAX_LENGTH) return invalidInput('REASON_INVALID');
  if (identifier.trim() === '') return invalidInput('IDENTIFIER_INVALID');

  let api: MfaDisableApi | null;
  try {
    api = deps.loadApi();
  } catch {
    return initFailed(...INIT_FAILED_LINES);
  }
  if (!api) return initFailed('crowi-admin: could not locate @crowi/api. Run from a directory that has @crowi/api installed (e.g. the runner package).');

  let crowi: InstanceType<MfaDisableApi['Crowi']> | undefined;
  try {
    crowi = new api.Crowi(deps.cwd(), deps.env);
    await crowi.initForCli({ withoutConfig: true });
  } catch {
    await crowi?.teardownForCli().catch(() => undefined);
    return initFailed(...INIT_FAILED_LINES);
  }

  try {
    const resolved = (await api.resolveTwoFactorRecoveryTarget(crowi, { identifier })) as ResolveResult;
    if (!resolved.ok) return resolved.reason === 'invalid-identifier' ? invalidInput('IDENTIFIER_INVALID') : notFound();
    const { userId, username, email, name, status, lang = null, twoFactorEnabled, passkeyCount = 0 } = resolved.target;
    const account: MfaDisableAccount = { userId, username, email, name, status };
    if (!twoFactorEnabled && passkeyCount === 0) return noTwoFactor(account);

    if (options.yes !== true) {
      const answer = await deps.confirm(confirmationText(account, { twoFactorEnabled, passkeys: passkeyCount }));
      if (answer !== 'yes') {
        return finish(
          1,
          { outcome: 'refused', code: 'CONFIRMATION_DECLINED' },
          'cancelled; nothing was changed.',
          ...(answer === 'no-tty' ? ['stdin is not a terminal; pass --yes to proceed without the prompt.'] : []),
        );
      }
    }

    const result = (await api.disableTwoFactorByOperator(crowi, { userId, reason })) as DisableResult;
    if (!result.ok) return result.reason === 'invalid-reason' ? invalidInput('REASON_INVALID') : notFound();
    if (!result.changed) return noTwoFactor(account);
    const removed = result.passkeysRemoved ?? 0;
    // The reset has already happened; a notice that cannot be sent leaves the exit code as it is.
    const notice =
      removed > 0
        ? ((await api.trySendOperatorPasskeyNotice?.(crowi, { to: email, lang, removedCount: removed }).catch(() => 'unavailable' as const)) ?? 'unavailable')
        : undefined;
    return finish(
      0,
      {
        outcome: 'reset',
        ...account,
        changed: true,
        auditRecorded: result.auditRecorded,
        linkedProviders: result.linkedProviders,
        ...(removed > 0 ? { passkeysRemoved: removed, passkeyNotice: notice } : {}),
      },
      `two-factor removed for ${describe(account)}`,
      ...(removed > 0 ? [`passkeys removed: ${removed}`, `passkey notice: ${notice}`] : []),
      `audit: ${result.auditRecorded ? 'recorded' : 'not recorded'}`,
      ...linkedProviderLines(result.linkedProviders),
    );
  } catch (err) {
    if (err instanceof RangeError) return invalidInput('REASON_INVALID');
    return finish(1, { outcome: 'failed', code: 'RUN_FAILED' }, `${PREFIX} failed.`);
  } finally {
    await crowi.teardownForCli().catch(() => undefined);
  }
}

export type MfaPurgeOptions = { yes?: boolean; json?: boolean };
export interface MfaPurgeDeps {
  loadApi(): MfaPurgeApi | null;
  cwd(): string;
  env: NodeJS.ProcessEnv;
  confirm(text: string): Promise<MfaDisableConfirmAnswer>;
}

export type MfaPurgeJson = { outcome: 'purged' | 'failed'; affectedAccounts: number; remainingPasskeys: number | null; remainingChallenges: number | null };

const PURGE_PREFIX = 'crowi-admin: mfa purge-passkeys';
const PURGE_CONFIRMATION = [
  'This removes every passkey of every account and signs those accounts out. Stop every api before running it.',
  'First check that their owners can still sign in: a password, two-factor codes, mail for a password reset, or an external provider.',
  'Remove all passkeys? [y/N] ',
].join('\n');

export async function runMfaPurgePasskeys(options: MfaPurgeOptions, deps: MfaPurgeDeps): Promise<MfaDisableResult> {
  const finish = (exitCode: MfaDisableResult['exitCode'], json: MfaPurgeJson, ...lines: string[]): MfaDisableResult => ({
    lines: options.json ? [JSON.stringify(json)] : lines,
    exitCode,
  });
  const failed = (...lines: string[]) => finish(1, { outcome: 'failed', affectedAccounts: 0, remainingPasskeys: null, remainingChallenges: null }, ...lines);

  if (options.yes !== true) {
    const answer = await deps.confirm(PURGE_CONFIRMATION);
    if (answer !== 'yes') {
      return failed('cancelled; nothing was changed.', ...(answer === 'no-tty' ? ['stdin is not a terminal; pass --yes to proceed without the prompt.'] : []));
    }
  }

  let api: MfaPurgeApi | null;
  try {
    api = deps.loadApi();
  } catch {
    return failed(...INIT_FAILED_LINES);
  }
  if (!api) return failed('crowi-admin: could not locate @crowi/api. Run from a directory that has @crowi/api installed (e.g. the runner package).');

  let crowi: InstanceType<MfaPurgeApi['Crowi']> | undefined;
  try {
    crowi = new api.Crowi(deps.cwd(), deps.env);
    await crowi.initForCli({ withoutConfig: true });
  } catch {
    await crowi?.teardownForCli().catch(() => undefined);
    return failed(...INIT_FAILED_LINES);
  }

  try {
    const result = await api.purgePasskeysWhileStopped(crowi);
    const done = result.remainingPasskeys === 0 && result.remainingChallenges === 0;
    return finish(
      done ? 0 : 1,
      { outcome: done ? 'purged' : 'failed', ...result },
      `accounts changed: ${result.affectedAccounts}`,
      `passkeys remaining: ${result.remainingPasskeys}`,
      `challenges remaining: ${result.remainingChallenges}`,
      done ? 'Every passkey was removed.' : `${PURGE_PREFIX} did not finish; make sure every api is stopped and run it again before starting an older build.`,
    );
  } catch {
    return failed(`${PURGE_PREFIX} failed. Run it again before starting an older build.`);
  } finally {
    await crowi.teardownForCli().catch(() => undefined);
  }
}

const REQUIRE_OFF_PREFIX = 'crowi-admin: mfa require-off';
const REQUIRE_OFF_DONE = [`${REQUIRE_OFF_PREFIX}: two-step verification is no longer required.`, 'Restart every api process so that it takes effect.'];

export async function runMfaRequireOff(deps: MfaRequireOffDeps): Promise<MfaDisableResult> {
  const failed: MfaDisableResult = { exitCode: 1, lines: [`${REQUIRE_OFF_PREFIX} failed.`] };
  let crowi: InstanceType<MfaRequireOffApi['Crowi']> | undefined;
  try {
    const api = deps.loadApi();
    if (!api) return failed;
    crowi = new api.Crowi(deps.cwd(), deps.env);
    await crowi.initForCli({ withoutConfig: true });
    await api.turnOffTwoFactorRequirement(crowi);
    return { exitCode: 0, lines: REQUIRE_OFF_DONE };
  } catch {
    return failed;
  } finally {
    await crowi?.teardownForCli().catch(() => undefined);
  }
}

/** Load the api's compiled modules without triggering its `app.ts` boot, the way the sibling commands do. */
function loadApi(): (MfaDisableApi & MfaPurgeApi & MfaRequireOffApi) | null {
  let apiPkgPath: string;
  try {
    apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [process.cwd(), __dirname] });
  } catch {
    return null;
  }
  const distDir = path.join(path.dirname(apiPkgPath), 'dist');
  const crowiModule = require(path.join(distDir, 'crowi')) as { default: MfaDisableApi['Crowi'] };
  const recovery = require(path.join(distDir, 'service', 'mfa-operator-recovery')) as Pick<
    MfaDisableApi & MfaPurgeApi,
    'resolveTwoFactorRecoveryTarget' | 'disableTwoFactorByOperator' | 'trySendOperatorPasskeyNotice' | 'purgePasskeysWhileStopped'
  >;
  const requirement = require(path.join(distDir, 'service', 'two-factor-requirement')) as Pick<MfaRequireOffApi, 'turnOffTwoFactorRequirement'>;
  return {
    Crowi: crowiModule.default,
    turnOffTwoFactorRequirement: requirement.turnOffTwoFactorRequirement,
    resolveTwoFactorRecoveryTarget: recovery.resolveTwoFactorRecoveryTarget,
    disableTwoFactorByOperator: recovery.disableTwoFactorByOperator,
    trySendOperatorPasskeyNotice: recovery.trySendOperatorPasskeyNotice,
    purgePasskeysWhileStopped: recovery.purgePasskeysWhileStopped,
  };
}

/** The prompt goes to stderr so that stdout holds only the result. */
async function confirmOnTty(text: string): Promise<MfaDisableConfirmAnswer> {
  if (!process.stdin.isTTY) {
    process.stderr.write(`${text}\n`);
    return 'no-tty';
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    // EOF and Ctrl-C close the interface without an answer.
    rl.once('close', () => resolve('declined'));
    rl.once('SIGINT', () => rl.close());
    rl.question(text, (answer) => {
      resolve(/^y(es)?$/i.test(answer.trim()) ? 'yes' : 'declined');
      rl.close();
    });
  });
}

export function registerMfa(program: Command): void {
  const command = program.command('mfa').description('Operator actions on two-factor authentication and passkeys.');

  command
    .command('disable')
    .description("Remove one account's two-factor authentication and passkeys and end its sessions and API credentials. The API can stay up.")
    .requiredOption('--user <identifier>', 'The account: user id, email or username.')
    .requiredOption('--reason <text>', 'Why, 1 to 500 characters. Stored in the security event; do not put secrets in it.')
    .option('--yes', 'Skip the confirmation prompt.', false)
    .option('--json', 'Print the result as one line of JSON.', false)
    .action(async (options: MfaDisableOptions) => {
      // Load .env so MONGO_URI / SECRET_TOKEN reach Crowi the same way `app.ts` does. Silent without one.
      dotenv.config();
      const result = await runMfaDisable(options, { loadApi, cwd: () => process.cwd(), env: process.env, confirm: confirmOnTty });
      for (const line of result.lines) (options.json || result.exitCode === 0 ? console.log : console.error)(line);
      process.exit(result.exitCode);
    });

  command
    .command('require-off')
    .description('Stop requiring two-step verification. Restart every API process afterwards.')
    .action(async () => {
      dotenv.config();
      const result = await runMfaRequireOff({ loadApi, cwd: () => process.cwd(), env: process.env });
      for (const line of result.lines) (result.exitCode === 0 ? console.log : console.error)(line);
      process.exit(result.exitCode);
    });

  command
    .command('purge-passkeys')
    .description('Remove every passkey and challenge before going back to a build without passkeys. Stop every API first.')
    .option('--yes', 'Skip the confirmation prompt.', false)
    .option('--json', 'Print the result as one line of JSON.', false)
    .exitOverride((error) => process.exit(error.code === 'commander.helpDisplayed' ? 0 : 2))
    .action(async (options: MfaPurgeOptions) => {
      dotenv.config();
      const result = await runMfaPurgePasskeys(options, { loadApi, cwd: () => process.cwd(), env: process.env, confirm: confirmOnTty });
      for (const line of result.lines) (options.json || result.exitCode === 0 ? console.log : console.error)(line);
      process.exit(result.exitCode);
    });
}
