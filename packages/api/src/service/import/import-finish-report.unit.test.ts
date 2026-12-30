/** The sentences of the finishing report and the next action it names, from reports put together by hand. */
import type { ImportRunState } from 'src/repository/import-run-repository';
import type { ImportFinishCheck, ImportFinishCheckId, ImportFinishCode } from './import-finish';
import { buildImportFinishReport, formatImportFinishReport, type ImportFinishReport } from './import-finish-report';
import type { ImportRunReport } from './import-run-report';
import type { ImportRunCode } from './maintenance';
import type { PlanCounts } from './plan-types';

const PLAN_DIGEST = '3'.repeat(64);
const TOKEN = '11111111-2222-4333-8444-555555555555';
const RUN_ID = 'a'.repeat(24);

const run = (state: ImportRunReport['state'], code: ImportRunCode | null = null): ImportRunReport => ({
  runId: RUN_ID,
  state,
  completedSteps: 30,
  totalSteps: 30,
  counts: null,
  lastStop: null,
  currentStop: code === null ? null : { stepIndex: null, code },
  subject: null,
  summary: {
    prefix: '/imported',
    adapter: { name: 'markdown', version: '1.0' },
    totalSteps: 30,
    counts: { people: 1, roles: 0, memberships: 0, pages: 2, revisions: 2, files: 1 },
  },
  claim: { host: 'host-a', pid: 77, processStartedAt: '2026-12-01T00:00:00.000Z', processState: 'ended', oldToken: TOKEN },
  code,
  finishingNeeded: state === 'written',
  finishProgress: null,
});

const ZERO = {
  peopleCreate: 0,
  peopleMap: 0,
  rolesCreate: 0,
  rolesMap: 0,
  membershipAdd: 0,
  membershipAlready: 0,
  pageOrdinary: 0,
  pagePortal: 0,
  revisionsSelected: 0,
  attachments: 0,
} as unknown as PlanCounts;

const IDS: readonly ImportFinishCheckId[] = ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'];

/** Every check before `failedId` passed, that one failed and the rest were not made. */
const checksFailing = (failedId: ImportFinishCheckId, reason: ImportFinishCode, subjectId: string | null = null): ImportFinishCheck[] =>
  IDS.map((id, at) => {
    if (at < IDS.indexOf(failedId)) return { id, result: 'passed', count: id === 'V4' ? 3 : 2, reason: null, subjectId: null };
    if (id === failedId) return { id, result: 'failed', count: 1, reason, subjectId };
    return { id, result: 'pending', count: null, reason: null, subjectId: null };
  });

const passedChecks = (v6: Partial<ImportFinishCheck> = {}, attachments = 3): ImportFinishCheck[] =>
  IDS.map((id) => ({ id, result: 'passed', count: id === 'V4' ? attachments : 2, reason: null, subjectId: null, ...(id === 'V6' ? v6 : {}) }));

const report = (over: Partial<ImportFinishReport> = {}): ImportFinishReport => ({
  runId: RUN_ID,
  prefix: '/imported',
  buildVersion: '2.6.0',
  versions: { bundle: '1', contract: '1.0', adapter: { name: 'markdown', version: '1.0' } },
  planDigest: PLAN_DIGEST,
  startupEligible: true,
  code: 'complete',
  progress: { backlink: 'done', search: 'rebuilt', finalCheck: 'done' },
  run: run('complete'),
  checks: passedChecks(),
  counts: { ...ZERO, peopleCreate: 2, rolesMap: 1, pageOrdinary: 2, pagePortal: 1, attachments: 3 },
  steward: { roleId: 'b'.repeat(24), name: 'Stewards', everyone: false },
  searchSample: { pageId: 'c'.repeat(24), path: '/imported/a', readerName: 'Alice', nonReaderName: 'Bob', nonReaderKind: 'active' },
  action: 'render-and-start',
  ...over,
});

const both = (value: ImportFinishReport) => [formatImportFinishReport(value, 'ja'), formatImportFinishReport(value, 'en')] as const;

describe('formatImportFinishReport (AC-15)', () => {
  it('words a success: destination, counts, access, rebuilds, checks and the steps left', () => {
    const [ja, en] = both(report());
    expect(ja.split('\n')).toEqual([
      '取り込みと最終確認が完了しました。',
      `取り込み先 /imported、実行記録 ${RUN_ID}。`,
      '作成したユーザー 2 人、対応付けたロール 1 件、ページ 3 件、添付 3 件',
      '変更・省いたもの・閲覧範囲の一覧は、計画を作ったときの報告で確認できます。',
      '管理ロール Stewards のメンバーは、取り込んだすべてのページを読んで管理できます。',
      '新しく作ったユーザー 2 人は、管理画面で有効化するまでログインできません。',
      'バックリンクの再構築が完了しました。',
      '検索 index の再構築が完了しました。',
      '確認した項目:',
      '- 保存内容と権限',
      '- 計画との対応',
      '- 現在のリンク先',
      '- 添付 3 件',
      '- ユーザーごとのページ一覧',
      'Alice の検索に /imported/a が現れ、Bob の検索には現れないことを確認しました。',
      'wiki を停止したまま、次の順に進めてください。',
      expect.stringMatching(/^1\. crowi-admin rebuild rendered-ast を実行してください。/),
      '2. crowi-admin rebuild backlink を実行してください。',
      '3. 2 が完了したら wiki を起動してください。',
      '4. 利用する取り込み済みのユーザーを管理画面で有効化してください。それまで新規登録を閉じたままにしてください。',
    ]);
    expect(en).toContain('The import and its final checks are complete.\nDestination /imported, run ');
    expect(en).toContain('users created: 2, roles mapped: 1, pages: 3, attachments: 3');
    expect(en).toContain('Members of the managing role Stewards can read and manage every imported page.');
    expect(en).toContain('- attachments: 3');
    expect(en).toContain('Alice found /imported/a in search and Bob did not.');
    expect(en).toContain('1. Run crowi-admin rebuild rendered-ast. It is finished when the last line reads "Rebuild \'rendered-ast\' complete."');
  });

  it('leaves out the empty counts, the file line, and the steps about new users', () => {
    const [ja, en] = both(report({ counts: ZERO, checks: passedChecks({}, 0), steward: { roleId: 'b'.repeat(24), name: '', everyone: true } }));
    expect(ja).toContain('サインインしている全員が、取り込んだすべてのページを読んで管理できます。');
    expect(en).toContain('Everyone who is signed in can read and manage every imported page.');
    for (const text of [ja, en]) {
      expect(text).not.toContain('添付 0');
      expect(text).not.toContain('attachments: 0');
      expect(text).not.toContain('4.');
    }
    expect(ja).not.toContain('有効化');
  });

  it('shows the id of a managing role whose name is not shown', () => {
    const [ja] = both(report({ steward: { roleId: 'b'.repeat(24), name: '', everyone: false } }));
    expect(ja).toContain(`管理ロール ${'b'.repeat(24)} のメンバーは`);
  });

  it.each<[string, Partial<ImportFinishReport>, string, string]>([
    [
      'an inactive non-reader',
      { searchSample: { pageId: 'c'.repeat(24), path: '/p', readerName: 'A', nonReaderName: 'C', nonReaderKind: 'inactive' } },
      'A の検索に /p が現れました。有効な非読者がいないため、未有効の C が検索で閲覧できないことも確認しました。',
      'A found /p in search. There were no active non-readers, so the check also confirmed that C, whose account awaits activation, cannot find it.',
    ],
    [
      'nobody who cannot read',
      { searchSample: { pageId: 'c'.repeat(24), path: '/p', readerName: 'A', nonReaderName: null, nonReaderKind: 'absent' } },
      'A の検索に /p が現れました。読めないユーザーがいないため、存在しないユーザーの ID では現れないことを確認しました。',
      'A found /p in search. Everyone can read it, so the check confirmed that an unknown user ID cannot.',
    ],
    [
      'no search',
      { searchSample: null, checks: passedChecks({ result: 'not-checked', reason: 'search-disabled' }) },
      '検索が無効なため確認対象外です。',
      'Search is disabled, so search was not checked.',
    ],
    [
      'no pages',
      { searchSample: null, checks: passedChecks({ result: 'not-checked', reason: 'no-pages' }) },
      'ページが無いため検索は確認していません。',
      'There are no pages, so search was not checked.',
    ],
  ])('words the search check with %s', (_name, over, ja, en) => {
    const [japanese, english] = both(report(over));
    expect(japanese).toContain(ja);
    expect(english).toContain(en);
  });

  it.each<[ImportFinishReport['progress'], string]>([
    [{ backlink: 'done', search: 'not-applicable', finalCheck: 'done' }, 'There is no search index to rebuild.'],
    [{ backlink: 'done', search: 'live-query', finalCheck: 'done' }, 'Search reads the saved data directly, so no rebuild is needed.'],
  ])('words the search rebuild %s', (progress, sentence) => {
    expect(formatImportFinishReport(report({ progress }), 'en')).toContain(sentence);
  });

  it('limits the second check of a finished import to before rebuild rendered-ast', () => {
    const [ja, en] = both(report({ code: 'already-complete', checks: [], counts: null, steward: null, searchSample: null }));
    expect(ja).toBe(
      '取り込みは完了しています。`crowi-admin rebuild rendered-ast` と `crowi-admin rebuild backlink` がまだなら、済ませてから wiki を起動してください。`import verify` で確かめ直せるのは、`rebuild rendered-ast` を実行する前までです。',
    );
    expect(en).toBe(
      'The import is complete. If you have not run `crowi-admin rebuild rendered-ast` and `crowi-admin rebuild backlink` yet, finish them before starting the wiki. You can check the import again with `import verify` only until you run `rebuild rendered-ast`.',
    );
    // A success does not send the operator back to verify after the rebuild.
    for (const text of both(report())) expect(text).not.toContain('import verify');
  });

  it('words a failure of a written run with the passed checks, the code and the backup', () => {
    const failing = report({
      startupEligible: false,
      code: 'list-mismatch',
      action: 'restore-backup',
      run: { ...run('written'), subject: { targetId: 'u1', path: null, name: 'Carol', roleName: null } },
      checks: checksFailing('V5', 'list-mismatch', 'u1'),
      searchSample: null,
      progress: { backlink: 'done', search: 'rebuilt', finalCheck: 'pending' },
    });
    const [ja, en] = both(failing);
    expect(ja.split('\n')[0]).toBe('取り込みの保存は完了しましたが、wiki はまだ起動できません。');
    expect(ja).toContain('確認できた項目:\n- 保存内容と権限\n- 計画との対応\n- 現在のリンク先\n- 添付 3 件\nページ一覧が計画の権限と一致しません (Carol)。');
    expect(ja.split('\n').at(-1)).toBe('同じ計画の状態を復旧できない場合は DB と添付のバックアップを復元してください。');
    expect(en).toContain('A page list does not match the planned access (Carol).');
    expect(en).toContain('All planned data has been written, but the wiki cannot be started yet.');
    expect(ja).not.toContain('import verify');
  });

  it.each<[ImportFinishCode, string, string]>([
    [
      'search-failed',
      'wiki のデータの書込みは済んでいます。検索の backend を直してから、同じ指定で crowi-admin import apply を繰り返してください。',
      'The wiki data has been written. Fix the search backend, then repeat crowi-admin import apply with the same inputs.',
    ],
    [
      'search-unavailable',
      'wiki のデータの書込みは済んでいます。検索の backend を直してから、同じ指定で crowi-admin import apply を繰り返してください。',
      'Fix the search backend',
    ],
    ['search-mismatch', '検索の確認に失敗しました。wiki を停止したまま', 'The search check failed. Check the search settings'],
    ['backlink-failed', 'バックリンクの再構築か確認に失敗しました。', 'Rebuilding or checking backlinks failed.'],
    ['backlink-mismatch', 'バックリンクの再構築か確認に失敗しました。', 'Rebuilding or checking backlinks failed.'],
    ['link-target-missing', '本文のリンク先が見つかりません。', 'A link destination is missing.'],
    ['blob-mismatch', '添付の実物が計画と一致しません。', 'A stored attachment does not match the plan.'],
    ['check-unavailable', '確認に必要な読み取りに失敗しました。同じ指定で', 'A read needed by the check failed.'],
    ['finish-incomplete', '確認は通りましたが仕上げが終わっていません。', 'The checks passed but finishing is not complete.'],
  ])('words %s of a written run', (code, ja, en) => {
    const [japanese, english] = both(report({ startupEligible: false, code, action: 'repeat-final-check', run: run('written'), checks: [] }));
    expect(japanese).toContain(ja);
    expect(english).toContain(en);
    expect(japanese).not.toContain('確認できた項目:');
  });

  it('keeps the run’s own words for a run code, except for a difference on a completed run', () => {
    const interrupted = report({ startupEligible: false, code: 'interrupted', action: 'repeat-final-check', run: run('written', 'interrupted') });
    expect(formatImportFinishReport(interrupted, 'ja')).toContain('同じ計画で実行を再開してください。');
    const changed = report({
      startupEligible: false,
      code: 'target-changed',
      action: 'review-differences',
      run: run('complete', 'target-changed'),
      checks: checksFailing('V1', 'target-changed', 'd'.repeat(24)),
    });
    const [ja, en] = both(changed);
    expect(ja).toContain('取り込みは完了の記録がありますが、今回の確認は通りませんでした。');
    expect(ja).toContain(`保存内容と権限の確認が通りませんでした (${'d'.repeat(24)})。`);
    expect(ja).toContain('仕上げの後に `rebuild rendered-ast` を実行したか、ページが編集されていれば、違いが出るのは普通です。記録は完了のままです。');
    expect(ja).not.toContain('バックアップ');
    expect(en).toContain('Differences are expected if you ran `rebuild rendered-ast` or pages were edited after the import finished.');
  });

  it.each<[ImportFinishCode, ImportFinishCheckId]>([
    ['search-failed', 'V6'],
    ['search-unavailable', 'V6'],
    ['check-unavailable', 'V3'],
  ])('asks to repeat verify before the rebuild when a completed run could not be checked (%s)', (code, id) => {
    const [ja, en] = both(
      report({ startupEligible: false, code, action: 'repeat-final-check', run: run('complete'), checks: checksFailing(id, code), searchSample: null }),
    );
    expect(ja).toContain('確認できませんでした。原因を直してから `import verify` を繰り返してください (`rebuild rendered-ast` の前まで)。');
    expect(en).toContain('Fix the cause and repeat `import verify` (only before `rebuild rendered-ast`).');
    expect(ja).not.toContain('違いが出るのは普通');
    expect(ja).not.toContain('import apply');
  });

  it('escapes paths and keeps hashes, the token and the plan digest out of the text', () => {
    const hostile = report({
      prefix: '/a\nforged',
      searchSample: { pageId: 'c'.repeat(24), path: '/x\u001b[31m', readerName: 'r\ny', nonReaderName: null, nonReaderKind: 'absent' },
    });
    for (const text of both(hostile)) {
      expect(text).toContain('/a\\u000aforged');
      expect(text).toContain('/x\\u001b[31m');
      expect(text).not.toContain('\u001b');
      expect(text).not.toContain(PLAN_DIGEST);
      expect(text).not.toContain(TOKEN);
    }
  });
});

describe('the action of a finishing report', () => {
  const actionOf = (code: ImportFinishCode | 'complete' | 'already-complete', state: ImportRunState | 'unknown', checks: ImportFinishCheck[] = []) =>
    buildImportFinishReport({
      plan: null,
      planDigest: null,
      manifest: null,
      buildVersion: 'b',
      code,
      run: run(state),
      checks,
      sample: null,
      claimed: false,
    });

  it.each<[ImportFinishReport['action'], readonly ImportFinishCode[]]>([
    ['recover-claim', ['claim-held', 'claim-abandoned', 'claim-unknown', 'claim-lost']],
    ['resume-writing', ['not-written']],
    ['restore-backup', ['restore-required', 'different-plan', 'source-already-used', 'run-invalid', 'page-permission-model-required']],
    ['restore-backup', ['link-target-missing', 'blob-mismatch', 'list-mismatch', 'target-changed', 'page-path-conflict', 'target-missing']],
    ['repeat-final-check', ['different-build', 'input-invalid', 'target-unusable', 'run-missing', 'other-run-unfinished']],
    ['repeat-final-check', ['backlink-failed', 'search-failed', 'search-unavailable', 'search-mismatch', 'backlink-mismatch', 'check-unavailable']],
    ['repeat-final-check', ['finish-incomplete', 'interrupted', 'storage-error', 'operation-busy', 'target-operation-busy', 'bundle-damaged']],
  ])('is %s for the codes of a written run', (action, codes) => {
    for (const code of codes) expect([code, actionOf(code, 'written').action]).toEqual([code, action]);
  });

  it('reviews differences of a completed run only for a failed check that could be made', () => {
    for (const code of ['list-mismatch', 'blob-mismatch', 'search-mismatch', 'backlink-mismatch', 'link-target-missing', 'target-changed'] as const) {
      expect(actionOf(code, 'complete', checksFailing('V5', code)).action).toBe('review-differences');
    }
    for (const code of ['check-unavailable', 'search-failed', 'search-unavailable', 'storage-error'] as const) {
      expect(actionOf(code, 'complete', checksFailing('V5', code)).action).toBe('repeat-final-check');
    }
    expect(actionOf('claim-held', 'complete').action).toBe('recover-claim');
    expect(actionOf('target-changed', 'complete').action).toBe('restore-backup');
  });

  it('is startup eligible only for complete and already-complete', () => {
    expect(actionOf('complete', 'complete')).toMatchObject({ startupEligible: true, action: 'render-and-start' });
    expect(actionOf('already-complete', 'complete')).toMatchObject({ startupEligible: true, action: 'render-and-start' });
    expect(actionOf('finish-incomplete', 'written')).toMatchObject({ startupEligible: false });
  });
});
