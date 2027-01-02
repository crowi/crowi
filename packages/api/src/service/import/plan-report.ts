/**
 * What the operator reads about a plan: the machine-readable projections of the validator and of the plan's facts, and
 * the fixed ja / en text. Nothing here takes a body, an address, an email or a driver error.
 */
import { UserPublicStatus } from '@crowi/api-contract';
import type { StreamKind, ValidationDiagnosticSummary, ValidationReport } from '@crowi/import-contract';
import type { Level } from './access-types';
import type { BodyPreparationCode } from './body-rewrite';
import { changeListLines, formatImportAccessReport, type KnownPages } from './plan-access-report';
import { compareUtf8 } from './plan-allocation';
import {
  formatSize,
  LEVEL_PLAIN,
  LEVEL_RANK,
  listed,
  PAGE_LIMIT,
  type PlanLanguage,
  particle,
  personLabel,
  plural,
  refusedRows,
  safe,
  titled,
  type Words,
} from './plan-report-text';
import type { AcceptKinds, ImportPlanReport, IssueSubject, PlanCounts, PlanIssue, PlanLoss, ProtectedValidationReport } from './plan-types';

export type { PlanLanguage } from './plan-report-text';

// ---------------------------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------------------------

/** The diagnostic fields that are identifiers, closed values and digests. */
function projectSummary(source: ValidationDiagnosticSummary): ValidationDiagnosticSummary {
  const { id, code, severity, disposition, decisionScope, subject, scope, sourceRef, location } = source;
  const { omittedDataKind, sourceLocationDigest, conversionPolicyDigest } = source;
  return {
    id,
    code,
    severity,
    disposition,
    decisionScope,
    subject,
    scope,
    ...(sourceRef !== undefined && { sourceRef }),
    ...(location !== undefined && { location: { start: location.start, end: location.end, unit: location.unit } }),
    ...(omittedDataKind !== undefined && { omittedDataKind }),
    ...(sourceLocationDigest !== undefined && { sourceLocationDigest }),
    ...(conversionPolicyDigest !== undefined && { conversionPolicyDigest }),
  };
}

export function projectValidationReport(report: ValidationReport): ProtectedValidationReport {
  return {
    status: report.status,
    phase: report.phase,
    issues: report.issues.map(({ code, context }) => {
      const { stream, line, field, limit, ref, diagnosticId } = context;
      return {
        code,
        context: {
          ...(stream !== undefined && { stream }),
          ...(line !== undefined && { line }),
          ...(field !== undefined && { field }),
          ...(limit !== undefined && { limit }),
          ...(ref !== undefined && { ref }),
          ...(diagnosticId !== undefined && { diagnosticId }),
        },
      };
    }),
    issueCount: report.issueCount,
    issuesTruncated: report.issuesTruncated,
    diagnosticCountsComplete: report.diagnosticCountsComplete,
    diagnosticCountsByCode: report.diagnosticCountsByCode.map(({ code, count }) => ({ code, count })),
    warnings: report.warnings.map(projectSummary),
    warningCount: report.warningCount,
    warningsTruncated: report.warningsTruncated,
    losses: report.losses.map(projectSummary),
    lossCount: report.lossCount,
    lossesTruncated: report.lossesTruncated,
    requiredDecisions: report.requiredDecisions.map(projectSummary),
    requiredDecisionCount: report.requiredDecisionCount,
    acceptedExtractionDecisions: report.acceptedExtractionDecisions.map((decision) => ({ ...projectSummary(decision), action: decision.action })),
    acceptedExtractionDecisionCount: report.acceptedExtractionDecisionCount,
    acceptedExtractionDecisionsTruncated: report.acceptedExtractionDecisionsTruncated,
    bundleDigest: report.bundleDigest,
    capabilities: report.capabilities,
    counts: report.counts,
    blobCount: report.blobCount,
  };
}

const subjectRefs = (issue: PlanIssue): string => issue.refs.join('\0');

/** Every issue with its subjects filled in, in byte order of (code, refs, field, reason). */
export function collectPlanIssues(issues: readonly PlanIssue[], subjectsOf: (issue: PlanIssue) => readonly IssueSubject[]): PlanIssue[] {
  const key = (issue: PlanIssue) => [issue.code, subjectRefs(issue), issue.field ?? '', issue.reason ?? '', issue.diagnosticId ?? ''];
  return issues
    .map((issue) => ({ issue: { ...issue, subjects: subjectsOf(issue) }, key: key(issue) }))
    .sort((a, b) => a.key.reduce((order, part, i) => order || compareUtf8(part, b.key[i]), 0))
    .map(({ issue }) => issue);
}

export type ReportCounts = { -readonly [K in keyof PlanCounts]: PlanCounts[K] | null };

export type PlanCountFacts = Readonly<{
  source: Readonly<Record<StreamKind, number>>;
  people?: readonly Readonly<{ step: Readonly<{ kind: string }> }>[];
  roles?: readonly Readonly<{ step: Readonly<{ kind: string }> }>[];
  memberships?: readonly Readonly<{ step: Readonly<{ disposition: 'add' | 'already-member' }> }>[];
  pages?: readonly Readonly<{ ref: string; pageKind: 'ordinary' | 'portal' }>[];
  revisionsSelected?: number;
  revisionsExcluded?: number;
  attachments?: number;
  explicitPolicies?: number;
  steps?: number;
  sourceBodyBytes?: number;
  selectedSourceBodyBytes?: number;
  preparedBodyBytes?: number;
  uniqueBundleBlobBytes?: number;
  targetOriginalBlobBytes?: number;
}>;

/** A count that is not settled yet is null, never zero. */
export function calculatePlanCounts(facts: PlanCountFacts): ReportCounts {
  const count = <T>(items: readonly T[] | undefined, keep: (item: T) => boolean): number | null => (items === undefined ? null : items.filter(keep).length);
  const known = (value: number | undefined): number | null => value ?? null;
  return {
    source: facts.source,
    peopleCreate: count(facts.people, ({ step }) => step.kind === 'person.create'),
    peopleMap: count(facts.people, ({ step }) => step.kind === 'person.map'),
    rolesCreate: count(facts.roles, ({ step }) => step.kind === 'role.create'),
    rolesMap: count(facts.roles, ({ step }) => step.kind === 'role.map'),
    membershipAdd: count(facts.memberships, ({ step }) => step.disposition === 'add'),
    membershipAlready: count(facts.memberships, ({ step }) => step.disposition === 'already-member'),
    pageOrdinary: count(facts.pages, (page) => page.pageKind === 'ordinary'),
    pagePortal: count(facts.pages, (page) => page.pageKind === 'portal'),
    helperPages: count(facts.pages, (page) => page.ref === 'helper/root'),
    revisionsSelected: known(facts.revisionsSelected),
    revisionsExcluded: known(facts.revisionsExcluded),
    attachments: known(facts.attachments),
    explicitPolicies: known(facts.explicitPolicies),
    steps: known(facts.steps),
    sourceBodyBytes: known(facts.sourceBodyBytes),
    selectedSourceBodyBytes: known(facts.selectedSourceBodyBytes),
    preparedBodyBytes: known(facts.preparedBodyBytes),
    uniqueBundleBlobBytes: known(facts.uniqueBundleBlobBytes),
    targetOriginalBlobBytes: known(facts.targetOriginalBlobBytes),
  };
}

// ---------------------------------------------------------------------------------------------
// Fixed text
// ---------------------------------------------------------------------------------------------

const subjectText = (subject: IssueSubject, language: PlanLanguage): string => {
  if (subject.kind === 'page') return titled(subject, language);
  const ref = subject.ref === null ? '' : safe(subject.ref);
  return subject.name === null ? ref : `${safe(subject.name)} (${ref})`;
};

/** The pages a set of rows belongs to, most rows first, then by reference. */
function byPage(rows: readonly Readonly<{ subjects: readonly IssueSubject[]; count: number }>[]): { subject: IssueSubject; count: number }[] {
  const pages = new Map<string, { subject: IssueSubject; count: number }>();
  for (const { subjects, count } of rows) {
    const subject = subjects.find((candidate) => candidate.kind === 'page') ?? subjects[0];
    if (!subject) continue;
    const key = subject.ref ?? '';
    const entry = pages.get(key) ?? { subject, count: 0 };
    entry.count += count;
    pages.set(key, entry);
  }
  return [...pages.values()].sort((a, b) => b.count - a.count || compareUtf8(a.subject.ref ?? '', b.subject.ref ?? ''));
}

type DecisionKind = keyof AcceptKinds | 'refusedFiles';

const ACCEPT_ORDER: readonly DecisionKind[] = [
  'unresolvedLinks',
  'lostFragments',
  'emptyBodies',
  'missingParents',
  'missingAuthors',
  'conversionLosses',
  'omittedData',
  'sourceAddresses',
  'refusedFiles',
];

const ACCEPT_VALUES: Record<DecisionKind, string> = {
  unresolvedLinks: 'text',
  lostFragments: 'drop',
  emptyBodies: 'note',
  missingParents: 'root',
  missingAuthors: 'missing-person',
  conversionLosses: 'accept',
  omittedData: 'accept',
  sourceAddresses: 'keep',
  refusedFiles: 'leave-out',
};

/** Each pending kind: its title, and what its value of the mapping file does. */
const DECISION_KINDS: Record<DecisionKind, Readonly<{ title: Record<PlanLanguage, (n: number) => string>; effect: Words }>> = {
  unresolvedLinks: {
    title: { ja: (n) => `つなぎ先が分からないリンク ${n} 件`, en: (n) => `${plural(n, 'link', 'links')} whose target is unknown` },
    effect: { ja: 'で、リンクを文字にします', en: 'turns the links into text' },
  },
  lostFragments: {
    title: { ja: (n) => `移し先の見出しが決まらないリンク ${n} 件`, en: (n) => `${plural(n, 'link', 'links')} whose heading cannot be kept` },
    effect: { ja: 'で、見出しの指定を外します', en: 'drops the heading targets' },
  },
  emptyBodies: {
    title: { ja: (n) => `本文が空のバージョン ${n} 件`, en: (n) => `${plural(n, 'revision', 'revisions')} without text` },
    effect: { ja: 'で、空のバージョンに説明を入れます', en: 'adds a note to the empty revisions' },
  },
  missingParents: {
    title: { ja: (n) => `親ページが無いページ ${n} 件`, en: (n) => `${plural(n, 'page', 'pages')} without a parent` },
    effect: {
      ja: 'で、取り込み先の直下に置きます ("preserve-path" はフォルダの階層を保ちます)',
      en: 'puts them under the destination ("preserve-path" keeps the folders)',
    },
  },
  missingAuthors: {
    title: { ja: (n) => `著者の無い記録 ${n} 件`, en: (n) => `${plural(n, 'record', 'records')} without an author` },
    effect: { ja: 'で、著者を「不明な著者」にします', en: 'gives them an unknown author' },
  },
  conversionLosses: {
    title: { ja: (n) => `承認が必要な変換の損失 ${n} 件`, en: (n) => `${plural(n, 'conversion loss', 'conversion losses')} to approve` },
    effect: { ja: 'で、欠けるか形が変わったまま取り込みます', en: 'imports them missing or changed' },
  },
  omittedData: {
    title: { ja: (n) => `取り込まれないデータ ${n} 件`, en: (n) => `${plural(n, 'omitted data entry', 'omitted data entries')}` },
    effect: { ja: 'で、そのデータを省きます', en: 'leaves that data out' },
  },
  sourceAddresses: {
    title: {
      ja: (n) => `元の wiki のアドレスが残るバージョン ${n} 件`,
      en: (n) => `${plural(n, 'revision', 'revisions')} keeping an address of the source wiki`,
    },
    effect: { ja: 'で、元のアドレスを本文に残します', en: 'keeps the addresses in the text' },
  },
  refusedFiles: {
    title: { ja: (n) => `保存できない添付 ${n} 件`, en: (n) => `${plural(n, 'attachment', 'attachments')} that cannot be stored` },
    effect: { ja: 'で、その添付を取り込みません', en: 'leaves those files out' },
  },
};

type Text = Record<PlanLanguage, (issue: PlanIssue) => string>;

const fixed = (ja: string, en: string): Text => ({ ja: () => ja, en: () => en });

const where = (issue: PlanIssue, language: PlanLanguage): string => issue.subjects.map((subject) => subjectText(subject, language)).join(', ');

const sizeOf = (value: number | undefined, language: PlanLanguage): string =>
  value === undefined ? (language === 'ja' ? '不明' : 'unknown') : formatSize(value);

/** Fixed text of the codes a revision's conversion reports (B7). */
const BODY_TEXT: Partial<Record<BodyPreparationCode, Text>> = {
  'body-input-mismatch': fixed(
    '封印済み bundle と参照の計画が一致しません。bundle を再検査し、同じ digest の入力で計画し直してください。',
    'The sealed bundle and reference plan disagree. Revalidate the bundle and replan using the same digest.',
  ),
  'link-decision-missing': fixed(
    'このリンクの宛先または見出しを移せません。対応付けファイルの "accept" に "unresolvedLinks" か "lostFragments" を、1 件だけなら "except" に書いてください。',
    'This link or heading cannot be transferred. Add "unresolvedLinks" or "lostFragments" to "accept" in the mapping file, or a single entry to "except".',
  ),
  'source-address-visible': fixed(
    '元の wiki のアドレスが本文の文字として残ります。残してよければ、対応付けファイルの "accept" に "sourceAddresses": "keep" と書いてください (全ページに適用されます)。残せない場合は取得元の本文を直してください。',
    'An address of the source wiki stays visible in the text. If that is acceptable, add "sourceAddresses": "keep" to "accept" in the mapping file (it applies to every page); otherwise correct the source text.',
  ),
  'empty-body-decision': fixed(
    '元のバージョンに本文がありません。対応付けファイルの "accept" に "emptyBodies": "note" と書いてください。',
    'The source revision is empty. Add "emptyBodies": "note" to "accept" in the mapping file.',
  ),
  'body-rewrite-mismatch': fixed(
    'このバージョンの本文を安全に変換できませんでした。該当箇所のリンクまたは記法を取得元で修正し、再封印して計画してください。',
    'Correct the indicated link or syntax in the extraction, reseal and replan.',
  ),
  'body-too-large': {
    ja: (i) => `本文 ${sizeOf(i.observed, 'ja')} が上限 ${sizeOf(i.limit, 'ja')} を超えました。本文の構成を見直して再封印してください。`,
    en: (i) => `Body size ${sizeOf(i.observed, 'en')} exceeds ${sizeOf(i.limit, 'en')}. Restructure and reseal the content.`,
  },
  'body-meta-too-large': {
    ja: (i) => `本文とメタデータ ${sizeOf(i.observed, 'ja')} が上限 ${sizeOf(i.limit, 'ja')} を超えました。本文の構成を見直して再封印してください。`,
    en: (i) => `Body and metadata size ${sizeOf(i.observed, 'en')} exceeds ${sizeOf(i.limit, 'en')}. Restructure and reseal the content.`,
  },
  'body-prepare-failed': fixed(
    'このバージョンの準備に失敗しました。再検査、記法の修正、再封印を行ってください。',
    'Revision preparation failed. Revalidate, correct syntax and reseal.',
  ),
};

const originalBodyGuide = (ref: string, language: PlanLanguage): string => {
  const selector = `{"ref":${JSON.stringify(ref)},"action":"original"}`;
  return language === 'ja'
    ? `このバージョンは、対応付けファイルの "except" に ${selector} を書くと、元の文章をそのまま載せて取り込めます。そのバージョンのリンクはクリックできなくなり、元のアドレスは本文に残ります。過去のバージョンは、過去のバージョンを含めない選択もできます。`
    : `You can import this revision with its original text by adding ${selector} to "except" in the mapping file. Its links will not be clickable, and source addresses stay in the text. A past revision can also be left out by excluding page history.`;
};

const TOO_LARGE_GUIDE: Record<PlanLanguage, string> = {
  ja: '元の文章をそのまま載せる形でも上限を超えるため取り込めません。過去のバージョンは、過去のバージョンを含めない選択で除外してください。現在のバージョンは、取得元で本文を分けて再封印してください。',
  en: 'This revision exceeds the limit even with its original text. Leave out past revisions by excluding page history; split a current revision at the source and reseal.',
};

const NOT_READY: Record<string, Text> = {
  identity: fixed('この wiki の識別子が初期化されていません。初期化してください。', 'The identifier of this wiki is not initialized. Initialize it.'),
  activation: fixed(
    '権限の切替が完了していません。対象バージョンへ更新し、権限切替の手順を実行してください。',
    'The authorization cutover is not complete. Update to the target version and run the cutover procedure.',
  ),
  migration: fixed('未適用の migration があります。migration を適用してください。', 'A migration is pending. Apply it.'),
  search: fixed(
    '検索の driver を登録できません。runner の設定と plugin を直してください。',
    'The search driver cannot be registered. Fix the runner configuration and plugins.',
  ),
  root: fixed(
    'Wiki 全体の既定の権限が壊れています。管理者が権限・履歴を復旧してください。',
    'The wiki-wide default permission is damaged. Have an administrator recover permissions and history.',
  ),
  everyone: fixed(
    '全員を表すロールが壊れています。管理者が復旧してください。',
    'The role that stands for everyone is damaged. Have an administrator recover it.',
  ),
  gate: fixed('権限の変更が処理中です。管理者が保守停止中に復旧してください。', 'An authorization change is in progress. Recover it during maintenance.'),
  pending: {
    ja: (i) =>
      `終わっていない権限の変更が${i.observed === undefined ? '' : ` ${i.observed} 件`}あります。管理者が wiki を保守停止して、権限の復旧手順で解消してください`,
    en: (i) =>
      `Unfinished permission changes${i.observed === undefined ? '' : `: ${i.observed}`}. Have an administrator stop the wiki for maintenance and resolve them with the recovery procedure`,
  },
  storage: fixed(
    '添付を保存する storage が設定されていません。runner の設定を直してください。',
    'No storage is configured for attachments. Fix the runner configuration.',
  ),
  build: fixed(
    '計画時と Crowi のバージョンが違います。同じバージョンの Crowi で実行してください。',
    'The build differs from the plan. Run the same distribution.',
  ),
  'auth-registry': fixed(
    '認証の登録を確認できません。同じ target の plugin の登録専用の初期化を確認してください。',
    'The authentication registry cannot be checked. Check the registration-only initialization of the same target plugins.',
  ),
  origin: {
    ja: (i) => `${i.field ?? 'CLIENT_URL'} を path・query の無い http/https の origin に直してください。`,
    en: (i) => `Set ${i.field ?? 'CLIENT_URL'} to an http/https origin without a path or query.`,
  },
  ancestor: fixed(
    '取り込み先の上位ページが壊れています。復旧するか別の prefix にしてください。',
    'An ancestor page of the destination is damaged. Recover it or choose another prefix.',
  ),
  'read-failure': fixed(
    '移行先を読めませんでした。DB への接続と読み取り権限を確認してください。',
    'The target could not be read. Check the database connection and read permissions.',
  ),
};

const PREPARATION: Record<string, Text> = {
  'contribution-invalid': fixed(
    '検査結果の形式が不正です。同じバージョンの Crowi で再計画してください。',
    'A provider returned an invalid result. Replan with the same build.',
  ),
  'contribution-incomplete': fixed('検査結果に欠けや重複があります。再計画してください。', 'A provider result is incomplete or duplicated. Replan.'),
  'synthetic-changed': fixed('権限の検査で必要なロールが安定しません。再計画してください。', 'The roles required for access did not stabilize. Replan.'),
  'provider-failure': fixed('検査の結果が矛盾しています。再計画してください。', 'A provider result is contradictory. Replan.'),
  'anchor-order': fixed(
    '権限を引き継ぐ上位ページの作成順が合いません。階層を見直してください。',
    'A page inherits access from a page created later. Review the hierarchy.',
  ),
  'access-steward-unusable': fixed(
    'access.steward のロールに今有効な所属者がいないか、全ページを管理できません。有効なユーザーが所属するロールを指定してください。',
    'The access.steward role has no active member, or cannot manage every page. Name a role with an active member.',
  ),
  'access-proof-mismatch': fixed(
    '計画した権限が元の権限と一致しません。access の指定を見直して再計画してください。',
    'The planned access does not reproduce the intended access. Review the access settings and plan again.',
  ),
  'access-diagnostic-unmatched': fixed(
    '権限の診断に対応する対象がありません。取得し直してください。',
    'An access diagnostic matches nothing in the data. Extract again.',
  ),
};

const UNKNOWN_CHECK = fixed('検査に失敗しました。同じバージョンの Crowi で計画し直してください', 'A check failed. Plan again with the same build');

const BOUND_SUBJECTS: Record<string, Words> = {
  planWorkingBytes: { ja: '計画に使うメモリ', en: 'memory for planning' },
  planBytes: { ja: '計画ファイルの大きさ', en: 'plan file size' },
  planJsonNodes: { ja: '計画ファイルの項目の数', en: 'entries in the plan file' },
  mappingBytes: { ja: '対応付けファイルの大きさ', en: 'mapping file size' },
};

const boundText = (issue: PlanIssue, language: PlanLanguage): string => {
  const subject = (BOUND_SUBJECTS[issue.field ?? ''] ?? { ja: '取り込みの量', en: 'import size' })[language];
  const bytes = issue.field?.endsWith('Bytes') === true;
  const amount = (value: number | undefined) => (value === undefined ? (language === 'ja' ? '不明' : 'unknown') : bytes ? formatSize(value) : String(value));
  return language === 'ja'
    ? `${subject}が上限 ${amount(issue.limit)} を超えました (使った量 ${amount(issue.observed)})。取り込む範囲を小さくしてください`
    : `The limit of ${amount(issue.limit)} for ${subject} was exceeded (used ${amount(issue.observed)}). Reduce what you import`;
};

const ISSUE_TEXT: Record<PlanIssue['code'], Text> = {
  'mapping-invalid': {
    ja: (i) =>
      i.reason === 'origin'
        ? 'targetOrigins は path・query の無い http/https の origin にしてください。'
        : `対応付けファイルの ${i.field ?? '内容'} が不正です。期待する型を確認して訂正してください。`,
    en: (i) =>
      i.reason === 'origin'
        ? 'Set targetOrigins to http/https origins without a path or query.'
        : `The mapping file field ${i.field ?? ''} is invalid. Correct it to the expected type.`,
  },
  'mapping-bundle-mismatch': fixed(
    '対応付けファイルの bundleDigest が検証済みの bundle と一致しません。bundleDigest を訂正してください。',
    'The mapping bundleDigest does not match the validated bundle. Correct bundleDigest.',
  ),
  'mapping-ref-invalid': {
    ja: (i) => `対応付けファイルの ${i.field} の参照が bundle に無いか、種類が違います。訂正してください。`,
    en: (i) => `The reference at ${i.field} in the mapping file is missing or of the wrong kind. Correct it.`,
  },
  'mapped-person-unusable': fixed(
    '対応先のユーザーは使えません。適格な既存 ID を指定するか対応付けを削除してください。',
    'The mapped user cannot be used. Give an eligible existing ID or remove the mapping.',
  ),
  'mapped-role-unusable': fixed(
    '対応先のロールは使えません。適格な既存 ID を指定するか対応付けを削除してください。',
    'The mapped role cannot be used. Give an eligible existing ID or remove the mapping.',
  ),
  'author-missing': fixed(
    '著者がありません。対応付けファイルの "accept" の "missingAuthors" か "except" で指定してください。',
    'The author is missing. Set "missingAuthors" in "accept" or an entry in "except" of the mapping file.',
  ),
  'helper-author-missing': fixed(
    '補助ページの著者がありません。"helperAuthor" か "accept" の "missingAuthors" を指定してください。',
    'The helper page has no author. Set "helperAuthor" or "missingAuthors" in "accept".',
  ),
  'decision-missing': {
    ja: (i) =>
      i.reason === 'unclassified'
        ? '判定できない診断があります。取得し直してください。'
        : i.decisionKind === undefined
          ? i.field === undefined
            ? '権限の判断が必要です。権限の入力 (access) で指定してください。'
            : `権限の判断が必要です。対応付けファイルの access.${i.field} を指定してください。`
          : `判断が必要です。対応付けファイルの "accept" に "${i.decisionKind}" を指定するか、"except" に書いてください。`,
    en: (i) =>
      i.reason === 'unclassified'
        ? 'A diagnostic cannot be classified. Extract again.'
        : i.decisionKind === undefined
          ? i.field === undefined
            ? 'A permission decision is required. Give it in the access input.'
            : `A permission decision is required. Set access.${i.field} in the mapping file.`
          : `A decision is required. Set "${i.decisionKind}" in "accept" or add an entry to "except".`,
  },
  'empty-body-decision': BODY_TEXT['empty-body-decision'] as Text,
  'link-decision-missing': BODY_TEXT['link-decision-missing'] as Text,
  'source-address-visible': BODY_TEXT['source-address-visible'] as Text,
  'decision-invalid': {
    ja: (i) => `${i.field ?? '指定'} は対象の種類と合わないか、重複・不要です。該当の指定を直してください。`,
    en: (i) => `${i.field ?? 'An entry'} does not fit its target, or is duplicated or unused. Correct it.`,
  },
  'current-not-last': fixed('最新バージョンが最後になる取得範囲で封印し直してください。', 'Reseal with an extraction range that ends at the current revision.'),
  'prefix-invalid': fixed('prefix が使えません。別の階層を指定してください。', 'The prefix cannot be used. Choose another one.'),
  'prefix-occupied': fixed(
    '取り込み先に、すでにページがあります。対応付けファイルの "prefix" を、まだページの無い階層に変えてください (例: "prefix": "/imported-new")',
    'There are already pages at the destination. Change "prefix" in the mapping file to a path with no pages (example: "prefix": "/imported-new")',
  ),
  'path-collision': fixed('path が衝突します。取得範囲か階層を修正してください。', 'Paths collide. Correct the extraction range or hierarchy.'),
  'path-too-long': {
    ja: (i) => `path が長すぎます (${i.observed} byte、上限 ${i.limit} byte)。prefix を短くしてください。`,
    en: (i) => `The path is too long (${i.observed} bytes, limit ${i.limit}). Shorten the prefix.`,
  },
  'identity-taken': fixed('使おうとする名前か ID は既に使われています。再計画してください。', 'A name or ID to be used is already taken. Plan again.'),
  'role-name-invalid': fixed(
    'ロールの名前が使えません。rolePrefix か取得範囲を変えてください。',
    'A role name cannot be used. Change rolePrefix or the extraction range.',
  ),
  'role-limit': {
    ja: (i) => `ロールの上限を超えます (${i.observed} / ${i.limit})。対応付けか取得範囲を変えてください。`,
    en: (i) => `A role limit is exceeded (${i.observed} / ${i.limit}). Change the mappings or extraction range.`,
  },
  'target-origin-missing': fixed('targetOrigins に実際の公開 origin を記入してください。', 'Write the real public origins in targetOrigins.'),
  'target-not-ready': {
    ja: (i) => (NOT_READY[i.reason ?? ''] ?? NOT_READY['read-failure']).ja(i),
    en: (i) => (NOT_READY[i.reason ?? ''] ?? NOT_READY['read-failure']).en(i),
  },
  'preparation-rejected': {
    ja: (i) => (PREPARATION[i.reason ?? ''] ?? BODY_TEXT[i.reason as BodyPreparationCode] ?? UNKNOWN_CHECK).ja(i),
    en: (i) => (PREPARATION[i.reason ?? ''] ?? BODY_TEXT[i.reason as BodyPreparationCode] ?? UNKNOWN_CHECK).en(i),
  },
  // The changed things of every such issue are listed on one line (`CHANGED_WORDS`).
  'target-changed': fixed('', ''),
  'plan-io-invalid': fixed('計画ファイルを確認してください。詳しい理由は --json の報告にあります', 'Check the plan file. See the --json report for the reason'),
  'import.bound.exceeded': { ja: (i) => boundText(i, 'ja'), en: (i) => boundText(i, 'en') },
};

/** An issue of its own line: where it is, what is wrong, and what else it offers. */
function originalBodyLine(issue: PlanIssue, language: PlanLanguage): string {
  const subjects = where(issue, language);
  const text = ISSUE_TEXT[issue.code][language](issue);
  let line = subjects === '' ? text : `${subjects}: ${text}`;
  if (issue.originalBodyAvailable === true) {
    const revision = issue.refs.find((ref) => ref.startsWith('revision/'));
    if (revision) line += `${language === 'ja' ? '' : ' '}${originalBodyGuide(revision, language)}`;
  } else if (issue.originalBodyAvailable === false && issue.reason === 'body-too-large') {
    line += `${language === 'ja' ? '' : ' '}${TOO_LARGE_GUIDE[language]}`;
  }
  return line;
}

const CHANGED_WORDS: Record<string, Words> = Object.fromEntries(
  (
    [
      [['identity'], 'この wiki の識別子', 'identifier of this wiki'],
      [['activation'], '権限の仕組みの状態', 'permission setup'],
      [['root'], 'Wiki 全体の既定の権限', 'wiki-wide default permission'],
      [['everyoneId'], '全員を表すロール', 'role for everyone'],
      [['gateEpoch', 'permissions', 'existingPolicyUses'], '権限', 'permissions'],
      [['origins', 'originInputs'], '公開 URL の設定', 'public URL settings'],
      [['upload'], '添付のアップロードの制限', 'upload limits'],
      [['storage'], '添付の保存先', 'attachment storage'],
      [['search'], '検索の設定', 'search settings'],
      [['ancestors'], '取り込み先の上の階層', 'parent pages of the destination'],
      [['people'], '対応付けたユーザー', 'mapped users'],
      [['roles'], '対応付けたロール', 'mapped roles'],
      [['memberships'], 'ロールの所属', 'role memberships'],
      [['attachments'], '添付', 'attachments'],
      [['revisions', 'links'], '本文の変換結果', 'converted page text'],
      [['source', 'records'], '取り込み元のデータ', 'source data'],
      [['decisions', 'steps'], '計画の内容', 'plan contents'],
    ] as const
  ).flatMap(([fields, ja, en]) => fields.map((field) => [field, { ja, en }])),
);

const OTHER_CHANGE: Words = { ja: '取り込み先の状態', en: 'target state' };

// ---------------------------------------------------------------------------------------------
// Report text
// ---------------------------------------------------------------------------------------------

type Scene = 'ready' | 'decisions-missing' | 'permissions-pending' | 'preparation-pending' | 'unusable' | 'changed' | 'limit';

/** An unusable target is told apart by what made it so: a limit, then a change since the plan was made. */
function sceneOf(report: ImportPlanReport): Scene {
  if (report.state !== 'target-unusable') return report.state;
  if (report.issues.some((issue) => issue.code === 'import.bound.exceeded')) return 'limit';
  return report.issues.some((issue) => issue.code === 'target-changed') ? 'changed' : 'unusable';
}

const TITLES: Record<Scene, Words> = {
  ready: { ja: '取り込む計画ができました。まだ何も書き込んでいません。', en: 'The import plan is ready. Nothing has been written yet.' },
  'decisions-missing': {
    ja: '取り込む計画はまだできていません。決めることがあります。何も書き込んでいません。',
    en: 'The import plan is not ready: some things need your decision. Nothing has been written.',
  },
  'permissions-pending': {
    ja: '計画は途中です。権限の検査がまだ終わっていません。何も書き込んでいません。',
    en: 'The plan is incomplete: access has not been checked yet. Nothing has been written.',
  },
  'preparation-pending': {
    ja: '計画は途中です。添付と本文の検査がまだ終わっていません。何も書き込んでいません。',
    en: 'The plan is incomplete: attachments and page text have not been checked yet. Nothing has been written.',
  },
  unusable: {
    ja: 'この wiki には、今は取り込めません。何も書き込んでいません。',
    en: 'This wiki cannot receive the import right now. Nothing has been written.',
  },
  changed: {
    ja: '計画を作った後に、取り込み先が変わりました。何も書き込んでいません。',
    en: 'The wiki changed after the plan was made. Nothing has been written.',
  },
  limit: {
    ja: '取り込みの上限を超えたため、計画を作れませんでした。何も書き込んでいません。',
    en: 'The import exceeds a limit, so no plan was made. Nothing has been written.',
  },
};

const isBlocked = (scene: Scene): boolean => scene === 'unusable' || scene === 'changed' || scene === 'limit';

const KEEP_MAPPING: Words = {
  ja: '今の対応付けファイルは、そのまま使えます。新しい計画は作っていません。',
  en: 'You can keep your mapping file as it is. No new plan was made.',
};

const PLAN_AGAIN: Words = { ja: 'もう一度、計画を作ってください。', en: 'Plan again.' };

/** The path and title of every page the report names by reference, from wherever it says them. */
function knownPages(report: ImportPlanReport): KnownPages {
  const known = new Map<string, { path: string | null; title: string | null }>();
  const add = (ref: string | null, path: string | null, title: string | null) => {
    if (ref === null) return;
    const page = known.get(ref) ?? { path: null, title: null };
    known.set(ref, { path: page.path ?? path, title: page.title ?? title });
  };
  const subjects = [
    ...report.pages,
    ...report.issues.flatMap((issue) => issue.subjects),
    ...report.losses.flatMap((loss) => loss.subjects),
    ...report.linkItems.map((item) => item.subject),
  ];
  for (const subject of subjects) if (subject.kind === 'page') add(subject.ref, subject.path, subject.title);
  for (const group of report.access?.summary?.groups ?? []) for (const page of group.pages) add(page.ref, page.path, page.title);
  return known;
}

const resolved = (subject: IssueSubject, known: KnownPages): IssueSubject => {
  const page = subject.kind === 'page' && subject.ref !== null ? known.get(subject.ref) : undefined;
  return page ? { ...subject, path: subject.path ?? page.path, title: subject.title ?? page.title } : subject;
};

const rest = (n: number, language: PlanLanguage): string => (language === 'ja' ? `ほか ${n} 件` : `${n} more`);

/** The people whose access to existing pages grows, or may grow while it has not been computed. */
function effectLines(report: ImportPlanReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const activate = (who: string) => `${who}${ja ? ' (有効にすると)' : ' (once activated)'}`;
  const roleNote = (name: string) => (ja ? ` (ロール ${name})` : ` (role ${name})`);
  const summary = report.access?.summary;
  let heading: (n: number) => string;
  let rows: string[];
  if (summary) {
    heading = (n) => (ja ? `今あるページで権限が増える人 (${n} 件)` : `People who gain access to existing pages (${n})`);
    rows = summary.existingIncreases.map((increase) => {
      const name = personLabel(increase.userId, increase.name, increase.status, language);
      const who = increase.status === UserPublicStatus.ACTIVE ? name : activate(name);
      let change: { before: Level; after: Level } = increase;
      if (increase.before === increase.after) {
        const highest = [...increase.pages].sort((a, b) => LEVEL_RANK[b.after] - LEVEL_RANK[a.after])[0];
        if (highest) change = highest;
      }
      const roles = [
        ...new Set(
          report.existingRoleUses
            .filter((use) => use.userId === increase.userId && use.uses.some((entry) => entry.policyId === increase.policyId))
            .map((use) => safe(use.roleName)),
        ),
      ];
      const n = increase.pages.length;
      const pages = ja ? `${n} ページ` : plural(n, 'page', 'pages');
      const transition = `${LEVEL_PLAIN[change.before][language]} → ${LEVEL_PLAIN[change.after][language]}`;
      return `${who}: ${safe(increase.path)} (${pages}) ${transition}${roles.length === 0 ? '' : roleNote(roles.join(ja ? '、' : ', '))}`;
    });
  } else {
    heading = (n) => (ja ? `今あるページで権限が増える可能性がある人 (${n} 件)` : `People who may gain access to existing pages (${n})`);
    rows = report.existingRoleUses.flatMap((use) =>
      use.uses.map((entry) => {
        const who = use.suspended ? activate(safe(use.username)) : safe(use.username);
        const level = LEVEL_PLAIN[entry.level][language];
        const grant = ja ? `${particle(safe(entry.path), 'で')}${level}` : `${level} ${safe(entry.path)}`;
        return `${who}: ${grant}${roleNote(safe(use.roleName))}`;
      }),
    );
  }
  if (rows.length === 0) return [];
  const more = rows.length - PAGE_LIMIT;
  return [heading(rows.length), ...rows.slice(0, PAGE_LIMIT).map((row) => `  ${row}`), ...(more > 0 ? [`  ${rest(more, language)}`] : [])];
}

/** The rows of what will be created, or what is already known of a plan that is not complete. */
function createdLines(report: ImportPlanReport, scene: Scene, effectKnown: boolean, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const c = report.counts;
  const unknown = (value: number | null) => value ?? (ja ? '未定' : 'unknown');
  if (isBlocked(scene)) {
    const source = c?.source;
    if (scene !== 'unusable' && !source) return [];
    const count = (kind: StreamKind) => source?.[kind] ?? null;
    return [
      ja
        ? `取り込み元: ページ ${unknown(count('page'))}、バージョン ${unknown(count('revision'))}、添付 ${unknown(count('attachment'))}`
        : `Source: ${plural(count('page'), 'page', 'pages')}, ${plural(count('revision'), 'revision', 'revisions')}, ${plural(count('attachment'), 'attachment', 'attachments')}`,
      effectKnown
        ? ja
          ? '作る数は、まだ分かりません'
          : 'What would be created is not known yet'
        : ja
          ? '作る数と、既にある wiki への影響は、まだ分かりません'
          : 'What would be created, and the effect on your existing wiki, are not known yet',
    ];
  }

  const ordinary = c?.pageOrdinary ?? null;
  const portal = c?.pagePortal ?? null;
  const pages = ordinary === null || portal === null ? null : ordinary + portal;
  const revisions = c?.revisionsSelected ?? null;
  const attachments = c?.attachments ?? null;
  const people = c?.peopleCreate ?? null;
  const roles = c?.rolesCreate ?? null;
  const memberships = c?.membershipAdd ?? null;
  const lines: string[] = [];
  // A row of counts is left out only when everything on it is nothing.
  if ([pages, revisions, attachments].some((n) => n !== 0)) {
    lines.push(
      ja
        ? `ページ ${unknown(pages)}${pages === null ? '' : ` (うちポータル ${portal})`}、バージョン ${unknown(revisions)}、添付 ${unknown(attachments)}`
        : `${plural(pages, 'page', 'pages')}${pages === null ? '' : ` (${plural(portal, 'portal', 'portals')})`}, ${plural(revisions, 'revision', 'revisions')}, ${plural(attachments, 'attachment', 'attachments')}`,
    );
  }
  if ([people, roles, memberships].some((n) => n !== 0)) {
    lines.push(
      ja
        ? `ユーザー ${unknown(people)}、ロール ${unknown(roles)}、所属 ${unknown(memberships)}`
        : `${plural(people, 'user', 'users')}, ${plural(roles, 'role', 'roles')}, ${plural(memberships, 'membership', 'memberships')}`,
    );
  }

  const mappedPeople = c?.peopleMap ?? 0;
  const mappedRoles = c?.rolesMap ?? 0;
  const already = c?.membershipAlready ?? 0;
  const used = ja
    ? [...(mappedPeople > 0 ? [`ユーザー ${mappedPeople}`] : []), ...(mappedRoles > 0 ? [`ロール ${mappedRoles}`] : [])]
    : [
        ...(mappedPeople > 0 ? [plural(mappedPeople, 'existing user', 'existing users')] : []),
        ...(mappedRoles > 0 ? [plural(mappedRoles, 'existing role', 'existing roles')] : []),
      ];
  const existing = [
    ...(used.length > 0 ? [ja ? `今ある wiki の${particle(used.join('、'), 'を')}そのまま使います` : `Uses ${used.join(' and ')}`] : []),
    ...(already > 0 ? [ja ? `所属 ${already} はすでにあります` : plural(already, 'membership already exists', 'memberships already exist')] : []),
  ];
  if (existing.length > 0) lines.push(existing.join(ja ? '。' : '. '));

  const matches = report.emailMatches.length;
  if (matches > 0) {
    lines.push(
      ja
        ? `メールアドレスが今あるユーザーと同じ新規ユーザー ${matches} 人。同じ人なら、対応付けファイルの "people" で対応付けてください`
        : `${plural(matches, 'new user has', 'new users have')} the email of an existing user. Map them in "people" if they are the same person`,
    );
  }
  return lines;
}

/** The pages of loss rows, each with how many of the rows are its. */
function lossPages(rows: readonly PlanLoss[], known: KnownPages, language: PlanLanguage, perRow: boolean): string {
  const pages = byPage(rows.map((row) => ({ subjects: row.subjects.map((subject) => resolved(subject, known)), count: perRow ? 1 : row.count })));
  return listed(
    pages.map(({ subject, count }) => `${titled(subject, language)}${count > 1 ? (language === 'ja' ? ` ${count} 件` : ` (${count})`) : ''}`),
    language,
  );
}

type LossLine = Readonly<{
  kind: PlanLoss['kind'];
  action?: (action: string) => boolean;
  /** Counted and listed by rows rather than by their counts. */
  perRow?: true;
  text: Record<PlanLanguage, (n: number) => string>;
}>;

const one = (n: number, singular: string, many: string): string => (n === 1 ? singular : many);

/** The losses of a kind in the order they are read. */
const LOSS_LINES: readonly LossLine[] = [
  {
    kind: 'historyExcluded',
    action: (action) => action === 'exclude-history',
    text: {
      ja: (n) => `過去のバージョン ${n} 件は取り込みません`,
      en: (n) => `${plural(n, 'earlier revision is', 'earlier revisions are')} not imported`,
    },
  },
  {
    kind: 'conversionLosses',
    text: {
      ja: (n) => `変換で欠けるか形が変わる情報 ${n} 件を、そのまま取り込みます`,
      en: (n) => `${plural(n, 'item is', 'items are')} imported missing or changed by conversion`,
    },
  },
  {
    kind: 'omittedData',
    text: { ja: (n) => `取り込まないデータ ${n} 件`, en: (n) => `${plural(n, 'item of data is', 'items of data are')} not imported` },
  },
  {
    kind: 'extraction',
    text: {
      ja: (n) => `取り込み元を読み取るときに承認した判断 ${n} 件`,
      en: (n) => `${plural(n, 'decision', 'decisions')} approved when the source was read`,
    },
  },
  {
    kind: 'originalBody',
    perRow: true,
    text: {
      ja: (n) => `元の文章のまま取り込むバージョン ${n} 件。このバージョンのリンクはクリックできず、元の wiki のアドレスは本文に残ります`,
      en: (n) =>
        `${plural(n, 'revision is', 'revisions are')} imported with ${one(n, 'its', 'their')} original text. ${one(n, 'Its', 'Their')} links are not clickable, and addresses of the source wiki stay in the text`,
    },
  },
  {
    kind: 'unresolvedLinks',
    text: {
      ja: (n) => `行き先の分からないリンク ${n} 件を文字にします`,
      en: (n) => `${plural(n, 'link', 'links')} with no known target ${one(n, 'becomes', 'become')} text`,
    },
  },
  {
    kind: 'lostFragments',
    text: {
      ja: (n) => `リンクの見出しの指定 ${n} 件を外します`,
      en: (n) => `${plural(n, 'heading target is', 'heading targets are')} dropped from links`,
    },
  },
  {
    kind: 'sourceAddresses',
    text: {
      ja: (n) => `元の wiki のアドレス ${n} 件は本文に残ります`,
      en: (n) => `${plural(n, 'address', 'addresses')} of the source wiki ${one(n, 'stays', 'stay')} in the text`,
    },
  },
  {
    kind: 'missingParents',
    action: (action) => action !== 'accept-preserve-path',
    text: {
      ja: (n) => `親の無い ${n} ページは、取り込み先の直下に置きます`,
      en: (n) => `${plural(n, 'page', 'pages')} without a parent ${one(n, 'goes', 'go')} under the destination`,
    },
  },
  {
    kind: 'missingParents',
    action: (action) => action === 'accept-preserve-path',
    text: {
      ja: (n) => `親の無い ${n} ページは、フォルダの階層を保って置きます`,
      en: (n) => `${plural(n, 'page', 'pages')} without a parent ${one(n, 'keeps its', 'keep their')} folders`,
    },
  },
  {
    kind: 'emptyBodies',
    text: {
      ja: (n) => `本文が空のバージョン ${n} 件には説明を入れます`,
      en: (n) => `A note is added to ${plural(n, 'empty revision', 'empty revisions')}`,
    },
  },
  {
    kind: 'missingAuthors',
    action: (action) => action !== 'map-person',
    text: {
      ja: (n) => `著者の無い ${n} 件の著者を「不明な著者」にします`,
      en: (n) => `${plural(n, 'record', 'records')} without an author ${one(n, 'gets', 'get')} an unknown author`,
    },
  },
  {
    kind: 'missingAuthors',
    action: (action) => action === 'map-person',
    text: {
      ja: (n) => `著者の無い ${n} 件の著者を指定したユーザーにします`,
      en: (n) => `${plural(n, 'record', 'records')} without an author ${one(n, 'gets', 'get')} the user you named`,
    },
  },
  {
    kind: 'futureDate',
    text: {
      ja: (n) => `日時が未来のバージョン ${n} 件は、日時不明にします`,
      en: (n) => `${plural(n, 'revision', 'revisions')} dated in the future ${one(n, 'gets', 'get')} an unknown date`,
    },
  },
];

const NAME_REASONS: Record<string, Words> = {
  collision: { ja: '同じ名前のページがあるため', en: 'duplicate page name' },
  invalid: { ja: '使えない名前のため', en: 'unusable name' },
  normalized: { ja: '文字の表し方をそろえるため', en: 'Unicode normalization' },
  missing: { ja: '名前が無いため', en: 'missing name' },
  fallback: { ja: '代わりの名前を使うため', en: 'fallback name' },
  retained: { ja: '置き場所を変えるため', en: 'placement changed' },
  root: { ja: '置き場所を変えるため', en: 'placement changed' },
  helper: { ja: '置き場所を変えるため', en: 'placement changed' },
};

const nameReason = (reason: string, language: PlanLanguage, ref: string): string => {
  if (reason === 'collision' && !ref.startsWith('page/')) return language === 'ja' ? '同じ名前があるため' : 'name already in use';
  return (NAME_REASONS[reason] ?? { ja: 'その他の理由', en: 'other reason' })[language];
};

const hasRefusedDecision = (report: ImportPlanReport): boolean => report.issues.some((issue) => issue.decisionKind === 'refusedFiles');

function lossLines(report: ImportPlanReport, known: KnownPages, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const lines: string[] = [];

  // Files that wait for a decision are listed under it.
  const refused = report.refusedAttachments;
  if (refused && !hasRefusedDecision(report)) {
    const n = refused.length;
    const accepted = refused[0].accepted;
    lines.push(
      ja
        ? `保存できない添付 ${n} 件${accepted ? 'は取り込みません' : ''}:`
        : `${plural(n, 'attachment', 'attachments')} cannot be stored${accepted ? ' and will not be imported' : ''}:`,
      ...refusedRows(refused, language).map((row) => `  ${row}`),
    );
    if (accepted) {
      lines.push(
        ja
          ? '  これらの添付を指すリンクと画像は文字になります (元の文章のまま取り込むバージョンは元の文字のままです)。上の件数にこの添付が含まれることがありますが、ファイルは保存しません'
          : '  Links and images pointing at them become text (revisions imported with their original text keep their original characters). The counts above may include these attachments, but their files are not stored.',
      );
    }
  }

  for (const line of LOSS_LINES) {
    const rows = report.losses.filter((loss) => loss.kind === line.kind && loss.action !== 'pending' && (line.action?.(loss.action) ?? true));
    if (rows.length === 0) continue;
    const n = line.perRow ? rows.length : rows.reduce((total, row) => total + row.count, 0);
    if (n === 0) continue;
    const pages = lossPages(rows, known, language, line.perRow === true);
    lines.push(`${line.text[language](n)}${pages === '' ? '' : `: ${pages}`}`);
  }

  const names = report.names;
  if (names.length > 0) {
    lines.push(ja ? `名前か置き場所を変えるもの (${names.length} 件)` : `Renamed or moved (${names.length})`);
    for (const name of names.slice(0, PAGE_LIMIT)) {
      const title = known.get(name.ref)?.title;
      const reason = nameReason(name.reason, language, name.ref);
      const detail = title ? `${safe(title)}${ja ? '、' : ', '}${reason}` : reason;
      const from = name.from === null ? (ja ? '(名前なし)' : '(no name)') : safe(name.from);
      lines.push(`  ${from} → ${safe(name.to)} (${detail})`);
    }
    if (names.length > PAGE_LIMIT) lines.push(`  ${rest(names.length - PAGE_LIMIT, language)}`);
  }
  return lines;
}

/** The first page whose missing parent waits for both its parent row, which has no diagnostic, and its loss row (C2). */
function lossyMissingParent(issues: readonly PlanIssue[]): { ref: string; diagnostic: string } | null {
  const open = issues.filter((issue) => issue.reason !== 'stopped');
  const parents = new Set(open.flatMap((issue) => (issue.decisionKind === 'missingParents' && issue.diagnosticId === undefined ? issue.refs.slice(0, 1) : [])));
  const pairs = open.flatMap(({ decisionKind, diagnosticId, refs }) =>
    decisionKind === 'conversionLosses' && diagnosticId !== undefined && parents.has(refs[0]) ? [{ ref: refs[0] as string, diagnostic: diagnosticId }] : [],
  );
  return pairs.sort((a, b) => compareUtf8(a.ref, b.ref) || compareUtf8(a.diagnostic, b.diagnostic))[0] ?? null;
}

/** How many decisions on which pages. */
function pageCounts(issues: readonly PlanIssue[], known: KnownPages, language: PlanLanguage): string {
  const pages = byPage(issues.map((issue) => ({ subjects: issue.subjects.map((subject) => resolved(subject, known)), count: 1 })));
  const words = pages.map(({ subject, count }) => (language === 'ja' ? `${titled(subject, 'ja')} に ${count} 件` : `${count} on ${titled(subject, 'en')}`));
  return listed(words, language);
}

/** A stop outranks "accept", so these decisions are settled only by changing their entries. */
function stoppedLines(kind: DecisionKind, stopped: readonly PlanIssue[], known: KnownPages, language: PlanLanguage): string[] {
  if (stopped.length === 0) return [];
  const value = ACCEPT_VALUES[kind];
  const pages = pageCounts(stopped, known, language);
  return language === 'ja'
    ? [
        `  うち ${stopped.length} 件は、対応付けファイルの "except" で "stop" にしています: ${pages}`,
        `  取り込むには、その "stop" を "${value}" に変えるか、"accept" で "${kind}" を決めてその指定を消してください`,
      ]
    : [
        `  ${stopped.length} of these are set to "stop" in "except" of the mapping file: ${pages}`,
        `  To import them, change "stop" to "${value}", or decide "${kind}" in "accept" and remove those entries`,
      ];
}

/** How to name a person for a record without an author, which the kind's value does not do. */
function authorLines(open: readonly PlanIssue[], language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const lines: string[] = [];
  const [ref] = open.flatMap((issue) => (issue.code === 'author-missing' ? issue.refs.slice(0, 1) : [])).sort(compareUtf8);
  if (ref !== undefined) {
    const entry = `{"ref":${JSON.stringify(ref)},"action":"person/…"}`;
    lines.push(
      ja
        ? `  特定の人にするときは、"missing-person" の代わりにその人の ref ("person/…") を書きます。1 件だけ決めるときは、"except" に ${entry} の形で足します`
        : `  To name a person, write their ref ("person/…") instead of "missing-person". To decide a single record, add an entry like ${entry} to "except"`,
    );
  }
  if (open.some((issue) => issue.code === 'helper-author-missing')) {
    lines.push(
      ja
        ? '  取り込み先の一番上に作るページの著者だけを決めるときは、"helperAuthor" に "missing-person" か "person/…" を書きます'
        : '  To decide only the author of the page created at the top of the destination, set "helperAuthor" to "missing-person" or "person/…"',
    );
  }
  return lines;
}

/** The decisions of each kind: how many on which pages, and what the value of the mapping file does. */
function kindLines(report: ImportPlanReport, kinds: readonly DecisionKind[], known: KnownPages, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const lines: string[] = [];
  for (const kind of kinds) {
    const issues = report.issues.filter((issue) => issue.decisionKind === kind);
    // A file refused for two reasons has two issues but is one decision.
    const counted = kind === 'refusedFiles' ? [...new Map(issues.map((issue) => [issue.refs[0], issue])).values()] : issues;
    const title = DECISION_KINDS[kind].title[language](counted.length);
    if (kind === 'refusedFiles' && report.refusedAttachments) {
      lines.push(`${title}:`, ...refusedRows(report.refusedAttachments, language).map((row) => `  ${row}`));
    } else {
      lines.push(`${title}: ${pageCounts(counted, known, language)}`);
    }
    const value = `"${kind}": "${ACCEPT_VALUES[kind]}"`;
    lines.push(`  ${value} ${DECISION_KINDS[kind].effect[language]}`);
    const stopped = counted.filter((issue) => issue.reason === 'stopped');
    lines.push(...stoppedLines(kind, stopped, known, language));
    if (kind === 'missingAuthors') {
      lines.push(
        ...authorLines(
          issues.filter((issue) => issue.reason !== 'stopped'),
          language,
        ),
      );
    }
  }
  return lines;
}

/** The other issues: the same sentence once, with everything it is about. */
function otherIssueLines(report: ImportPlanReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  // A permission still undecided is listed with its pages instead.
  const undecided = new Set<string>(report.access?.pending.flatMap((entry) => entry.kinds) ?? []);
  const entries = new Map<string, { text: string; changes: Set<string>; subjects: Set<string> }>();
  const own: string[] = [];
  for (const issue of report.issues) {
    if (issue.decisionKind !== undefined) continue;
    if (issue.code === 'decision-missing' && undecided.has(issue.field ?? '')) continue;
    if (issue.originalBodyAvailable !== undefined) {
      own.push(originalBodyLine(issue, language));
      continue;
    }
    const changed = issue.code === 'target-changed';
    const text = changed ? '' : ISSUE_TEXT[issue.code][language](issue);
    const key = changed ? issue.code : text;
    const entry = entries.get(key) ?? { text, changes: new Set<string>(), subjects: new Set<string>() };
    if (changed) entry.changes.add((CHANGED_WORDS[issue.field ?? ''] ?? OTHER_CHANGE)[language]);
    for (const subject of issue.subjects) entry.subjects.add(subjectText(subject, language));
    entries.set(key, entry);
  }
  const lines = [...entries].flatMap(([key, { text, changes, subjects }]) => {
    const line = key === 'target-changed' ? `${ja ? '変わったもの' : 'Changed'}: ${[...changes].join(ja ? '、' : ', ')}` : text;
    if (subjects.size === 0) return [line];
    const n = subjects.size;
    return [line, `  ${ja ? `対象 (${n} 件)` : `Affected (${n})`}: ${listed([...subjects], language, 'item')}`];
  });
  return [...lines, ...own];
}

function todoLines(report: ImportPlanReport, scene: Scene, known: KnownPages, undecided: readonly string[], language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const present = new Set(report.issues.map((issue) => issue.decisionKind));
  const kinds = ACCEPT_ORDER.filter((kind) => present.has(kind));
  const lines = [
    ...kindLines(report, kinds, known, language),
    ...otherIssueLines(report, language),
    ...report.issues
      .filter((issue) => issue.decisionKind !== undefined && issue.originalBodyAvailable !== undefined)
      .map((issue) => originalBodyLine(issue, language)),
  ];
  const acceptable = kinds.filter((kind) => report.issues.some((issue) => issue.decisionKind === kind && issue.reason !== 'stopped'));
  if (scene === 'decisions-missing' && acceptable.length > 0) {
    const accept = Object.fromEntries(acceptable.map((kind) => [kind, ACCEPT_VALUES[kind]]));
    lines.push(
      ja
        ? '対応付けファイルに次を足して、もう一度計画してください (すでに "accept" があるときは、中身を足してください)'
        : 'Add this to the mapping file and plan again (if it already has "accept", add these entries to it)',
      `"accept": ${JSON.stringify(accept)}`,
    );
    const pair = lossyMissingParent(report.issues);
    if (pair) {
      const except = [
        { ref: pair.ref, action: 'root' },
        { diagnostic: pair.diagnostic, action: 'accept' },
      ];
      lines.push(
        ja
          ? '親の無いページの欠落が変換の損失でもある場合、そのページだけを指定するには次の 2 件の両方が必要です。片方の指定はもう片方を解決しません。'
          : 'A missing parent that is also a conversion loss needs both of these entries to be decided for its page alone. Neither settles the other.',
        `"except": [${except.map((entry) => JSON.stringify(entry)).join(',')}]`,
      );
    }
  }
  return [...lines, ...undecided];
}

function reportText(report: ImportPlanReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const scene = sceneOf(report);
  const known = knownPages(report);
  const access = report.access ? formatImportAccessReport(report.access, language, known) : null;
  const effect = effectLines(report, language);
  const prefix = report.prefix === null ? '' : safe(report.prefix);

  const destination = prefix === '' ? '' : ja ? ` (取り込み先 ${prefix})` : ` (destination ${prefix})`;
  const createdHeading = scene === 'ready' ? (ja ? '作るもの' : 'What is created') : ja ? '分かっていること' : 'What is known';
  const nothingFound = scene === 'ready' ? (ja ? 'ありません' : 'None') : ja ? '今分かっている範囲では、ありません' : 'None found so far';
  const pageName = (ref: string) => ({ path: known.get(ref)?.path ?? ref, title: known.get(ref)?.title ?? null });
  const readers = access
    ? access.readers
    : changeListLines(
        report.accessChanges.map((change) => ({ ...change, reasons: [] })),
        report,
        pageName,
        language,
      );

  const sections: [string, string[]][] = [
    [`${createdHeading}${destination}`, createdLines(report, scene, effect.length > 0, language)],
    [ja ? '既にある wiki への影響' : 'Effect on your existing wiki', effect.length > 0 || isBlocked(scene) ? effect : [nothingFound]],
    [ja ? '読める人' : 'Who can read', readers],
    [ja ? '補うもの・失われるもの' : 'Filled in or lost', lossLines(report, known, language)],
    [isBlocked(scene) ? (ja ? '直すこと' : 'To fix') : ja ? '決めること' : 'To decide', todoLines(report, scene, known, access?.undecided ?? [], language)],
  ];

  const tail = [...(access?.scope ?? [])];
  if (scene === 'ready') {
    tail.push(
      ja ? '1 件ずつの一覧は --json の報告で確かめられます。' : 'See the --json report for every item.',
      ja ? 'この内容で取り込むときは、次の SHA-256 を指定します。' : 'To import exactly this, give the SHA-256 below.',
      ja ? `計画の SHA-256: ${report.planDigest}` : `Plan SHA-256: ${report.planDigest}`,
    );
  } else {
    if (report.linkItems.length > 0) {
      tail.push(
        ja ? '1 件ずつの一覧 (リンクの文字と場所) は --json の報告で確かめられます。' : 'See the --json report for every item with its link text and place.',
      );
    }
    if (scene === 'unusable' || scene === 'limit') tail.push(KEEP_MAPPING[language]);
    else if (scene === 'changed') {
      tail.push(ja ? `${PLAN_AGAIN.ja}前の計画は適用できません。` : `${PLAN_AGAIN.en} The previous plan can no longer be applied.`);
    }
    // A change met while the plan was still being made asks only to plan again.
    else if (report.issues.some((issue) => issue.code === 'target-changed')) tail.push(PLAN_AGAIN[language]);
  }

  return [
    TITLES[scene][language],
    ...sections.flatMap(([heading, body]) => (body.length === 0 ? [] : ['', heading, ...body.map((line) => `  ${line}`)])),
    ...(tail.length === 0 ? [] : ['', ...tail]),
  ];
}

function validationText(report: ProtectedValidationReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const codes = report.issues.map(({ code, context }) => {
    const at = [context.stream, context.line, context.field, context.ref, context.diagnosticId].filter((part) => part !== undefined).map(String);
    return at.length === 0 ? code : `${code} (${at.map(safe).join(' ')})`;
  });
  return [
    ja ? 'bundle が検証を通りません。取得し直して封印してください。' : 'The bundle does not pass validation. Extract and seal it again.',
    ...codes.map((code) => `  ${code}`),
  ];
}

export function formatImportPlanReport(report: ImportPlanReport | ProtectedValidationReport, language: PlanLanguage): string {
  return ('phase' in report ? validationText(report, language) : reportText(report, language)).join('\n');
}
