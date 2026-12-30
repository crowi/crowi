/** The report of one import run and its sentences. Values come from one snapshot of the row; nothing here reads anything. */
import {
  IMPORT_COUNT_KINDS,
  type ImportClaim,
  type ImportCountKind,
  type ImportFinishProgress,
  type ImportRunId,
  type ImportRunRecord,
  type ImportRunState,
  type ImportRunSummary,
  type ImportStop,
} from 'src/repository/import-run-repository';
import type { ImportRunCode } from './maintenance';

export type ImportRunSubject = Readonly<{ targetId: string; path: string | null; name: string | null; roleName: string | null }>;

export type ImportClaimView = Readonly<{
  host: string;
  pid: number;
  processStartedAt: string;
  processState: 'running' | 'ended' | 'unknown';
  oldToken: string;
}>;

export type ImportRunReport = Readonly<{
  runId: ImportRunId | null;
  state: ImportRunState | 'absent' | 'unknown';
  completedSteps: number | null;
  totalSteps: number | null;
  counts: Readonly<Record<ImportCountKind, Readonly<{ done: number; total: number }>>> | null;
  lastStop: ImportStop | null;
  currentStop: ImportStop | null;
  subject: ImportRunSubject | null;
  summary: ImportRunSummary | null;
  claim: ImportClaimView | null;
  code: ImportRunCode | null;
  finishingNeeded: boolean;
  finishProgress: ImportFinishProgress | null;
}>;

export type ImportStatusReport = Readonly<{ runs: readonly ImportRunReport[] }>;

export type ImportRunOutcome = 'written' | 'verified' | 'recovered' | 'discarded';
export type ImportReportLanguage = 'ja' | 'en';

const claimView = (claim: ImportClaim, processState: ImportClaimView['processState']): ImportClaimView => ({
  host: claim.host,
  pid: claim.pid,
  processStartedAt: claim.processStartedAt,
  processState,
  oldToken: claim.token,
});

export function buildImportRunReport(
  row: ImportRunRecord | null,
  input: Readonly<{
    runId?: ImportRunId;
    code: ImportRunCode | null;
    currentStop: ImportStop | null;
    claimState: ImportClaimView['processState'] | null;
    bound?: Readonly<{ counts: ImportRunReport['counts']; subject: ImportRunSubject | null }>;
  }>,
): ImportRunReport {
  return {
    runId: row?.runId ?? input.runId ?? null,
    state: row?.state ?? 'absent',
    completedSteps: row?.completedSteps ?? null,
    totalSteps: row?.summary.totalSteps ?? null,
    counts: input.bound?.counts ?? null,
    lastStop: row?.lastStop ?? null,
    currentStop: input.currentStop,
    subject: input.bound?.subject ?? null,
    summary: row?.summary ?? null,
    claim: row?.claim ? claimView(row.claim, input.claimState ?? 'unknown') : null,
    code: input.code,
    finishingNeeded: row?.state === 'written',
    finishProgress: row?.finishProgress ?? null,
  };
}

/** Line breaks and control characters of stored strings must not restructure what an operator reads. */
const escapeText = (value: string): string =>
  value.replace(/[\p{Cc}\u2028\u2029]/gu, (char) => {
    if (char === '\n') return '\\n';
    if (char === '\r') return '\\r';
    if (char === '\t') return '\\t';
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });

const COUNT_LABELS: Record<ImportReportLanguage, Record<ImportCountKind, string>> = {
  ja: { people: 'ユーザー', roles: 'ロール', memberships: '所属', pages: 'ページ', revisions: 'バージョン', files: 'ファイル' },
  en: { people: 'People', roles: 'Roles', memberships: 'memberships', pages: 'pages', revisions: 'revisions', files: 'files' },
};

/** The Japanese words for the states; the English screen shows the stored value. */
const STATE_LABELS: Record<ImportRunReport['state'], string> = {
  unstarted: '未開始',
  writing: '書き込み中',
  written: '書き込み済み (最終確認が残っています)',
  complete: '完了',
  absent: '記録なし',
  unknown: '読み取れません',
};

const PROCESS_STATE_LABELS: Record<ImportClaimView['processState'], string> = {
  running: '(実行中)',
  ended: '(終了済み)',
  unknown: '(終了を確認できません)',
};

const countsLine = (language: ImportReportLanguage, value: (kind: ImportCountKind) => string): string =>
  IMPORT_COUNT_KINDS.map((kind) => `${COUNT_LABELS[language][kind]} ${value(kind)}`).join(language === 'ja' ? '、' : ', ');

function statusLines(report: ImportRunReport, language: ImportReportLanguage): string[] {
  const ja = language === 'ja';
  const lines: string[] = [];
  if (report.runId !== null) lines.push(`${ja ? '実行記録' : 'Run'} ${escapeText(report.runId)}`);
  lines.push(`${ja ? '状態' : 'State'}: ${ja ? STATE_LABELS[report.state] : report.state}`);
  if (report.completedSteps !== null && report.totalSteps !== null) {
    lines.push(ja ? `完了 ${report.completedSteps}/${report.totalSteps} step` : `${report.completedSteps} of ${report.totalSteps} steps done`);
  }
  const { summary, counts } = report;
  if (summary) {
    lines.push(`${ja ? '取り込み先' : 'Destination prefix'}: ${escapeText(summary.prefix)}`);
    lines.push(`${ja ? '取り込み元の plugin' : 'Source plugin'}: ${escapeText(summary.adapter.name)} ${escapeText(summary.adapter.version)}`);
  }
  if (counts) {
    lines.push(countsLine(language, (kind) => (ja ? `${counts[kind].done}/${counts[kind].total}` : `${counts[kind].done} of ${counts[kind].total}`)));
  } else if (summary) {
    lines.push(`${ja ? '種類ごとの総数' : 'Totals'}: ${countsLine(language, (kind) => String(summary.counts[kind]))}`);
  } else {
    lines.push(ja ? '件数・対象不明' : 'Counts and subject unknown');
  }
  if (report.lastStop) {
    const { stepIndex, code } = report.lastStop;
    const step = stepIndex === null ? '-' : String(stepIndex);
    lines.push(`${ja ? '最後の停止' : 'Last stop'}: step ${step} (${escapeText(code)})`);
  }
  if (report.claim) {
    const { host, pid, processStartedAt, processState } = report.claim;
    lines.push(
      ja
        ? `占有: ${escapeText(host)} のプロセス ${pid} (${escapeText(processStartedAt)}) ${PROCESS_STATE_LABELS[processState]}`
        : `Claim: process ${pid} on ${escapeText(host)} (started ${escapeText(processStartedAt)}) ${processState}`,
    );
  }
  return lines;
}

type NextAction = 'verify' | 'resume' | 'check';

const NEXT_ACTION: Record<ImportReportLanguage, Record<NextAction, string>> = {
  ja: { verify: '照合を再実行 (`rebuild rendered-ast` の前まで)', resume: '実行を再開', check: '状態を確認' },
  en: { verify: 'run verify again (only before `rebuild rendered-ast`)', resume: 'resume execution', check: 'check the state' },
};

const nextActionOf = (state: ImportRunReport['state']): NextAction => {
  if (state === 'complete') return 'verify';
  return state === 'unstarted' || state === 'writing' || state === 'written' ? 'resume' : 'check';
};

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

type Sentence = { ja: string; en: string };

const WRITTEN: Sentence = {
  ja: '計画の保存と照合が完了しました。検索とバックリンクの再構築、最終確認が残っています。wiki を停止したままにしてください。',
  en: 'All planned data has been written and checked. Rebuild search and backlinks and complete the final checks. Keep the wiki stopped.',
};

const COMPLETE: Sentence = {
  ja: '取り込みは完了しています。`import verify` で確かめ直せるのは、`crowi-admin rebuild rendered-ast` を実行する前までです。',
  en: 'The import is complete. You can check it again with `import verify` only until you run `crowi-admin rebuild rendered-ast`.',
};

/** The codes with a sentence of their own; null when the report lacks the values the sentence names. */
function codeSentence(code: string, report: ImportRunReport, next: Sentence): Sentence | null {
  const { claim, summary, completedSteps, totalSteps } = report;
  const holder = claim && {
    host: escapeText(claim.host),
    pid: claim.pid,
    startedAt: escapeText(claim.processStartedAt),
  };
  switch (code) {
    case 'interrupted':
      return {
        ja: `現在の処理を終えて中断しました。wiki を停止したまま同じ計画で${next.ja}してください。`,
        en: `Stopped after the current step. Keep the wiki stopped and ${next.en} using the same plan.`,
      };
    case 'claim-held':
      return (
        holder && {
          ja: `${holder.host} のプロセス ${holder.pid} (${holder.startedAt}) が占有を保持しています。終了を待ってください。`,
          en: `Process ${holder.pid} on ${holder.host} (started ${holder.startedAt}) holds the claim. Wait for it to finish.`,
        }
      );
    case 'claim-abandoned':
      return (
        holder && {
          ja: `${holder.host} のプロセス ${holder.pid} (${holder.startedAt}) は終了しましたが占有が残っています。I/O の停止を確認し、記録された占有を解除して占有者の計画で${next.ja}してください。`,
          en: `Process ${holder.pid} on ${holder.host} (started ${holder.startedAt}) has ended but its claim remains. Confirm I/O has stopped, recover the claim and ${next.en} using the holder’s plan.`,
        }
      );
    case 'claim-unknown':
      return (
        holder && {
          ja: `${holder.host} のプロセス ${holder.pid} (${holder.startedAt}) の終了を確認できません。元の host で終了と I/O の停止を確認し、占有を解除して占有者の計画で${next.ja}してください。`,
          en: `Could not confirm that process ${holder.pid} on ${holder.host} (started ${holder.startedAt}) has ended. Confirm termination and stopped I/O on the original host, recover the claim and ${next.en} using the holder’s plan.`,
        }
      );
    case 'different-build':
      return {
        ja: `計画の build と現在の build が異なります。計画を作成した build で${next.ja}してください。用意できない場合はバックアップを復元してください。`,
        en: `This build differs from the plan's build. Use the build that created the plan to ${next.en}, or restore the backup if it is unavailable.`,
      };
    case 'different-plan':
    case 'source-already-used':
      return {
        ja: '別の計画が記録されています。書込み開始前なら記録を破棄して再計画できます。開始済みならバックアップを復元してください。',
        en: 'A different plan is recorded. Discard the record and replan if writing has not started. Otherwise restore the backup.',
      };
    case 'other-run-unfinished': {
      if (!summary || completedSteps === null || totalSteps === null) return null;
      const prefix = escapeText(summary.prefix);
      const adapter = escapeText(summary.adapter.name);
      return {
        ja: `別の取り込みが終わっていません。先にその計画で最後まで終えるか、バックアップを復元してください (取り込み先 ${prefix}、${adapter}、完了 ${completedSteps}/${totalSteps} step)。`,
        en: `Another import is not finished. Finish it with its own plan first, or restore the backup (into ${prefix}, ${adapter}, ${completedSteps} of ${totalSteps} steps done).`,
      };
    }
    case 'restore-required':
      return {
        ja: '書込みが開始済みです。別の計画を使うにはバックアップを復元してください。',
        en: 'Writing has started. Restore the backup before using a different plan.',
      };
    case 'operation-busy':
      return {
        ja: `前の権限操作が完了していません。既存操作の lease の解放または期限を待ち、同じ計画で${next.ja}してください。`,
        en: `An earlier authorization operation is unfinished. Wait for its existing lease to clear or expire, then ${next.en} using the same plan.`,
      };
    case 'page-permission-model-required':
      return {
        ja: 'ページ権限モデルの有効化が完了していません。全 API を停止し、権限モデルへの移行と必要な修復を完了してから計画を作り直してください。',
        en: 'Page permission model activation is incomplete. Stop all API replicas, finish the authorization migration and required repairs, then create a new import plan.',
      };
    case 'target-changed':
      return report.state === 'unstarted'
        ? {
            ja: '移行先が計画の作成時から変わっています。書込みは始まっていません。移行先を戻して同じ計画で再開するか、実行記録を破棄して計画を作り直してください。',
            en: 'The target no longer matches the plan. Nothing has been written. Restore the target and resume with the same plan, or discard the record and create a new plan.',
          }
        : null;
    case 'bundle-damaged':
      return {
        ja: `取り込みデータ (bundle) が壊れているか欠けています。wiki を停止したまま、取り込みデータを元の内容に戻して同じ計画で${next.ja}してください。`,
        en: `The import bundle is damaged or incomplete. Keep the wiki stopped, restore the bundle to its original contents and ${next.en} using the same plan.`,
      };
    case 'target-operation-busy':
      return {
        ja: '未完了の権限変更を復旧してから取り込みを再開してください。',
        en: 'Recover the unfinished permission change before resuming the import.',
      };
    case 'input-invalid':
    case 'target-unusable':
      return {
        ja: `入力または移行先を確認できません (${code})。元の計画・bundle と停止手順を確認して再実行してください。開始済みで復旧不能ならバックアップを復元してください。`,
        en: `The input or target could not be validated (${code}). Check the original plan, bundle and maintenance procedure, then retry. If writing started and recovery is impossible, restore the backup.`,
      };
    case 'already-written':
      return report.state === 'complete'
        ? COMPLETE
        : { ja: `保存済みです。同じ計画で${next.ja}してください。`, en: `Data has been written. ${capitalize(next.en)} using the same plan.` };
    case 'not-written':
      return { ja: '保存が完了していません。同じ計画で続行してください。', en: 'Writing is incomplete. Continue with the same plan.' };
    default:
      return null;
  }
}

/** The sentence about the thing a step failed on, for a code without one of its own. */
function subjectSentence(code: string, subject: ImportRunSubject): Sentence | null {
  const safeCode = escapeText(code);
  if (subject.path !== null) {
    const path = escapeText(subject.path);
    return {
      ja: `ページ ${path} の保存状態が計画と一致しません。原因 ${safeCode} を確認してください。同じ計画の状態を復旧できなければバックアップを復元してください。`,
      en: `Page ${path} does not match the plan (${safeCode}). Check the cause. Restore the backup if the state required by the same plan cannot be recovered.`,
    };
  }
  const label = [subject.name, subject.roleName]
    .filter((part): part is string => part !== null)
    .map(escapeText)
    .join(' ');
  if (!label) return null;
  return {
    ja: `${label} の状態が計画と一致しません (${safeCode})。同じ計画に従って復旧するかバックアップを復元してください。`,
    en: `${label} does not match the plan (${safeCode}). Recover the state required by the same plan or restore the backup.`,
  };
}

function stopSentence(code: string, report: ImportRunReport, language: ImportReportLanguage): string {
  const action = nextActionOf(report.state);
  const next = { ja: NEXT_ACTION.ja[action], en: NEXT_ACTION.en[action] };
  const own = codeSentence(code, report, next);
  if (own) return own[language];
  const aboutSubject = code !== 'storage-error' && code !== 'claim-lost' && report.subject ? subjectSentence(code, report.subject) : null;
  if (aboutSubject) return aboutSubject[language];
  const safeCode = escapeText(code);
  return language === 'ja'
    ? `${safeCode} で停止しました。wiki を停止したまま状態を確認し、必要なら占有を解除して同じ計画で${next.ja}してください。照合不能ならバックアップを復元してください。`
    : `Stopped (${safeCode}). Keep the wiki stopped, check the state, recover the claim if needed, and ${next.en} using the same plan. Restore the backup if the state cannot be verified.`;
}

function sentenceOf(report: ImportRunReport, language: ImportReportLanguage, outcome: ImportRunOutcome | undefined): string | null {
  if (outcome === 'recovered') {
    const action = NEXT_ACTION[language][nextActionOf(report.state)];
    return language === 'ja' ? `占有を解除しました。同じ計画で${action}してください。` : `Claim recovered. ${capitalize(action)} using the same plan.`;
  }
  if (outcome === 'discarded') {
    return language === 'ja' ? '未開始の記録を破棄しました。再計画できます。' : 'Unstarted record discarded. You can create a new plan.';
  }
  const code = report.code ?? report.currentStop?.code;
  if (code) return stopSentence(code, report, language);
  if (report.state === 'complete') return COMPLETE[language];
  if (report.state === 'written' || outcome === 'written' || outcome === 'verified') return WRITTEN[language];
  return null;
}

/** The claim token is only for the machine-readable report: the text never carries it. */
export function formatImportRunReport(report: ImportRunReport, language: ImportReportLanguage, outcome?: ImportRunOutcome): string {
  const sentence = sentenceOf(report, language, outcome);
  return [...statusLines(report, language), ...(sentence === null ? [] : [sentence])].join('\n');
}
