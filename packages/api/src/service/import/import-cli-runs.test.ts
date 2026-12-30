import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { Types } from 'mongoose';
import { createImportRunReadContext } from 'src/adapters/mongoose/import-maintenance';
import type { ImportRunState } from 'src/repository/import-run-repository';
import { type ImportRunsCommand, type ImportRunsContext, runImportRunsCommand } from 'src/service/import/import-cli-runs';
import { formatImportRunReport, type ImportRunReport, type ImportStatusReport } from 'src/service/import/import-run-report';
import { ImportPlanError } from 'src/service/import/plan-file';
import { crowi } from 'src/test/setup';

const collection = () => crowi.model('ImportRun').collection;
const context = () => createImportRunReadContext(crowi);
const rows = () => collection().find({}).sort({ _id: 1 }).toArray();

/** A process that ran on this machine and is gone: no PID is this large. */
const ENDED = { host: os.hostname(), pid: 2147483646, processStartedAt: new Date() };

let sources = 0;

async function seed(
  state: ImportRunState = 'unstarted',
  claim: { host: string; pid: number; processStartedAt: Date } | null = null,
  runId = new Types.ObjectId().toHexString(),
): Promise<{ runId: string; token: string }> {
  const token = randomUUID();
  const completedSteps = state === 'writing' ? 3 : 0;
  await collection().insertOne({
    _id: new Types.ObjectId(runId),
    sourceIdentityDigest: (++sources).toString(16).padStart(64, '0'),
    bundleDigest: 'b'.repeat(64),
    planDigest: 'c'.repeat(64),
    summary: {
      prefix: '/imported',
      adapter: { name: '@crowi/plugin-import-markdown', version: '0.1.0' },
      totalSteps: 10,
      counts: { people: 1, roles: 1, memberships: 1, pages: 2, revisions: 4, files: 0 },
    },
    buildVersion: '2.6.0',
    state,
    completedSteps,
    claim: claim && { active: true, token, ...claim },
    lastStop: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return { runId, token };
}

type Lang = 'en' | 'ja';
const status = (lang: Lang = 'en', runId?: string): ImportRunsCommand => ({ action: 'status', json: false, lang, ...(runId && { runId }) });
const recover = (runId: string, token: string, lang: Lang = 'en'): ImportRunsCommand => ({ action: 'recover', json: false, lang, runId, token, yes: false });
const discard = (runId: string, lang: Lang = 'en'): ImportRunsCommand => ({ action: 'discard', json: false, lang, runId, yes: false });

function run(command: ImportRunsCommand, options: Partial<ImportRunsContext> & { connect?: () => Promise<never> } = {}) {
  const confirm = jest.fn(options.confirm ?? (async () => true));
  const close = jest.fn(async () => {});
  const connect = options.connect ?? (async () => ({ context: context(), close }));
  const result = runImportRunsCommand(command, { signal: options.signal ?? new AbortController().signal, confirm }, { connect });
  return result.then((value) => ({ ...value, confirm, close }));
}

const reportsOf = (value: { output: { report: object | null } }) => (value.output.report as ImportStatusReport).runs;
const reportOf = (value: { output: { report: object | null } }) => value.output.report as ImportRunReport;

beforeEach(async () => {
  await collection().deleteMany({});
});

describe('import status', () => {
  it('says there is no record, in either language', async () => {
    for (const [lang, sentence] of [
      ['en', 'There is no import run record.'],
      ['ja', '取り込みの実行記録はありません。'],
    ] as const) {
      const value = await run(status(lang));
      expect(value.output).toMatchObject({ command: 'status', outcome: 'done', code: 'import.cli.done', report: { runs: [] } });
      expect(value.humanText).toBe(`crowi-admin: import status\n${sentence}`);
      expect(value.close).toHaveBeenCalled();
    }
  });

  it('shows every run by id with what to do next, and keeps the token out of the screen', async () => {
    const waiting = await seed('unstarted', null, '1'.repeat(24));
    const stuck = await seed('writing', ENDED, '2'.repeat(24));

    const value = await run(status('ja'));

    expect(value.output).toMatchObject({ outcome: 'done', code: 'import.cli.done' });
    const reports = reportsOf(value);
    expect(reports.map((report) => report.runId)).toEqual([waiting.runId, stuck.runId]);
    expect(reports[1].claim?.oldToken).toBe(stuck.token);
    expect(value.humanText).toBe(
      [
        'crowi-admin: import status',
        formatImportRunReport(reports[0], 'ja'),
        `次に行うこと: 計画を作り直す場合は \`crowi-admin import discard --run ${waiting.runId}\` でこの記録を消してください。`,
        '',
        formatImportRunReport(reports[1], 'ja'),
        `次に行うこと: \`crowi-admin import status --run ${stuck.runId} --json\` の \`claim.oldToken\` を控え、\`crowi-admin import recover --run ${stuck.runId} --token <token>\` を実行してください。`,
      ].join('\n'),
    );
    expect(value.humanText).not.toContain(stuck.token);
    expect(value.confirm).not.toHaveBeenCalled();
  });

  it('refuses an ID with no record, and fails on a record it cannot read', async () => {
    const missing = await run(status('en', '3'.repeat(24)));
    expect(missing.output).toMatchObject({ outcome: 'invalid', code: 'run-missing' });
    expect(missing.humanText).toBe(
      'crowi-admin: import status\nThere is no run record with that ID.\ncode: run-missing\nNext: check the run ID with `crowi-admin import status`.',
    );

    await collection().insertOne({ sourceIdentityDigest: 'broken' });
    const broken = await run(status('en'));
    expect(broken.output).toMatchObject({ outcome: 'failed', code: 'run-invalid' });
    expect(broken.humanText).toBe(`crowi-admin: import status\n${formatImportRunReport(reportsOf(broken)[0], 'en')}`);
  });

  it('says what keeps the wiki from being read, without the message of the error', async () => {
    const connect = async (): Promise<never> => {
      throw new ImportPlanError('target-not-ready', 'not-primary');
    };
    const refused = await run(status('ja'), { connect });
    expect(refused.output).toMatchObject({ outcome: 'failed', code: 'target-not-ready', report: null });
    expect(refused.humanText).toBe(
      'crowi-admin: import status\n移行先の wiki を読めませんでした。\ncode: target-not-ready\n次に行うこと: 接続先の URI の readPreference と directConnection を確かめてください (primary から読む必要があります)。',
    );

    const crashed = await run(status(), {
      connect: async (): Promise<never> => {
        throw new Error('SENTINEL-message');
      },
    });
    expect(crashed.output).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
    expect(crashed.humanText).not.toContain('SENTINEL');
  });
});

describe('import recover and discard', () => {
  it('asks with the report of the run, then releases the claim and discards it (AC-5)', async () => {
    const { runId } = await seed('unstarted', ENDED);
    const seen = await run(status('en', runId));
    const token = reportsOf(seen)[0].claim?.oldToken as string;

    const recovered = await run(recover(runId, token));
    expect(recovered.confirm).toHaveBeenCalledWith(formatImportRunReport(reportsOf(seen)[0], 'en'), expect.stringContaining('Release this claim?'));
    expect(recovered.output).toMatchObject({ command: 'recover', outcome: 'done', code: 'import.cli.done' });
    expect(recovered.humanText).toBe(
      [
        'crowi-admin: import recover',
        formatImportRunReport(reportOf(recovered), 'en', 'recovered'),
        `Next: to make a new plan, remove this record with \`crowi-admin import discard --run ${runId}\`.`,
      ].join('\n'),
    );
    expect(recovered.humanText).not.toContain(token);

    const discarded = await run(discard(runId, 'ja'));
    expect(discarded.confirm).toHaveBeenCalledWith(expect.stringContaining('状態: 未開始'), 'この実行記録を破棄します。よろしいですか? [y/N]');
    expect(discarded.output).toMatchObject({ outcome: 'done', report: { state: 'absent' } });
    expect(discarded.humanText).toBe(`crowi-admin: import discard\n${formatImportRunReport(reportOf(discarded), 'ja', 'discarded')}`);
    expect(await rows()).toEqual([]);
  });

  it('gives the core the token of the command, not the one of the record', async () => {
    const { runId, token } = await seed('writing', ENDED);
    const before = await rows();
    const other = randomUUID();

    const value = await run(recover(runId, other, 'ja'));

    expect(value.output).toMatchObject({ outcome: 'failed', code: 'claim-lost' });
    expect(value.humanText).toBe(
      [
        'crowi-admin: import recover',
        formatImportRunReport(reportOf(value), 'ja'),
        'code: claim-lost',
        `次に行うこと: 占有が無いか、token が今の占有と違います。\`crowi-admin import status --run ${runId} --json\` の \`claim.oldToken\` を確かめてください。`,
      ].join('\n'),
    );
    expect(value.humanText).not.toContain(token);
    expect(await rows()).toEqual(before);
  });

  it('refuses to discard a record that started writing, and one that is still claimed', async () => {
    const written = await seed('writing');
    const held = await seed('unstarted', ENDED);
    const before = await rows();

    const restore = await run(discard(written.runId));
    expect(restore.output).toMatchObject({ outcome: 'failed', code: 'restore-required' });
    expect(restore.humanText).toBe(`crowi-admin: import discard\n${formatImportRunReport(reportOf(restore), 'en')}\ncode: restore-required`);

    const claimed = await run(discard(held.runId));
    expect(claimed.output).toMatchObject({ outcome: 'failed', code: 'claim-abandoned' });
    expect(claimed.humanText).toContain('code: claim-abandoned\nNext: take `claim.oldToken` from');
    expect(claimed.humanText).not.toContain('remove this record with');
    expect(await rows()).toEqual(before);
  });

  it('does not ask about a record that is missing or cannot be read', async () => {
    const missing = await run(recover('4'.repeat(24), randomUUID()));
    expect(missing.output).toMatchObject({ outcome: 'invalid', code: 'run-missing', report: { state: 'absent' } });
    expect(missing.confirm).not.toHaveBeenCalled();

    const runId = '5'.repeat(24);
    await collection().insertOne({ _id: new Types.ObjectId(runId), sourceIdentityDigest: 'broken' });
    const broken = await run(discard(runId));
    expect(broken.output).toMatchObject({ outcome: 'failed', code: 'run-invalid', report: { state: 'unknown' } });
    expect(broken.humanText).toContain('code: run-invalid');
    expect(broken.confirm).not.toHaveBeenCalled();
    expect(await rows()).toHaveLength(1);
  });

  it('changes nothing when not confirmed or interrupted while asking', async () => {
    const { runId, token } = await seed('unstarted', ENDED);
    const before = await rows();

    const declined = await run(recover(runId, token, 'ja'), { confirm: async () => false });
    expect(declined.output).toMatchObject({ outcome: 'invalid', code: 'import.cli.invalid_input', report: null });
    expect(declined.humanText).toBe(
      'crowi-admin: import recover\n確認されなかったため、何も変えていません。\ncode: import.cli.invalid_input\n次に行うこと: 内容を確かめてから、コマンドをもう一度実行してください。',
    );

    // An answer that arrives together with the interruption does not count either.
    for (const answer of [false, true]) {
      const controller = new AbortController();
      const confirm = async () => {
        controller.abort();
        return answer;
      };
      const stopped = await run(recover(runId, token), { signal: controller.signal, confirm });
      expect(stopped.output).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted', report: null });
      expect(stopped.humanText).toBe(
        'crowi-admin: import recover\nInterrupted. Nothing was changed.\ncode: import.cli.interrupted\nNext: run the command again.',
      );
      expect(stopped.close).toHaveBeenCalled();
    }
    expect(await rows()).toEqual(before);
  });
});
