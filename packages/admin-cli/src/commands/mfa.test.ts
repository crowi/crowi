import { createProgram } from '../cli';
import { type MfaDisableApi, type MfaDisableDeps, type MfaDisableOptions, runMfaDisable } from './mfa';

const USER_ID = '0123456789abcdef01234567';
const REASON = 'reason-sentinel';
const SECRET = 'secret-sentinel';
const ACCOUNT = { userId: USER_ID, username: 'first.last', email: 'first@example.com', name: 'First Last', status: 'suspended' as const };
const DRIVER_MESSAGE = 'Cannot connect to Database Server: ECONNREFUSED 10.0.0.1:27017';
const INIT_LINES = [
  'crowi-admin: mfa disable: failed to initialise Crowi.',
  'crowi-admin: check that SECRET_TOKEN and MONGO_URI are set to the values the api uses, that MongoDB is reachable from here, and that CROWI_ENCRYPTION_KEY is either empty or a valid key.',
];

const found = (twoFactorEnabled: boolean) => ({ ok: true, target: { ...ACCOUNT, twoFactorEnabled, secretEncrypted: SECRET } });

interface Fake {
  resolved?: unknown;
  applied?: unknown;
  construct?: Error;
  init?: Error;
  run?: Error;
}

function fakeApi({ resolved = found(true), applied = { ok: true, changed: true, auditRecorded: true, linkedProviders: [] }, construct, init, run }: Fake = {}) {
  const initForCli = jest.fn(async (_options?: { withoutConfig?: boolean }) => {
    if (init) throw init;
  });
  const teardown = jest.fn(async () => undefined);
  const resolve = jest.fn(async (_crowi: unknown, _input: unknown) => resolved);
  const disable = jest.fn(async (_crowi: unknown, _input: unknown) => {
    if (run) throw run;
    return applied;
  });
  const api: MfaDisableApi = {
    Crowi: class {
      constructor() {
        if (construct) throw construct;
      }
      initForCli = initForCli;
      teardownForCli = teardown;
    },
    resolveTwoFactorRecoveryTarget: resolve,
    disableTwoFactorByOperator: disable,
  };
  return { api, initForCli, teardown, resolve, disable };
}

function depsOf(api: MfaDisableApi | null, answer: 'yes' | 'declined' | 'no-tty' = 'yes') {
  return { loadApi: jest.fn(() => api), cwd: () => '/runner', env: {}, confirm: jest.fn(async (_text: string) => answer) } satisfies MfaDisableDeps;
}

const run = (deps: MfaDisableDeps, options: MfaDisableOptions = {}) => runMfaDisable({ user: 'first.last', reason: REASON, ...options }, deps);

describe('crowi-admin mfa disable', () => {
  it('is registered with --user and --reason required', async () => {
    const mfa = createProgram().commands.find((command) => command.name() === 'mfa');
    const disable = mfa?.commands.find((command) => command.name() === 'disable');
    expect(disable?.options.map((option) => [option.long, option.mandatory])).toEqual([
      ['--user', true],
      ['--reason', true],
      ['--yes', false],
      ['--json', false],
    ]);

    for (const args of [
      ['--user', 'a', '--json'],
      ['--reason', 'r', '--json'],
    ]) {
      const program = createProgram();
      const command = program.commands.find((c) => c.name() === 'mfa')!.commands[0];
      const stdout = jest.fn();
      command.exitOverride().configureOutput({ writeOut: stdout, writeErr: () => undefined });
      await expect(program.parseAsync(['mfa', 'disable', ...args], { from: 'user' })).rejects.toMatchObject({ exitCode: 1 });
      expect(stdout).not.toHaveBeenCalled();
    }
  });

  it.each([
    [{ user: '  ' }, '--user', 'IDENTIFIER_INVALID'],
    [{ reason: ' ' }, '--reason', 'REASON_INVALID'],
    [{ reason: 'x'.repeat(501) }, '--reason', 'REASON_INVALID'],
  ])('rejects %j before loading the api', async (options, flag, code) => {
    const deps = depsOf(fakeApi().api);

    expect(await run(deps, options)).toEqual({ exitCode: 2, lines: [`crowi-admin: mfa disable: invalid input (${flag})`] });
    expect(await run(deps, { ...options, json: true })).toEqual({ exitCode: 2, lines: [JSON.stringify({ outcome: 'invalid', code })] });
    expect(deps.loadApi).not.toHaveBeenCalled();
  });

  it('shows the account, confirms, and resets with the user id and reason only', async () => {
    const { api, initForCli, teardown, disable } = fakeApi();
    const deps = depsOf(api);

    const result = await run(deps);

    expect(result).toEqual({ exitCode: 0, lines: [`two-factor removed for ${USER_ID} (first.last first@example.com)`, 'audit: recorded'] });
    const prompt = deps.confirm.mock.calls[0][0];
    for (const fact of [USER_ID, 'first.last', 'first@example.com', 'First Last', 'suspended', 'two-factor: enabled', '[y/N]']) expect(prompt).toContain(fact);
    expect(initForCli).toHaveBeenCalledWith({ withoutConfig: true });
    expect(disable.mock.calls.map((call) => call[1])).toEqual([{ userId: USER_ID, reason: REASON }]);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(`${prompt}${result.lines.join()}`).not.toMatch(/sentinel/);
  });

  it('keeps control characters in a name out of the prompt', async () => {
    const { api } = fakeApi({ resolved: { ok: true, target: { ...ACCOUNT, name: 'a\ntwo-factor: \u001b[2J', twoFactorEnabled: true } } });
    const deps = depsOf(api, 'declined');

    await run(deps);

    expect(deps.confirm.mock.calls[0][0]).toContain('name=a?two-factor: ?[2J');
  });

  it.each([
    ['declined', ['cancelled; nothing was changed.']],
    ['no-tty', ['cancelled; nothing was changed.', 'stdin is not a terminal; pass --yes to proceed without the prompt.']],
  ] as const)('writes nothing when the confirmation is %s, --json included', async (answer, lines) => {
    const { api, disable, teardown } = fakeApi();

    expect(await run(depsOf(api, answer))).toEqual({ exitCode: 1, lines });
    const deps = depsOf(api, answer);
    expect(await run(deps, { json: true })).toEqual({ exitCode: 1, lines: ['{"outcome":"refused","code":"CONFIRMATION_DECLINED"}'] });
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(disable).not.toHaveBeenCalled();
    expect(teardown).toHaveBeenCalledTimes(2);
  });

  it('does not ask with --yes', async () => {
    const deps = depsOf(fakeApi().api, 'declined');

    expect((await run(deps, { yes: true })).exitCode).toBe(0);
    expect(deps.confirm).not.toHaveBeenCalled();
  });

  it('neither asks nor writes when two-factor is not enabled', async () => {
    const { api, disable } = fakeApi({ resolved: found(false) });
    const deps = depsOf(api);

    expect(await run(deps)).toEqual({ exitCode: 0, lines: [`two-factor is not enabled for ${USER_ID} (first.last first@example.com); nothing was changed.`] });
    const json = await run(deps, { json: true });
    expect(json.lines).toHaveLength(1);
    expect(JSON.parse(json.lines[0])).toEqual({ outcome: 'no-two-factor', ...ACCOUNT, changed: false });
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
  });

  it.each<[string, string[] | null, string | null]>([
    ['linked', ['github', 'google'], 'linked sign-in accounts still work: github, google. Unlink any the owner does not recognize (admin > Users).'],
    ['none', [], null],
    ['unreadable', null, 'linked sign-in accounts: could not be read.'],
  ])('reports the linked sign-in accounts: %s', async (_label, linkedProviders, line) => {
    const deps = depsOf(fakeApi({ applied: { ok: true, changed: true, auditRecorded: true, linkedProviders } }).api);

    const human = await run(deps);
    expect(human.exitCode).toBe(0);
    expect(human.lines.filter((l) => l.startsWith('linked sign-in accounts'))).toEqual(line ? [line] : []);
    expect(JSON.parse((await run(deps, { json: true })).lines[0])).toMatchObject({ linkedProviders });
  });

  it.each([true, false])('reports the reset with auditRecorded %s', async (auditRecorded) => {
    const deps = depsOf(fakeApi({ applied: { ok: true, changed: true, auditRecorded, linkedProviders: [] } }).api);

    const human = await run(deps);
    const json = await run(deps, { json: true });

    expect(human.exitCode).toBe(0);
    expect(human.lines).toContain(auditRecorded ? 'audit: recorded' : 'audit: not recorded');
    expect(json.exitCode).toBe(0);
    expect(json.lines).toHaveLength(1);
    expect(JSON.parse(json.lines[0])).toEqual({ outcome: 'reset', ...ACCOUNT, changed: true, auditRecorded, linkedProviders: [] });
    expect(json.lines[0]).not.toMatch(/sentinel/);
  });

  const notFound = 'crowi-admin: mfa disable: no user matches "first.last"';
  it.each<[string, Fake, 0 | 1 | 2, Record<string, unknown>, string]>([
    ['unknown user', { resolved: { ok: false, reason: 'user-not-found' } }, 1, { outcome: 'refused', code: 'USER_NOT_FOUND' }, notFound],
    ['user deleted after confirming', { applied: { ok: false, reason: 'user-not-found' } }, 1, { outcome: 'refused', code: 'USER_NOT_FOUND' }, notFound],
    [
      'invalid identifier',
      { resolved: { ok: false, reason: 'invalid-identifier' } },
      2,
      { outcome: 'invalid', code: 'IDENTIFIER_INVALID' },
      'crowi-admin: mfa disable: invalid input (--user)',
    ],
    [
      'invalid reason',
      { applied: { ok: false, reason: 'invalid-reason' } },
      2,
      { outcome: 'invalid', code: 'REASON_INVALID' },
      'crowi-admin: mfa disable: invalid input (--reason)',
    ],
    ['RangeError', { run: new RangeError(SECRET) }, 2, { outcome: 'invalid', code: 'REASON_INVALID' }, 'crowi-admin: mfa disable: invalid input (--reason)'],
    [
      'disabled after confirming',
      { applied: { ok: true, changed: false } },
      0,
      { outcome: 'no-two-factor', ...ACCOUNT, changed: false },
      `two-factor is not enabled for ${USER_ID} (first.last first@example.com); nothing was changed.`,
    ],
    ['unexpected error', { run: new Error(DRIVER_MESSAGE) }, 1, { outcome: 'failed', code: 'RUN_FAILED' }, 'crowi-admin: mfa disable failed.'],
  ])('%s', async (_name, fake, exitCode, json, line) => {
    const { api, teardown } = fakeApi(fake);

    expect(await run(depsOf(api))).toEqual({ exitCode, lines: [line] });
    expect(await run(depsOf(api), { json: true })).toEqual({ exitCode, lines: [JSON.stringify(json)] });
    expect(teardown).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Fake, number]>([
    ['the constructor', { construct: new Error(`Invalid environment variable(s) — boot aborted: ${DRIVER_MESSAGE}`) }, 0],
    ['initForCli', { init: new Error(DRIVER_MESSAGE) }, 2],
  ])('prints only fixed lines when %s throws', async (_name, fake, teardowns) => {
    const { api, teardown } = fakeApi(fake);

    expect(await run(depsOf(api))).toEqual({ exitCode: 1, lines: INIT_LINES });
    expect(await run(depsOf(api), { json: true })).toEqual({ exitCode: 1, lines: ['{"outcome":"failed","code":"INIT_FAILED"}'] });
    expect(teardown).toHaveBeenCalledTimes(teardowns);
  });

  it('reports an api that cannot be located', async () => {
    const human = await run(depsOf(null));

    expect(human.exitCode).toBe(1);
    expect(human.lines).toEqual([expect.stringContaining('could not locate @crowi/api')]);
    expect(await run(depsOf(null), { json: true })).toEqual({ exitCode: 1, lines: ['{"outcome":"failed","code":"INIT_FAILED"}'] });
  });
});
