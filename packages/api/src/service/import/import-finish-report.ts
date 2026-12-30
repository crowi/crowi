/** The report of one finishing of a run and its sentences. Nothing here reads the database or a file. */
import type { Digest } from '@crowi/import-contract';
import type { ImportFinishProgress, ImportRunId } from 'src/repository/import-run-repository';
import type { FinishCheckSample, ImportFinishCheck, ImportFinishCheckId, ImportFinishCode } from './import-finish';
import { formatImportRunReport, type ImportReportLanguage, type ImportRunReport, type ImportRunSubject } from './import-run-report';
import { parseAccessDetails } from './plan-access-codec';
import { protectName } from './plan-access-input';
import type { AccessDetails } from './plan-access-types';
import { personUserId } from './plan-allocation';
import { ImportPlanError } from './plan-file';
import { safe } from './plan-report-text';
import type { ImportPlan, PlanCounts, TargetId } from './plan-types';

export type ImportFinishAction = 'render-and-start' | 'resume-writing' | 'repeat-final-check' | 'recover-claim' | 'restore-backup' | 'review-differences';

export type ImportFinishReport = Readonly<{
  runId: ImportRunId | null;
  prefix: string | null;
  buildVersion: string | null;
  versions: { bundle: string; contract: string; adapter: { name: string; version: string } } | null;
  planDigest: Digest | null;
  startupEligible: boolean;
  code: 'complete' | 'already-complete' | ImportFinishCode;
  progress: ImportFinishProgress | null;
  run: ImportRunReport;
  checks: readonly ImportFinishCheck[];
  counts: PlanCounts | null;
  steward: { roleId: TargetId; name: string; everyone: boolean } | null;
  searchSample: {
    pageId: TargetId;
    path: string;
    readerName: string;
    nonReaderName: string | null;
    nonReaderKind: 'active' | 'inactive' | 'absent';
  } | null;
  action: ImportFinishAction;
}>;

/** Codes of the claim and of the input, with what to do about each. */
const ACTIONS: Partial<Record<ImportFinishCode, ImportFinishAction>> = {
  'claim-held': 'recover-claim',
  'claim-abandoned': 'recover-claim',
  'claim-unknown': 'recover-claim',
  'claim-lost': 'recover-claim',
  'not-written': 'resume-writing',
  'different-build': 'repeat-final-check',
  'input-invalid': 'repeat-final-check',
  'target-unusable': 'repeat-final-check',
  'run-missing': 'repeat-final-check',
  'other-run-unfinished': 'repeat-final-check',
  'backlink-failed': 'repeat-final-check',
  'search-failed': 'repeat-final-check',
  'search-unavailable': 'repeat-final-check',
  'search-mismatch': 'repeat-final-check',
  'backlink-mismatch': 'repeat-final-check',
  'check-unavailable': 'repeat-final-check',
  'finish-incomplete': 'repeat-final-check',
  interrupted: 'repeat-final-check',
  'storage-error': 'repeat-final-check',
  'operation-busy': 'repeat-final-check',
  'target-operation-busy': 'repeat-final-check',
  'bundle-damaged': 'repeat-final-check',
};

/** A check that could not be made on a completed run is repeated; one that found a difference is reviewed. */
const REPEATED_ON_COMPLETE: ReadonlySet<ImportFinishCode> = new Set<ImportFinishCode>([
  'interrupted',
  'storage-error',
  'operation-busy',
  'target-operation-busy',
  'bundle-damaged',
  'check-unavailable',
  'search-failed',
  'search-unavailable',
]);

function actionOf(code: ImportFinishReport['code'], state: ImportRunReport['state'], checkFailed: boolean): ImportFinishAction {
  if (code === 'complete' || code === 'already-complete') return 'render-and-start';
  if (state === 'complete' && checkFailed && !REPEATED_ON_COMPLETE.has(code)) return 'review-differences';
  return ACTIONS[code] ?? 'restore-backup';
}

/** A finished plan holds the access of the final stage. */
function finalAccessOf(plan: Readonly<ImportPlan>): Extract<AccessDetails, { stage: 'final' }> {
  const details = parseAccessDetails(plan.permissions.value.details);
  if (details.stage !== 'final') throw new ImportPlanError('plan-io-invalid', 'relation', { field: 'permissions' });
  return details;
}

/** The names of the accounts the plan knows, by user id. */
function userNames(plan: Readonly<ImportPlan>): ReadonlyMap<TargetId, string> {
  const names = new Map<TargetId, string>(finalAccessOf(plan).facts.actors.map((actor) => [actor.userId, actor.name]));
  for (const entry of plan.people) names.set(personUserId(entry), entry.step.kind === 'person.create' ? entry.step.name : entry.step.expected.name);
  return names;
}

/** What a check failed on, as the pages, files and people of the plan name it. */
function subjectOf(plan: Readonly<ImportPlan>, targetId: TargetId): ImportRunSubject | null {
  const about = (path: string | null, name: string | null): ImportRunSubject => ({ targetId, path, name, roleName: null });
  const page = plan.pages.find((found) => found.pageId === targetId);
  if (page) return about(page.path, null);
  const attachment = plan.attachments.find((found) => found.attachmentId === targetId);
  if (attachment) return about(plan.pages.find((found) => found.ref === attachment.pageRef)?.path ?? null, protectName(attachment.fileName) || null);
  const user = userNames(plan).get(targetId);
  return user === undefined ? null : about(null, protectName(user) || null);
}

function sampleOf(plan: Readonly<ImportPlan>, sample: FinishCheckSample | null): ImportFinishReport['searchSample'] {
  const page = sample && plan.pages.find((found) => found.pageId === sample.pageId);
  if (!sample || !page) return null;
  const names = userNames(plan);
  // A name that is not shown is replaced by the id, which still says who it is.
  const nameOf = (userId: TargetId) => protectName(names.get(userId) ?? '') || userId;
  return {
    pageId: sample.pageId,
    path: page.path,
    readerName: nameOf(sample.readerId),
    nonReaderName: sample.nonReaderId === null ? null : nameOf(sample.nonReaderId),
    nonReaderKind: sample.nonReaderKind,
  };
}

function stewardOf(plan: Readonly<ImportPlan>): NonNullable<ImportFinishReport['steward']> {
  const { steward } = finalAccessOf(plan);
  return { roleId: steward.roleId, name: protectName(steward.name), everyone: steward.membership === 'implicit-all' };
}

export function buildImportFinishReport(
  input: Readonly<{
    plan: Readonly<ImportPlan> | null;
    planDigest: Digest | null;
    manifest: { schemaVersion: unknown; source: { contractVersion: string } } | null;
    buildVersion: string;
    code: ImportFinishReport['code'];
    run: ImportRunReport;
    checks: readonly ImportFinishCheck[];
    sample: FinishCheckSample | null;
    /** The claim was held, so the plan's own numbers describe this run. */
    claimed: boolean;
  }>,
): ImportFinishReport {
  const { plan, planDigest, manifest, buildVersion, code, run, checks, sample, claimed } = input;
  const failed = checks.find((check) => check.result === 'failed');
  const subject = plan && failed?.subjectId ? subjectOf(plan, failed.subjectId) : null;
  return {
    runId: run.runId,
    prefix: plan?.prefix ?? null,
    buildVersion: plan ? buildVersion : null,
    versions:
      plan && manifest
        ? {
            bundle: String(manifest.schemaVersion),
            contract: manifest.source.contractVersion,
            adapter: { name: plan.adapter.name, version: plan.adapter.version },
          }
        : null,
    planDigest,
    startupEligible: code === 'complete' || code === 'already-complete',
    code,
    progress: run.finishProgress,
    run: subject ? { ...run, subject } : run,
    checks,
    counts: claimed && plan ? plan.counts : null,
    steward: claimed && plan ? stewardOf(plan) : null,
    searchSample: plan ? sampleOf(plan, sample) : null,
    action: actionOf(code, run.state, failed !== undefined),
  };
}

// ---------------------------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------------------------

type Sentence = Readonly<{ ja: string; en: string }>;

const ALREADY_COMPLETE: Sentence = {
  ja: '取り込みは完了しています。`crowi-admin rebuild rendered-ast` と `crowi-admin rebuild backlink` がまだなら、済ませてから wiki を起動してください。`import verify` で確かめ直せるのは、`rebuild rendered-ast` を実行する前までです。',
  en: 'The import is complete. If you have not run `crowi-admin rebuild rendered-ast` and `crowi-admin rebuild backlink` yet, finish them before starting the wiki. You can check the import again with `import verify` only until you run `rebuild rendered-ast`.',
};

const DIFFERENCES: Sentence = {
  ja: '仕上げの後に `rebuild rendered-ast` を実行したか、ページが編集されていれば、違いが出るのは普通です。記録は完了のままです。',
  en: 'Differences are expected if you ran `rebuild rendered-ast` or pages were edited after the import finished. The run stays complete.',
};

const CHECK_LABELS: Record<ImportFinishCheckId, Sentence> = {
  V1: { ja: '保存内容と権限', en: 'saved data and permissions' },
  V2: { ja: '計画との対応', en: 'plan coverage' },
  V3: { ja: '現在のリンク先', en: 'current link destinations' },
  V4: { ja: '添付', en: 'attachments' },
  V5: { ja: 'ユーザーごとのページ一覧', en: 'page lists by user' },
  V6: { ja: '検索', en: 'search' },
};

const COUNT_ITEMS: readonly Readonly<{ of(counts: PlanCounts): number; ja(n: number): string; en(n: number): string }>[] = [
  { of: (c) => c.peopleCreate, ja: (n) => `作成したユーザー ${n} 人`, en: (n) => `users created: ${n}` },
  { of: (c) => c.peopleMap, ja: (n) => `対応付けたユーザー ${n} 人`, en: (n) => `users mapped: ${n}` },
  { of: (c) => c.rolesCreate, ja: (n) => `作成したロール ${n} 件`, en: (n) => `roles created: ${n}` },
  { of: (c) => c.rolesMap, ja: (n) => `対応付けたロール ${n} 件`, en: (n) => `roles mapped: ${n}` },
  { of: (c) => c.membershipAdd, ja: (n) => `追加した所属 ${n} 件`, en: (n) => `memberships added: ${n}` },
  { of: (c) => c.membershipAlready, ja: (n) => `既にあった所属 ${n} 件`, en: (n) => `memberships already present: ${n}` },
  { of: (c) => c.pageOrdinary + c.pagePortal, ja: (n) => `ページ ${n} 件`, en: (n) => `pages: ${n}` },
  { of: (c) => c.revisionsSelected, ja: (n) => `バージョン ${n} 件`, en: (n) => `revisions: ${n}` },
  { of: (c) => c.attachments, ja: (n) => `添付 ${n} 件`, en: (n) => `attachments: ${n}` },
];

/** The subject a sentence names in parentheses, or nothing when there is none. */
function parenthesized(report: ImportFinishReport, subjectId: TargetId | null | undefined): string {
  if (!subjectId) return '';
  const subject = report.run.subject?.targetId === subjectId ? report.run.subject : null;
  const words = [subject?.name, subject?.path].filter((part): part is string => !!part).map(safe);
  return ` (${words.length > 0 ? words.join(', ') : safe(subjectId)})`;
}

const searchFailed = (subject: string): Sentence => ({
  ja: `検索の確認に失敗しました${subject}。wiki を停止したまま検索の設定を確認し、同じ指定で crowi-admin import apply を繰り返してください。検索を作り直してから確認します。`,
  en: `The search check failed${subject}. Check the search settings and repeat crowi-admin import apply with the same inputs. The index is rebuilt before the check.`,
});
const backlinkFailed = (subject: string): Sentence => ({
  ja: `バックリンクの再構築か確認に失敗しました${subject}。同じ指定で crowi-admin import apply を繰り返してください。`,
  en: `Rebuilding or checking backlinks failed${subject}. Repeat crowi-admin import apply with the same inputs.`,
});
const SEARCH_BACKEND: Sentence = {
  ja: 'wiki のデータの書込みは済んでいます。検索の backend を直してから、同じ指定で crowi-admin import apply を繰り返してください。',
  en: 'The wiki data has been written. Fix the search backend, then repeat crowi-admin import apply with the same inputs.',
};

function writtenSentence(code: ImportFinishReport['code'], subject: string): Sentence {
  switch (code) {
    case 'search-failed':
    case 'search-unavailable':
      return SEARCH_BACKEND;
    case 'search-mismatch':
      return searchFailed(subject);
    case 'backlink-failed':
    case 'backlink-mismatch':
      return backlinkFailed(subject);
    case 'link-target-missing':
      return { ja: `本文のリンク先が見つかりません${subject}。`, en: `A link destination is missing${subject}.` };
    case 'blob-mismatch':
      return { ja: `添付の実物が計画と一致しません${subject}。`, en: `A stored attachment does not match the plan${subject}.` };
    case 'list-mismatch':
      return { ja: `ページ一覧が計画の権限と一致しません${subject}。`, en: `A page list does not match the planned access${subject}.` };
    case 'finish-incomplete':
      return {
        ja: '確認は通りましたが仕上げが終わっていません。同じ指定で crowi-admin import apply を実行してください。',
        en: 'The checks passed but finishing is not complete. Run crowi-admin import apply with the same inputs.',
      };
    default:
      return {
        ja: '確認に必要な読み取りに失敗しました。同じ指定で crowi-admin import apply を繰り返してください。',
        en: 'A read needed by the check failed. Repeat crowi-admin import apply with the same inputs.',
      };
  }
}

/** A completed run is not repaired by `apply`, so its sentences only speak of `verify`. */
function completeSentence(report: ImportFinishReport, language: ImportReportLanguage): string[] {
  const failed = report.checks.find((check) => check.result === 'failed');
  const label = CHECK_LABELS[failed?.id ?? 'V1'][language];
  if (report.code === 'search-failed' || report.code === 'search-unavailable' || report.code === 'check-unavailable') {
    return [
      language === 'ja'
        ? `${label}を確認できませんでした。原因を直してから \`import verify\` を繰り返してください (\`rebuild rendered-ast\` の前まで)。`
        : `Could not check: ${label}. Fix the cause and repeat \`import verify\` (only before \`rebuild rendered-ast\`).`,
    ];
  }
  const subject = parenthesized(report, failed?.subjectId);
  return [language === 'ja' ? `${label}の確認が通りませんでした${subject}。` : `Failed: ${label}${subject}.`, DIFFERENCES[language]];
}

function searchLine(report: ImportFinishReport): Sentence | null {
  const check = report.checks.find((found) => found.id === 'V6');
  if (check?.result === 'not-checked') {
    return check.reason === 'search-disabled'
      ? { ja: '検索が無効なため確認対象外です。', en: 'Search is disabled, so search was not checked.' }
      : { ja: 'ページが無いため検索は確認していません。', en: 'There are no pages, so search was not checked.' };
  }
  const sample = report.searchSample;
  if (check?.result !== 'passed' || !sample) return null;
  const path = safe(sample.path);
  const reader = safe(sample.readerName);
  const nonReader = safe(sample.nonReaderName ?? '');
  if (sample.nonReaderKind === 'active') {
    return {
      ja: `${reader} の検索に ${path} が現れ、${nonReader} の検索には現れないことを確認しました。`,
      en: `${reader} found ${path} in search and ${nonReader} did not.`,
    };
  }
  if (sample.nonReaderKind === 'inactive') {
    return {
      ja: `${reader} の検索に ${path} が現れました。有効な非読者がいないため、未有効の ${nonReader} が検索で閲覧できないことも確認しました。`,
      en: `${reader} found ${path} in search. There were no active non-readers, so the check also confirmed that ${nonReader}, whose account awaits activation, cannot find it.`,
    };
  }
  return {
    ja: `${reader} の検索に ${path} が現れました。読めないユーザーがいないため、存在しないユーザーの ID では現れないことを確認しました。`,
    en: `${reader} found ${path} in search. Everyone can read it, so the check confirmed that an unknown user ID cannot.`,
  };
}

/** The passed checks, one per line. The search has a sentence of its own on success, and is listed on failure. */
function passedLines(report: ImportFinishReport, language: ImportReportLanguage, success: boolean): string[] {
  return report.checks.flatMap(({ id, result, count }) => {
    if (result !== 'passed' || (success && id === 'V6') || (id === 'V4' && count === 0)) return [];
    const label = CHECK_LABELS[id][language];
    if (id !== 'V4') return [`- ${label}`];
    return [language === 'ja' ? `- ${label} ${count} 件` : `- ${label}: ${count}`];
  });
}

function countsLine(report: ImportFinishReport, language: ImportReportLanguage): string[] {
  const { counts } = report;
  if (!counts) return [];
  const parts = COUNT_ITEMS.flatMap((item) => {
    const n = item.of(counts);
    return n === 0 ? [] : [item[language](n)];
  });
  return parts.length === 0 ? [] : [parts.join(language === 'ja' ? '、' : ', ')];
}

function stewardLines(report: ImportFinishReport, language: ImportReportLanguage): string[] {
  const ja = language === 'ja';
  const { steward, counts } = report;
  if (!steward) return [];
  const role = steward.name ? safe(steward.name) : steward.roleId;
  let access: string;
  if (steward.everyone) {
    access = ja
      ? 'サインインしている全員が、取り込んだすべてのページを読んで管理できます。'
      : 'Everyone who is signed in can read and manage every imported page.';
  } else {
    access = ja
      ? `管理ロール ${role} のメンバーは、取り込んだすべてのページを読んで管理できます。`
      : `Members of the managing role ${role} can read and manage every imported page.`;
  }
  const created = counts?.peopleCreate ?? 0;
  if (created < 1) return [access];
  return [
    access,
    ja
      ? `新しく作ったユーザー ${created} 人は、管理画面で有効化するまでログインできません。`
      : `Newly created users who cannot sign in until an administrator activates them: ${created}.`,
  ];
}

function rebuildLines(report: ImportFinishReport, language: ImportReportLanguage): string[] {
  const ja = language === 'ja';
  const { progress } = report;
  if (!progress) return [];
  const lines: string[] = [];
  if (progress.backlink === 'done') lines.push(ja ? 'バックリンクの再構築が完了しました。' : 'Backlinks have been rebuilt.');
  if (progress.search === 'rebuilt') lines.push(ja ? '検索 index の再構築が完了しました。' : 'The search index has been rebuilt.');
  if (progress.search === 'not-applicable') lines.push(ja ? '検索 index の再構築はありません。' : 'There is no search index to rebuild.');
  if (progress.search === 'live-query') {
    lines.push(ja ? '検索は保存内容を直接読むので再構築は不要です。' : 'Search reads the saved data directly, so no rebuild is needed.');
  }
  return lines;
}

function nextSteps(report: ImportFinishReport, language: ImportReportLanguage): string[] {
  const ja = language === 'ja';
  const steps = [
    ja
      ? "crowi-admin rebuild rendered-ast を実行してください。最後に「Rebuild 'rendered-ast' complete.」と表示され、remainingEligible が 0 なら完了です。途中で止めた場合や 0 でない場合は、同じコマンドをもう一度実行してください。何度実行しても残るページは、読むときに表示を作るので、そのまま進めて構いません。"
      : 'Run crowi-admin rebuild rendered-ast. It is finished when the last line reads "Rebuild \'rendered-ast\' complete." and remainingEligible is 0. If you interrupted it or the number is not 0, run the same command again. Pages that still remain are rendered when they are read, so you can continue.',
    ja ? 'crowi-admin rebuild backlink を実行してください。' : 'Run crowi-admin rebuild backlink.',
    ja ? '2 が完了したら wiki を起動してください。' : 'Start the wiki once step 2 completes.',
    ...((report.counts?.peopleCreate ?? 0) < 1
      ? []
      : [
          ja
            ? '利用する取り込み済みのユーザーを管理画面で有効化してください。それまで新規登録を閉じたままにしてください。'
            : 'Activate the imported users who will use the wiki in user administration. Keep sign-up closed until then.',
        ]),
  ];
  return [
    ja ? 'wiki を停止したまま、次の順に進めてください。' : 'Keep the wiki stopped and follow these steps.',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
  ];
}

export function formatImportFinishReport(report: ImportFinishReport, language: ImportReportLanguage): string {
  const ja = language === 'ja';
  const { code, action, run } = report;
  if (code === 'already-complete') return ALREADY_COMPLETE[language];
  // The run's own codes keep the run's words, except when they only tell of a difference in a completed run.
  if (code !== 'complete' && run.code !== null && action !== 'review-differences') return formatImportRunReport(run, language);

  const success = code === 'complete';
  const complete = run.state === 'complete';
  const summary = [
    ...(report.prefix === null || report.runId === null
      ? []
      : [ja ? `取り込み先 ${safe(report.prefix)}、実行記録 ${report.runId}。` : `Destination ${safe(report.prefix)}, run ${report.runId}.`]),
    ...countsLine(report, language),
    ja
      ? '変更・省いたもの・閲覧範囲の一覧は、計画を作ったときの報告で確認できます。'
      : 'See the report from when you made the plan for the full list of changes, omissions and access.',
    ...stewardLines(report, language),
    ...rebuildLines(report, language),
  ];

  if (success) {
    const passed = passedLines(report, language, true);
    const search = searchLine(report);
    return [
      ja ? '取り込みと最終確認が完了しました。' : 'The import and its final checks are complete.',
      ...summary,
      ja ? '確認した項目:' : 'Checked:',
      ...passed,
      ...(search ? [search[language]] : []),
      ...nextSteps(report, language),
    ].join('\n');
  }

  let heading: string;
  if (complete) {
    heading = ja ? '取り込みは完了の記録がありますが、今回の確認は通りませんでした。' : 'The import is recorded as complete, but this check did not pass.';
  } else {
    heading = ja ? '取り込みの保存は完了しましたが、wiki はまだ起動できません。' : 'All planned data has been written, but the wiki cannot be started yet.';
  }
  const passed = passedLines(report, language, false);
  const failed = report.checks.find((check) => check.result === 'failed');
  return [
    heading,
    ...summary,
    ...(passed.length === 0 ? [] : [ja ? '確認できた項目:' : 'Passed:', ...passed]),
    ...(complete
      ? completeSentence(report, language)
      : [
          writtenSentence(code, parenthesized(report, failed?.subjectId))[language],
          ja
            ? '同じ計画の状態を復旧できない場合は DB と添付のバックアップを復元してください。'
            : 'If you cannot recover the state required by the same plan, restore the database and attachment backup.',
        ]),
  ].join('\n');
}
