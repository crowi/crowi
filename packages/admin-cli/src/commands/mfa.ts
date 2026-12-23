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
 * Runs while the API is up, and boots without reading Config so that it still works after `CROWI_ENCRYPTION_KEY`
 * was lost or changed. Its authority is shell access plus `MONGO_URI`; it asks for no Crowi account.
 *
 * Output is identifiers, closed codes and fixed lines. An exception is never printed: a driver message can carry
 * the connection string. `--reason` goes into the audit event and is not echoed.
 *
 * | exit | meaning |
 * | --- | --- |
 * | `0` | the account has no two-factor now (removed, or it had none) |
 * | `1` | refused or failed |
 * | `2` | the input is invalid |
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
  | ({ outcome: 'reset' } & MfaDisableAccount & { changed: true; auditRecorded: boolean; linkedProviders: string[] | null })
  | ({ outcome: 'no-two-factor' } & MfaDisableAccount & { changed: false })
  | { outcome: 'refused'; code: 'USER_NOT_FOUND' | 'CONFIRMATION_DECLINED' }
  | { outcome: 'invalid'; code: 'IDENTIFIER_INVALID' | 'REASON_INVALID' }
  | { outcome: 'failed'; code: 'INIT_FAILED' | 'RUN_FAILED' };

type ResolveResult = { ok: true; target: MfaDisableAccount & { twoFactorEnabled: boolean } } | { ok: false; reason: 'invalid-identifier' | 'user-not-found' };
type DisableResult =
  | { ok: true; changed: true; auditRecorded: boolean; linkedProviders: string[] | null }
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

const confirmationText = (target: MfaDisableAccount): string =>
  [
    `account: id=${target.userId} username=${printable(target.username)} email=${printable(target.email)} name=${printable(target.name)} status=${target.status}`,
    'two-factor: enabled',
    "Removing it ends all of this account's web sessions, personal access tokens and OAuth tokens.",
    'Open realtime connections close within 15 seconds. The password stays as it is.',
    'Remove two-factor authentication from this account? [y/N] ',
  ].join('\n');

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
    const { userId, username, email, name, status, twoFactorEnabled } = resolved.target;
    const account: MfaDisableAccount = { userId, username, email, name, status };
    if (!twoFactorEnabled) return noTwoFactor(account);

    if (options.yes !== true) {
      const answer = await deps.confirm(confirmationText(account));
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
    return finish(
      0,
      { outcome: 'reset', ...account, changed: true, auditRecorded: result.auditRecorded, linkedProviders: result.linkedProviders },
      `two-factor removed for ${describe(account)}`,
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

/** Load the api's compiled modules without triggering its `app.ts` boot, the way the sibling commands do. */
function loadApi(): MfaDisableApi | null {
  let apiPkgPath: string;
  try {
    apiPkgPath = require.resolve('@crowi/api/package.json', { paths: [process.cwd(), __dirname] });
  } catch {
    return null;
  }
  const distDir = path.join(path.dirname(apiPkgPath), 'dist');
  const crowiModule = require(path.join(distDir, 'crowi')) as { default: MfaDisableApi['Crowi'] };
  const recovery = require(path.join(distDir, 'service', 'mfa-operator-recovery')) as Pick<
    MfaDisableApi,
    'resolveTwoFactorRecoveryTarget' | 'disableTwoFactorByOperator'
  >;
  return {
    Crowi: crowiModule.default,
    resolveTwoFactorRecoveryTarget: recovery.resolveTwoFactorRecoveryTarget,
    disableTwoFactorByOperator: recovery.disableTwoFactorByOperator,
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
  const command = program.command('mfa').description("Operator actions on an account's two-factor authentication.");

  command
    .command('disable')
    .description("Remove one account's two-factor authentication and end its sessions and API credentials. The API can stay up.")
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
}
