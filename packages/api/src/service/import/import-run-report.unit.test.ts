import type { ImportRunRecord, ImportRunState } from 'src/repository/import-run-repository';
import { buildImportRunReport, formatImportRunReport, type ImportRunReport } from './import-run-report';
import type { ImportRunCode } from './maintenance';

const TOKEN = '11111111-2222-4333-8444-555555555555';

const row = (overrides: Partial<ImportRunRecord> = {}): ImportRunRecord => ({
  runId: 'a'.repeat(24),
  sourceIdentityDigest: '1'.repeat(64),
  bundleDigest: '2'.repeat(64),
  planDigest: '3'.repeat(64),
  summary: {
    prefix: '/imported',
    adapter: { name: 'markdown', version: '1.0' },
    totalSteps: 30,
    counts: { people: 5, roles: 2, memberships: 4, pages: 10, revisions: 18, files: 6 },
  },
  buildVersion: '2.6.0',
  state: 'writing',
  completedSteps: 12,
  claim: { active: true, token: TOKEN, host: 'host-a', pid: 77, processStartedAt: '2026-12-01T00:00:00.000Z' },
  lastStop: { stepIndex: 12, code: 'interrupted' },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const report = (code: ImportRunCode | null, overrides: Partial<ImportRunRecord> = {}): ImportRunReport =>
  buildImportRunReport(row(overrides), { code, currentStop: null, claimState: 'ended' });

const lastLine = (text: string) => text.split('\n').at(-1) ?? '';

const CODES: readonly ImportRunCode[] = [
  'authority-invalid',
  'plan-value-invalid',
  'target-missing',
  'target-changed',
  'identity-taken',
  'role-name-taken',
  'role-reserved',
  'role-limit',
  'role-owned',
  'role-implicit',
  'role-inactive',
  'role-agent',
  'policy-use-changed',
  'actor-generation-stale',
  'membership-limit',
  'relation-conflict',
  'operation-missing',
  'operation-conflict',
  'operation-busy',
  'operation-failed',
  'receipt-conflict',
  'audit-conflict',
  'bundle-damaged',
  'storage-error',
  'interrupted',
  'claim-held',
  'claim-abandoned',
  'claim-unknown',
  'claim-lost',
  'run-missing',
  'run-invalid',
  'different-plan',
  'other-run-unfinished',
  'different-build',
  'source-already-used',
  'target-unusable',
  'input-invalid',
  'not-written',
  'already-written',
  'restore-required',
  'read-back-failed',
  'target-operation-busy',
  'page-permission-model-required',
];

const DEDICATED: Partial<Record<ImportRunCode, readonly [string, string]>> = {
  interrupted: ['中断しました', 'Stopped after the current step'],
  'claim-held': ['host-a のプロセス 77 (2026-12-01T00:00:00.000Z) が占有を保持', 'holds the claim'],
  'claim-abandoned': ['終了しましたが占有が残っています', 'has ended but its claim remains'],
  'claim-unknown': ['終了を確認できません', 'Could not confirm that process 77'],
  'different-build': ['build が異なります', 'This build differs'],
  'different-plan': ['別の計画が記録', 'A different plan is recorded'],
  'source-already-used': ['別の計画が記録', 'A different plan is recorded'],
  'other-run-unfinished': ['取り込み先 /imported、markdown、完了 12/30 step', 'into /imported, markdown, 12 of 30 steps done'],
  'restore-required': ['書込みが開始済み', 'Writing has started'],
  'operation-busy': ['lease の解放', 'existing lease'],
  'page-permission-model-required': ['有効化が完了していません', 'activation is incomplete'],
  'target-operation-busy': ['未完了の権限変更', 'unfinished permission change'],
  'input-invalid': ['(input-invalid)', '(input-invalid)'],
  'target-unusable': ['(target-unusable)', '(target-unusable)'],
  'already-written': ['保存済みです', 'Data has been written'],
  'not-written': ['保存が完了していません', 'Writing is incomplete'],
  'bundle-damaged': ['壊れているか欠けています', 'The import bundle is damaged or incomplete'],
};

describe('formatImportRunReport (AC-7)', () => {
  it.each(CODES)('has one sentence in both languages for %s', (code) => {
    const [ja, en] = DEDICATED[code] ?? [`${code} で停止しました`, `Stopped (${code})`];
    expect(lastLine(formatImportRunReport(report(code), 'ja'))).toContain(ja);
    expect(lastLine(formatImportRunReport(report(code), 'en'))).toContain(en);
  });

  it.each([
    ['unstarted', '実行を再開', 'resume execution'],
    ['writing', '実行を再開', 'resume execution'],
    ['written', '実行を再開', 'resume execution'],
    ['complete', '照合を再実行 (`rebuild rendered-ast` の前まで)', 'run verify again (only before `rebuild rendered-ast`)'],
  ] as const)('names the next action of a %s run', (state: ImportRunState, ja, en) => {
    const target = report('interrupted', { state });
    expect(formatImportRunReport(target, 'ja')).toContain(ja);
    expect(formatImportRunReport(target, 'en')).toContain(en);
  });

  it('limits verify to before rebuild rendered-ast when an apply finds a completed run', () => {
    const complete = report('already-written', { state: 'complete', completedSteps: 30, claim: null, lastStop: null });
    expect(lastLine(formatImportRunReport(complete, 'ja'))).toBe(
      '取り込みは完了しています。`import verify` で確かめ直せるのは、`crowi-admin rebuild rendered-ast` を実行する前までです。',
    );
    expect(lastLine(formatImportRunReport(complete, 'en'))).toBe(
      'The import is complete. You can check it again with `import verify` only until you run `crowi-admin rebuild rendered-ast`.',
    );
  });

  it('sends an apply on a written run on to the finishing, not to verify', () => {
    const written = report('already-written', { state: 'written', completedSteps: 30, claim: null, lastStop: null });
    expect(lastLine(formatImportRunReport(written, 'ja'))).toBe('保存済みです。同じ計画で実行を再開してください。');
    expect(lastLine(formatImportRunReport(written, 'en'))).toBe('Data has been written. Resume execution using the same plan.');
  });

  it('names verify for a completed run only together with its limit, whatever the code', () => {
    for (const code of CODES) {
      const complete = report(code, { state: 'complete', completedSteps: 30, lastStop: null });
      for (const language of ['ja', 'en'] as const) {
        const sentence = lastLine(formatImportRunReport(complete, language));
        if (/照合を(再)?実行|verify/i.test(sentence)) expect([code, sentence]).toEqual([code, expect.stringContaining('rebuild rendered-ast')]);
      }
    }
  });

  it('says nothing was written when an unstarted target has changed', () => {
    const unstarted = report('target-changed', { state: 'unstarted' });
    expect(lastLine(formatImportRunReport(unstarted, 'ja'))).toBe(
      '移行先が計画の作成時から変わっています。書込みは始まっていません。移行先を戻して同じ計画で再開するか、実行記録を破棄して計画を作り直してください。',
    );
    expect(lastLine(formatImportRunReport(unstarted, 'en'))).toBe(
      'The target no longer matches the plan. Nothing has been written. Restore the target and resume with the same plan, or discard the record and create a new plan.',
    );
  });

  it.each([
    ['writing', '同じ計画で実行を再開してください。', 'resume execution using the same plan.'],
    ['written', '同じ計画で実行を再開してください。', 'resume execution using the same plan.'],
  ] as const)('asks to restore a damaged bundle of a %s run, not the backup', (state, ja, en) => {
    const damaged = report('bundle-damaged', { state });
    expect(lastLine(formatImportRunReport(damaged, 'ja'))).toContain(`取り込みデータを元の内容に戻して${ja}`);
    expect(lastLine(formatImportRunReport(damaged, 'en'))).toContain(`restore the bundle to its original contents and ${en}`);
    expect(formatImportRunReport(damaged, 'ja')).not.toContain('バックアップ');
  });

  it('asks to check the state when it is unknown or absent', () => {
    const absent = buildImportRunReport(null, { runId: 'b'.repeat(24), code: 'run-missing', currentStop: null, claimState: null });
    expect(absent).toMatchObject({ runId: 'b'.repeat(24), state: 'absent', completedSteps: null, summary: null, finishingNeeded: false });
    expect(formatImportRunReport(absent, 'en')).toContain('check the state');
    expect(formatImportRunReport({ ...absent, state: 'unknown' }, 'ja')).toContain('状態を確認');
  });

  it('chooses the sentence by outcome, then stop, then completion', () => {
    const written = report(null, { state: 'written', completedSteps: 30, claim: null, lastStop: null });
    expect(written.finishingNeeded).toBe(true);
    for (const outcome of [undefined, 'written', 'verified'] as const) {
      expect(lastLine(formatImportRunReport(written, 'ja', outcome))).toContain('計画の保存と照合が完了しました');
      expect(lastLine(formatImportRunReport(written, 'en', outcome))).toContain('All planned data has been written and checked');
    }
    expect(lastLine(formatImportRunReport(written, 'ja', 'recovered'))).toBe('占有を解除しました。同じ計画で実行を再開してください。');
    expect(lastLine(formatImportRunReport(written, 'en', 'recovered'))).toBe('Claim recovered. Resume execution using the same plan.');
    expect(lastLine(formatImportRunReport(written, 'ja', 'discarded'))).toBe('未開始の記録を破棄しました。再計画できます。');
    expect(lastLine(formatImportRunReport(written, 'en', 'discarded'))).toBe('Unstarted record discarded. You can create a new plan.');
    const mismatch = { ...written, currentStop: { stepIndex: 1, code: 'target-changed' } };
    expect(lastLine(formatImportRunReport(mismatch, 'en'))).toContain('target-changed');
    const plain = report(null);
    expect(lastLine(formatImportRunReport(plain, 'en'))).toMatch(/^Claim: /);
  });

  it('shows the totals without bound counts and the progress with them', () => {
    const unknown = report(null);
    expect(formatImportRunReport(unknown, 'ja')).toContain('種類ごとの総数: ユーザー 5、ロール 2、所属 4、ページ 10、バージョン 18、ファイル 6');
    expect(formatImportRunReport(unknown, 'ja')).toContain('完了 12/30 step\n取り込み先: /imported\n取り込み元の plugin: markdown 1.0');
    expect(formatImportRunReport(unknown, 'ja')).not.toContain('件数・対象不明');
    expect(formatImportRunReport(unknown, 'en')).not.toContain('Counts and subject unknown');
    const absent = buildImportRunReport(null, { runId: 'b'.repeat(24), code: 'run-missing', currentStop: null, claimState: null });
    expect(formatImportRunReport(absent, 'ja')).toContain('件数・対象不明');
    expect(formatImportRunReport(absent, 'en')).toContain('Counts and subject unknown');

    const count = (done: number, total: number) => ({ done, total });
    const counts = {
      people: count(3, 5),
      roles: count(1, 2),
      memberships: count(0, 4),
      pages: count(2, 10),
      revisions: count(4, 18),
      files: count(2, 6),
    };
    const bound = buildImportRunReport(row(), { code: null, currentStop: null, claimState: 'running', bound: { counts, subject: null } });
    expect(formatImportRunReport(bound, 'ja')).toContain('ユーザー 3/5、ロール 1/2、所属 0/4、ページ 2/10、バージョン 4/18、ファイル 2/6');
    expect(formatImportRunReport(bound, 'en')).toContain('People 3 of 5, Roles 1 of 2, memberships 0 of 4, pages 2 of 10, revisions 4 of 18, files 2 of 6');
  });

  it('words the state and the claim for the Japanese screen only', () => {
    const states = [
      ['unstarted', '未開始'],
      ['writing', '書き込み中'],
      ['written', '書き込み済み (最終確認が残っています)'],
      ['complete', '完了'],
      ['absent', '記録なし'],
      ['unknown', '読み取れません'],
    ] as const;
    for (const [state, ja] of states) {
      const shown = { ...report(null), state };
      expect(formatImportRunReport(shown, 'ja')).toContain(`状態: ${ja}`);
      expect(formatImportRunReport(shown, 'en')).toContain(`State: ${state}`);
    }
    for (const [processState, ja] of [
      ['running', '(実行中)'],
      ['ended', '(終了済み)'],
      ['unknown', '(終了を確認できません)'],
    ] as const) {
      const held = buildImportRunReport(row(), { code: null, currentStop: null, claimState: processState });
      expect(formatImportRunReport(held, 'ja')).toContain(`(2026-12-01T00:00:00.000Z) ${ja}`);
      expect(formatImportRunReport(held, 'en')).toContain(`(started 2026-12-01T00:00:00.000Z) ${processState}`);
    }
  });

  it('says a completed run can be checked again only before rebuild rendered-ast, over the sentence of a written one', () => {
    const complete = report(null, { state: 'complete', completedSteps: 30, claim: null, lastStop: null });
    expect(complete.finishingNeeded).toBe(false);
    for (const outcome of [undefined, 'written', 'verified'] as const) {
      expect(lastLine(formatImportRunReport(complete, 'ja', outcome))).toBe(
        '取り込みは完了しています。`import verify` で確かめ直せるのは、`crowi-admin rebuild rendered-ast` を実行する前までです。',
      );
      expect(lastLine(formatImportRunReport(complete, 'en', outcome))).toBe(
        'The import is complete. You can check it again with `import verify` only until you run `crowi-admin rebuild rendered-ast`.',
      );
    }
  });

  it('names the page, or the person and Role, a stop is about', () => {
    const about = (subject: ImportRunReport['subject'], code: ImportRunCode) => lastLine(formatImportRunReport({ ...report(code), subject }, 'en'));
    expect(about({ targetId: 'x', path: '/a', name: null, roleName: null }, 'target-changed')).toContain('Page /a does not match the plan (target-changed)');
    expect(about({ targetId: 'x', path: null, name: 'alice', roleName: 'team' }, 'target-missing')).toContain('alice team does not match the plan');
    expect(about({ targetId: 'x', path: '/a', name: null, roleName: null }, 'storage-error')).toContain('Stopped (storage-error)');
  });

  it('escapes stored strings and keeps the token and secrets out of the text', () => {
    const hostile = report('claim-held', {
      summary: { ...row().summary, prefix: '/a\nforged', adapter: { name: 'n\u001b[31m', version: '1\r\t' } },
      claim: { active: true, token: TOKEN, host: 'h\u2028x', pid: 1, processStartedAt: '2026-12-01T00:00:00.000Z' },
    });
    for (const language of ['ja', 'en'] as const) {
      const text = formatImportRunReport({ ...hostile, subject: { targetId: 'x', path: '/p\nq', name: null, roleName: null } }, language);
      expect(text).toContain('/a\\nforged');
      expect(text).toContain('n\\u001b[31m');
      expect(text).toContain('h\\u2028x');
      expect(text).not.toContain('\u001b');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('1'.repeat(64));
    }
    expect(hostile.claim?.oldToken).toBe(TOKEN);
  });
});
