/**
 * The command around the core: what it asks before anything connects, which core calls it makes, its screens, exits and
 * the progress of the writing. The core's functions are replaced; the formatters are the real ones.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sha256Hex } from '@crowi/import-contract';
import type { ImportRunRecord } from 'src/repository/import-run-repository';
import { type ImportApplyCommand, type ImportApplyContext, type ImportApplyPorts, runImportApplyCommand } from './import-cli-apply';
import { claimNextLine, discardNextLine } from './import-cli-runs';
import { buildImportFinishReport, formatImportFinishReport, type ImportFinishReport } from './import-finish-report';
import { buildImportRunReport, formatImportRunReport, type ImportRunReport } from './import-run-report';
import * as maintenance from './maintenance';
import { ImportPlanError } from './plan-file';

jest.mock('./maintenance', () => ({
  ...jest.requireActual('./maintenance'),
  applyImport: jest.fn(),
  finishImport: jest.fn(),
  verifyFinishedImport: jest.fn(),
}));

const applyImport = jest.mocked(maintenance.applyImport);
const finishImport = jest.mocked(maintenance.finishImport);
const verifyFinishedImport = jest.mocked(maintenance.verifyFinishedImport);

const RUN_ID = '65f0000000000000000000a1';
const HANDOFF = {} as maintenance.ImportFinishHandoff;
const id = (n: number) => n.toString(16).padStart(24, '0');

const page = (n: number) => ({ pageId: id(n), path: `/p${n}`, status: 'published', creatorId: null, before: 'none', after: 'read' });
const increase = (userId: string, claims: number[]) => ({
  userId,
  name: 'u',
  status: 2,
  policyId: id(90),
  headRevision: id(91),
  path: '/p',
  before: 'none',
  after: 'read',
  pages: [],
  claimExceptions: claims.map(page),
});

const details = (existingIncreases: object[] = []) => ({
  stage: 'final',
  steward: { roleId: id(1), name: 'Editors', stateRevision: null, membership: 'explicit', protected: false },
  diagnostics: [],
  decisions: [],
  facts: { actors: [], roles: [], stewardStateUserIds: [], existingScopes: [] },
  syntheticRoles: [],
  pages: [],
  policies: [],
  proofSubjects: { roleIds: [], userIds: [] },
  proofs: [],
  notes: [],
  existingIncreases,
});

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'import-cli-apply-'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

let files = 0;
async function planFile(body: unknown = { runId: RUN_ID, permissions: { value: { details: details() } } }) {
  files += 1;
  const file = path.join(dir, `plan-${files}.json`);
  const bytes = Buffer.from(`${typeof body === 'string' ? body : JSON.stringify(body)}\n`);
  await writeFile(file, bytes);
  return { file, digest: sha256Hex(bytes) };
}

type Lang = 'en' | 'ja';

const runReport = (code: maintenance.ImportRunCode | null = null, overrides: Partial<ImportRunReport> = {}): ImportRunReport => ({
  ...buildImportRunReport(null, { runId: RUN_ID, code, currentStop: null, claimState: null }),
  ...overrides,
});

const finishReport = (code: ImportFinishReport['code'], run: ImportRunReport = runReport()): ImportFinishReport =>
  buildImportFinishReport({ plan: null, planDigest: null, manifest: null, buildVersion: 'b', code, run, checks: [], sample: null, claimed: false });

const stoppedRun = (code: maintenance.ImportRunCode, overrides: Partial<ImportRunReport> = {}) => ({
  kind: 'stopped' as const,
  code,
  report: runReport(code, overrides),
});
const written = () => ({ kind: 'written' as const, report: runReport(), handoff: HANDOFF });
const complete = () => ({ kind: 'complete' as const, report: finishReport('complete') });

beforeEach(() => {
  applyImport.mockReset().mockResolvedValue(written());
  finishImport.mockReset().mockResolvedValue(complete());
  verifyFinishedImport.mockReset().mockResolvedValue(complete());
});

type Options = Partial<{
  action: 'apply' | 'verify';
  lang: Lang;
  digest: string;
  body: unknown;
  planFile: string;
  signal: AbortSignal;
  confirm: ImportApplyContext['confirm'] | null;
  identify: ImportApplyPorts['identify'];
  connect: ImportApplyPorts['connect'];
  read: (runId: string) => Promise<ImportRunRecord | null>;
}>;

async function prepare(options: Options = {}) {
  const made = await planFile(options.body);
  const action = options.action ?? 'apply';
  const lang = options.lang ?? 'en';
  const command: ImportApplyCommand = {
    json: false,
    lang,
    dir: 'bundle',
    planFile: options.planFile ?? made.file,
    ...(action === 'apply' ? { action, acceptedDigest: options.digest ?? made.digest, yes: false } : { action }),
  };
  const read = jest.fn(options.read ?? (async () => null));
  const close = jest.fn(async () => {});
  const context = { runs: { read } } as unknown as maintenance.ImportRunContext;
  const identify = jest.fn(options.identify ?? (async () => ({ projectDir: '/srv/wiki', databaseName: 'crowi', storageDriver: 'local' })));
  const connect = jest.fn(options.connect ?? (async () => ({ context, close })));
  const confirm = jest.fn(options.confirm ?? (async () => true));
  const lines: string[] = [];
  const stages: string[] = [];
  const running = () =>
    runImportApplyCommand(
      command,
      {
        cwd: dir,
        signal: options.signal ?? new AbortController().signal,
        progress: (stage) => void stages.push(stage),
        line: (text) => void lines.push(text),
        ...(options.confirm === null ? {} : { confirm }),
      },
      { identify, connect },
    );
  return { running, command, context, read, close, identify, connect, confirm, lines, stages, digest: made.digest, planFile: made.file };
}

async function run(options: Options = {}) {
  const prepared = await prepare(options);
  return { ...prepared, ...(await prepared.running()) };
}

const screen = (action: string, ...lines: string[]) => [`crowi-admin: import ${action}`, ...lines].join('\n');

const expectNothingDone = (value: Awaited<ReturnType<typeof run>>) => {
  expect(value.connect).not.toHaveBeenCalled();
  expect(applyImport).not.toHaveBeenCalled();
  expect(finishImport).not.toHaveBeenCalled();
  expect(value.output.restartAllowed).toBe(false);
  expect(value.output.nextAction).toBeNull();
  expect(value.output.report).toBeNull();
};

describe('confirming before anything connects', () => {
  it.each([
    ['en', 'The SHA-256 of the plan file differs from --accept. Nothing was changed.', 'Next: Pass the SHA-256 that `crowi-admin import plan` printed.'],
    [
      'ja',
      '計画の file の SHA-256 が --accept の値と違います。何も変えていません。',
      '次に行うこと: `crowi-admin import plan` が表示した SHA-256 を指定してください。',
    ],
  ] as const)('refuses another SHA-256 (%s) without identifying or connecting', async (lang, description, next) => {
    const value = await run({ lang, digest: '0'.repeat(64) });
    expect(value.output).toMatchObject({ outcome: 'invalid', code: 'plan-io-invalid' });
    expect(value.humanText).toBe(screen('apply', description, 'code: plan-io-invalid', next));
    expect(value.identify).not.toHaveBeenCalled();
    expect(value.confirm).not.toHaveBeenCalled();
    expectNothingDone(value);
  });

  it.each([
    ['en', 'Not confirmed. Nothing was changed.', 'Next: Check that the writers are stopped and the backup exists, then run the command again.'],
    ['ja', '確認されなかったため、何も変えていません。', '次に行うこと: 停止とバックアップを確かめてから、コマンドをもう一度実行してください。'],
  ] as const)('stops when not confirmed, or when nothing can ask (%s)', async (lang, description, next) => {
    for (const confirm of [async () => false, null]) {
      const value = await run({ lang, confirm });
      expect(value.output).toMatchObject({ outcome: 'invalid', code: 'import.cli.invalid_input' });
      expect(value.humanText).toBe(screen('apply', description, 'code: import.cli.invalid_input', next));
      expectNothingDone(value);
    }
  });

  it.each([false, true])('reports a Ctrl-C while asking as interrupted, not as a refusal (answer %s)', async (answer) => {
    const controller = new AbortController();
    const confirm = async () => {
      controller.abort();
      return answer;
    };
    const value = await run({ signal: controller.signal, confirm });
    expect(value.output).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted' });
    expect(value.humanText).toBe(screen('apply', 'Interrupted. Nothing was changed.', 'code: import.cli.interrupted', 'Next: Run the command again.'));
    expect(value.humanText).not.toContain('Not confirmed');
    expectNothingDone(value);
  });

  it('asks with the summary and the question of C3, in either language', async () => {
    const en = await run();
    expect(en.confirm).toHaveBeenCalledWith(
      ['crowi-admin: import apply', 'Check the target.', '  runner project: /srv/wiki', '  database: crowi', '  storage driver: local'].join('\n'),
      'All API replicas and other writers must be stopped, and a consistent database and attachment backup must exist. Continue? [y/N]',
    );

    const increases = [increase(id(10), [1, 2]), increase(id(11), [2])];
    const ja = await run({ lang: 'ja', body: { runId: RUN_ID, permissions: { value: { details: details(increases) } } } });
    expect(ja.confirm).toHaveBeenCalledWith(
      [
        'crowi-admin: import apply',
        '移行先を確かめてください。',
        '  runner project: /srv/wiki',
        '  データベース: crowi',
        '  storage の driver: local',
        '共有リンクで開いたことがある人の権限が、計画の報告の一般の結果と違う既存ページが 2 件あります。一覧は `crowi-admin import plan` の `--json` の報告で確かめてください。',
      ].join('\n'),
      'すべての API replica とほかの書き込み元を停止し、DB と添付の整合したバックアップを取ってから続けてください。続けますか? [y/N]',
    );

    const english = await run({ body: { runId: RUN_ID, permissions: { value: { details: details(increases) } } } });
    expect(english.confirm.mock.calls[0][0]).toContain(
      'Existing pages that give people who opened a share link a different level than the general result in the plan report: 2. See the `--json` report of `crowi-admin import plan` for the list.',
    );
  });

  it('escapes line breaks and control characters of the target', async () => {
    const identify = async () => ({ projectDir: '/srv/a\nb', databaseName: 'c\u0007d', storageDriver: 'local' });
    const value = await run({ identify });
    expect(value.confirm.mock.calls[0][0]).toContain('runner project: /srv/a\\u000ab\n  database: c\\u0007d\n');
  });

  it.each([
    ['not JSON', 'not json'],
    ['without a run ID', { permissions: { value: { details: details() } } }],
    ['without the permissions', { runId: RUN_ID }],
    ['with a discovery result', { runId: RUN_ID, permissions: { value: { details: { stage: 'discovery' } } } }],
  ])('refuses a plan that is %s', async (_name, body) => {
    const value = await run({ body });
    expect(value.output).toMatchObject({ outcome: 'invalid', code: 'plan-io-invalid' });
    expect(value.humanText).toBe(
      screen('apply', 'The plan file could not be read. Nothing was changed.', 'code: plan-io-invalid', 'Next: Check the file given to --plan.'),
    );
    expectNothingDone(value);
  });

  it('refuses a plan file that is missing', async () => {
    const value = await run({ planFile: path.join(dir, 'missing.json'), lang: 'ja' });
    expect(value.output).toMatchObject({ outcome: 'invalid', code: 'plan-io-invalid' });
    expect(value.humanText).toBe(
      screen('apply', '計画の file を読めません。何も変えていません。', 'code: plan-io-invalid', '次に行うこと: --plan の file を確かめてください。'),
    );
    expectNothingDone(value);
  });

  it('interrupted before the plan is read does nothing', async () => {
    const value = await run({ signal: AbortSignal.abort() });
    expect(value.output).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted' });
    expect(value.identify).not.toHaveBeenCalled();
    expectNothingDone(value);
  });
});

describe('the wiki that cannot be opened', () => {
  it.each([
    [new ImportPlanError('target-not-ready', 'storage'), 'check the storage driver and its plugin in crowi.config.json.'],
    [new ImportPlanError('target-not-ready', 'search'), 'check the search driver and its plugin in crowi.config.json.'],
    [new ImportPlanError('target-not-ready', 'activation'), 'update the wiki and finish `migrate`.'],
    [new ImportPlanError('target-not-ready', 'something-new'), 'check MONGO_URI, SECRET_TOKEN and CROWI_ENCRYPTION_KEY in .env.'],
    [new Error('SENTINEL'), 'check MONGO_URI, SECRET_TOKEN and CROWI_ENCRYPTION_KEY in .env.'],
  ])('says what to check after %s', async (error, next) => {
    for (const port of ['identify', 'connect'] as const) {
      const value = await run({
        [port]: async () => {
          throw error;
        },
      });
      expect(value.output).toMatchObject({ outcome: 'failed', code: 'target-not-ready', report: null, restartAllowed: false });
      expect(value.humanText).toBe(screen('apply', 'The wiki could not be opened. Nothing was changed.', 'code: target-not-ready', `Next: ${next}`));
      expect(value.humanText).not.toContain('SENTINEL');
      expect(applyImport).not.toHaveBeenCalled();
    }
  });
});

describe('apply', () => {
  it('finishes with the same context and the handoff of the writing', async () => {
    const value = await run();
    const input = { bundleDir: path.join(dir, 'bundle'), planFile: value.planFile, planDigest: value.digest, stopSignal: expect.anything() };
    expect(applyImport).toHaveBeenCalledWith(input, value.context);
    expect(finishImport).toHaveBeenCalledWith(input, value.context, HANDOFF);
    expect(finishImport.mock.calls[0][1]).toBe(applyImport.mock.calls[0][1]);
    expect(value.stages).toEqual(['apply', 'finish']);
    expect(value.output).toMatchObject({
      command: 'apply',
      outcome: 'done',
      code: 'import.cli.done',
      restartAllowed: true,
      nextAction: 'rebuild-then-start',
    });
    expect(value.humanText).toBe(screen('apply', formatImportFinishReport(finishReport('complete'), 'en')));
    expect(value.close).toHaveBeenCalledTimes(1);
  });

  it('finishes a run that was already written', async () => {
    applyImport.mockResolvedValue({ ...stoppedRun('already-written'), handoff: HANDOFF });
    finishImport.mockResolvedValue({ kind: 'already-complete', report: finishReport('already-complete') });
    const value = await run({ lang: 'ja' });
    expect(finishImport.mock.calls[0][2]).toBe(HANDOFF);
    expect(value.output).toMatchObject({ outcome: 'done', restartAllowed: true, nextAction: 'rebuild-then-start' });
    expect(value.humanText).toBe(screen('apply', formatImportFinishReport(finishReport('already-complete'), 'ja')));
  });

  it.each([
    'claim-held',
    'interrupted',
    'input-invalid',
    'storage-error',
    'different-plan',
    'run-missing',
  ] as const)('does not finish after %s', async (code) => {
    const stop = stoppedRun(code);
    applyImport.mockResolvedValue(stop);
    const value = await run();
    expect(finishImport).not.toHaveBeenCalled();
    expect(value.stages).toEqual(['apply']);
    const outcome = code === 'interrupted' ? 'interrupted' : code === 'input-invalid' ? 'invalid' : 'failed';
    expect(value.output).toMatchObject({ outcome, code, report: stop.report, restartAllowed: false, nextAction: null });
    expect(value.humanText).toBe(screen('apply', formatImportRunReport(stop.report, 'en'), `code: ${code}`));
    expect(value.close).toHaveBeenCalled();
  });

  it('shows an unreadable record with the run formatter', async () => {
    const stop = stoppedRun('storage-error', { state: 'unknown' });
    applyImport.mockResolvedValue(stop);
    const value = await run({ lang: 'ja' });
    expect(value.humanText).toBe(screen('apply', formatImportRunReport(stop.report, 'ja'), 'code: storage-error'));
  });

  it('fails when a finishing stops, with the run in the finish report', async () => {
    const writtenRun = runReport(null, { state: 'written' });
    const report = finishReport('search-mismatch', writtenRun);
    finishImport.mockResolvedValue({ kind: 'stopped', code: 'search-mismatch', report });
    const value = await run();
    expect(value.output).toMatchObject({ outcome: 'failed', code: 'search-mismatch', report, restartAllowed: false, nextAction: null });
    expect(value.humanText).toBe(screen('apply', formatImportFinishReport(report, 'en'), 'code: search-mismatch'));
  });

  it('adds how to recover a claim whose process is gone (N1)', async () => {
    const claim = { host: 'h', pid: 1, processStartedAt: 'now', processState: 'ended' as const, oldToken: 't' };
    for (const processState of ['ended', 'unknown'] as const) {
      const stop = stoppedRun('claim-abandoned', { claim: { ...claim, processState } });
      applyImport.mockResolvedValue(stop);
      const value = await run({ lang: 'ja' });
      expect(value.humanText).toBe(
        screen(
          'apply',
          formatImportRunReport(stop.report, 'ja'),
          'code: claim-abandoned',
          `次に行うこと: \`crowi-admin import status --run ${RUN_ID} --json\` の \`claim.oldToken\` を控え、\`crowi-admin import recover --run ${RUN_ID} --token <token>\` を実行してください。`,
        ),
      );
    }
    applyImport.mockResolvedValue(stoppedRun('claim-held', { claim: { ...claim, processState: 'running' } }));
    expect((await run()).humanText).not.toContain('Next:');
  });

  it.each(['different-plan', 'source-already-used', 'target-changed'] as const)('adds how to discard an unstarted record after %s (N2)', async (code) => {
    const stop = stoppedRun(code, { state: 'unstarted' });
    applyImport.mockResolvedValue(stop);
    const value = await run();
    expect(value.humanText).toBe(
      screen(
        'apply',
        formatImportRunReport(stop.report, 'en'),
        `code: ${code}`,
        `Next: to make a new plan, remove this record with \`crowi-admin import discard --run ${RUN_ID}\`.`,
      ),
    );

    applyImport.mockResolvedValue(stoppedRun(code, { state: 'writing' }));
    expect((await run()).humanText).not.toContain('Next:');
  });

  it('keeps the text of N1 and N2 the same as `status` and `recover` show', () => {
    const report = runReport(null, { claim: { host: 'h', pid: 1, processStartedAt: 'now', processState: 'unknown', oldToken: 't' } });
    expect(claimNextLine(report)?.en).toBe(
      `take \`claim.oldToken\` from \`crowi-admin import status --run ${RUN_ID} --json\`, then run \`crowi-admin import recover --run ${RUN_ID} --token <token>\`.`,
    );
    expect(claimNextLine(runReport())).toBeNull();
    expect(discardNextLine(RUN_ID).ja).toBe(`計画を作り直す場合は \`crowi-admin import discard --run ${RUN_ID}\` でこの記録を消してください。`);
  });

  it('allows a restart only for complete and already-complete', async () => {
    const codes = ['interrupted', 'search-failed', 'finish-incomplete', 'claim-lost', 'run-missing'] as const;
    for (const code of codes) {
      finishImport.mockResolvedValue({ kind: 'stopped', code, report: finishReport(code) });
      const value = await run();
      expect(value.output.restartAllowed).toBe(false);
      expect(value.output.nextAction).toBeNull();
      expect(value.output.outcome).not.toBe('done');
    }
  });
});

describe('verify', () => {
  it('checks under the digest of the plan file, without asking or identifying', async () => {
    const value = await run({ action: 'verify' });
    expect(verifyFinishedImport).toHaveBeenCalledWith(expect.objectContaining({ planDigest: value.digest }), value.context);
    expect(applyImport).not.toHaveBeenCalled();
    expect(finishImport).not.toHaveBeenCalled();
    expect(value.identify).not.toHaveBeenCalled();
    expect(value.confirm).not.toHaveBeenCalled();
    expect(value.stages).toEqual(['verify']);
    expect(value.output).toMatchObject({ command: 'verify', outcome: 'done', restartAllowed: true, nextAction: 'rebuild-then-start' });
    expect(value.humanText).toBe(screen('verify', formatImportFinishReport(finishReport('complete'), 'en')));
  });

  it('does not allow a restart after a difference', async () => {
    const report = finishReport('list-mismatch', runReport(null, { state: 'complete' }));
    verifyFinishedImport.mockResolvedValue({ kind: 'stopped', code: 'list-mismatch', report });
    const value = await run({ action: 'verify' });
    expect(value.output).toMatchObject({ outcome: 'failed', code: 'list-mismatch', restartAllowed: false, nextAction: null });
    expect(value.humanText).toBe(screen('verify', formatImportFinishReport(report, 'en'), 'code: list-mismatch'));
  });

  it.each([
    [
      'en',
      'There is no run record for this plan. It has not been applied, or the record was discarded.',
      'Next: Check the file given to --plan. If it has not been applied yet, apply it with `crowi-admin import apply`.',
    ],
    [
      'ja',
      'この計画の実行記録はありません。まだ適用していないか、記録が破棄されています。',
      '次に行うこと: --plan の file を確かめてください。まだ適用していなければ、`crowi-admin import apply` で適用してください。',
    ],
  ] as const)('answers run-missing with its own words (%s)', async (lang, description, next) => {
    const report = finishReport('run-missing');
    verifyFinishedImport.mockResolvedValue({ kind: 'stopped', code: 'run-missing', report });
    const value = await run({ action: 'verify', lang });
    expect(value.output).toMatchObject({ outcome: 'invalid', code: 'run-missing', report });
    expect(value.humanText).toBe(screen('verify', description, 'code: run-missing', next));
  });

  it('does not say nothing changed when the core throws', async () => {
    verifyFinishedImport.mockRejectedValue(new Error('SENTINEL'));
    const value = await run({ action: 'verify' });
    expect(value.output).toMatchObject({ outcome: 'failed', code: 'import.cli.failed', restartAllowed: false });
    expect(value.humanText).not.toContain('Nothing was changed');
    expect(value.humanText).not.toContain('SENTINEL');
    expect(value.close).toHaveBeenCalled();
  });
});

describe('Ctrl-C while the core runs', () => {
  it('reaches the core as its stop signal and exits after it returns, closing the connection', async () => {
    const controller = new AbortController();
    const order: string[] = [];
    applyImport.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => {
        input.stopSignal?.addEventListener('abort', () => resolve(), { once: true });
        controller.abort();
      });
      order.push('core returned');
      return stoppedRun('interrupted');
    });
    const prepared = await prepare({ signal: controller.signal });
    prepared.close.mockImplementation(async () => {
      order.push('closed');
    });
    const value = await prepared.running();
    expect(value.output).toMatchObject({ outcome: 'interrupted', code: 'interrupted' });
    expect(order).toEqual(['core returned', 'closed']);
  });

  it('keeps the result of the core when the interruption or the close fails afterwards', async () => {
    const controller = new AbortController();
    finishImport.mockImplementation(async () => {
      controller.abort();
      return complete();
    });
    const prepared = await prepare({ signal: controller.signal });
    prepared.close.mockRejectedValue(new Error('close'));
    const value = await prepared.running();
    expect(value.output).toMatchObject({ outcome: 'done', restartAllowed: true });
  });

  it('is interrupted when it arrives while connecting, and the connection is closed', async () => {
    const controller = new AbortController();
    const close = jest.fn(async () => {});
    const value = await run({
      signal: controller.signal,
      connect: async () => {
        controller.abort();
        return { context: {} as maintenance.ImportRunContext, close };
      },
    });
    expect(value.output).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted' });
    expect(applyImport).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});

describe('progress of the writing', () => {
  const row = (completedSteps: number, overrides: Partial<ImportRunRecord> = {}): ImportRunRecord =>
    ({ planDigest: '', state: 'writing', completedSteps, summary: { totalSteps: 2000 }, ...overrides }) as ImportRunRecord;

  afterEach(() => jest.useRealTimers());

  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((resolve) => setImmediate(resolve));
  };
  const tick = () => jest.advanceTimersByTimeAsync(10_000);

  /** Runs `apply` up to the writing, which stays open until `finish` is called. */
  async function writing(rows: (digest: string) => (() => Promise<ImportRunRecord | null>)[], lang: Lang = 'en') {
    const core = deferred<Awaited<ReturnType<typeof maintenance.applyImport>>>();
    applyImport.mockReturnValue(core.promise);
    let queue: (() => Promise<ImportRunRecord | null>)[] = [];
    const prepared = await prepare({ lang, read: () => (queue.shift() ?? (async () => null))() });
    queue = rows(prepared.digest);
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const result = prepared.running();
    await until(() => applyImport.mock.calls.length > 0);
    return { ...prepared, core, result };
  }

  const done =
    (digest: string, completed: number, overrides: Partial<ImportRunRecord> = {}) =>
    async () =>
      row(completed, { planDigest: digest, ...overrides });

  it.each([
    [
      'en',
      'Writing: 0 of 2,000 steps',
      'Writing: 1,234 of 2,000 steps',
      'Writing is done. Checking everything that was saved. This can take several minutes or more for a large import.',
    ],
    [
      'ja',
      '書き込み 0/2,000 step',
      '書き込み 1,234/2,000 step',
      '書き込みが終わりました。保存した内容を照合しています。大きい取り込みでは数分以上かかります。',
    ],
  ] as const)('tells each new count once, and the checking once (%s)', async (lang, first, second, checking) => {
    const value = await writing(
      (digest) => [
        async () => null,
        done('other', 5),
        done(digest, 0, { state: 'unstarted' }),
        done(digest, 0),
        done(digest, 1234),
        done(digest, 1999),
        done(digest, 1999),
        done(digest, 2000, { state: 'written' }),
      ],
      lang,
    );
    for (let i = 0; i < 8; i += 1) await tick();
    expect(value.read).toHaveBeenCalledTimes(8);
    expect(value.lines).toEqual([first, second, checking]);
    value.core.resolve(written());
    await value.result;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps going after a read that fails and does not change the result', async () => {
    const value = await writing((digest) => [
      async () => {
        throw new Error('read');
      },
      done(digest, 3),
    ]);
    await tick();
    await tick();
    expect(value.lines).toEqual(['Writing: 3 of 2,000 steps']);
    value.core.resolve(written());
    expect((await value.result).output).toMatchObject({ outcome: 'done', restartAllowed: true });
  });

  it('does not read while a read is in flight, and closes only after it ends', async () => {
    const reading = deferred<ImportRunRecord | null>();
    const value = await writing(() => [() => reading.promise]);
    await tick();
    await tick();
    await tick();
    expect(value.read).toHaveBeenCalledTimes(1);

    value.core.resolve(written());
    await new Promise((resolve) => setImmediate(resolve));
    expect(jest.getTimerCount()).toBe(0);
    expect(finishImport).not.toHaveBeenCalled();
    expect(value.close).not.toHaveBeenCalled();

    reading.resolve(row(5, { planDigest: value.digest }));
    expect((await value.result).output.outcome).toBe('done');
    expect(value.close).toHaveBeenCalled();
    // A read that ends after the writing tells nothing.
    expect(value.lines).toEqual([]);
  });

  it('leaves no timer after the writing throws, and closes only after the read in flight ends', async () => {
    const reading = deferred<ImportRunRecord | null>();
    const value = await writing(() => [() => reading.promise]);
    await tick();
    expect(value.read).toHaveBeenCalledTimes(1);

    value.core.reject(new Error('core'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jest.getTimerCount()).toBe(0);
    expect(value.close).not.toHaveBeenCalled();

    reading.resolve(null);
    const result = await value.result;
    expect(result.output).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
    expect(jest.getTimerCount()).toBe(0);
    expect(value.close).toHaveBeenCalled();
  });

  it('does not read while finishing', async () => {
    finishImport.mockImplementation(async () => {
      await tick();
      return complete();
    });
    const value = await writing((digest) => [done(digest, 1)]);
    value.core.resolve(written());
    await value.result;
    expect(value.read).not.toHaveBeenCalled();
  });
});
