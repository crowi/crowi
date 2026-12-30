/** The Japanese and English text of the page access report of an import plan: who can read, and what is still undecided. */
import { UserPublicStatus } from '@crowi/api-contract';
import type { ImportExpectedAccess } from '@crowi/import-contract';
import type { AccessKind, Level } from './access-types';
import type { AccessReader, AccessReason, AccessReport, AccessSummary, ReportPage } from './plan-access-types';
import { compareUtf8 } from './plan-allocation';
import {
  changeReason,
  LEVEL_PLAIN,
  LEVEL_POLITE,
  LEVEL_RANK,
  listed,
  PAGE_LIMIT,
  type PlanLanguage,
  particle,
  personLabel,
  plural,
  type RangeInput,
  rangeText,
  roleLabel,
  safe,
  type Words,
} from './plan-report-text';
import type { AccessAfter, AccessChange, AccessValue, TargetId } from './plan-types';

export type AccessReportText = Readonly<{ readers: string[]; undecided: string[]; scope: string[] }>;

/** The path and title of the pages the caller knows by reference, on top of the ones the access summary names. */
export type KnownPages = ReadonlyMap<string, Readonly<{ path: string | null; title: string | null }>>;

type PageNames = (ref: string) => Readonly<{ path: string; title: string | null }>;

const KIND_TEXT: Record<AccessKind, Words> = {
  unknownPages: { ja: '閲覧範囲が分からない', en: 'unknown access' },
  publicPages: { ja: '公開されていた', en: 'was public' },
  differentFiles: { ja: '添付の範囲がページと違う', en: 'attachments differ from the page' },
  differentHistory: { ja: '過去のバージョンの範囲が違う', en: 'earlier revisions differ' },
  cannotExpress: { ja: 'そのままは表せない', en: 'cannot be expressed' },
};

/** The narrower value of each kind of undecided access, in the order of the mapping file. */
const EXAMPLE_VALUES: readonly (readonly [AccessKind, unknown])[] = [
  ['unknownPages', {}],
  ['publicPages', {}],
  ['differentFiles', 'narrow-page'],
  ['differentHistory', 'current-only'],
  ['cannotExpress', 'narrow-page'],
];

const withTitle = (page: Readonly<{ path: string; title: string | null }>): string =>
  page.title === null ? safe(page.path) : `${safe(page.path)} (${safe(page.title)})`;

// ---------------------------------------------------------------------------------------------
// Who can read a group of pages
// ---------------------------------------------------------------------------------------------

type Group = AccessSummary['groups'][number];

/** The readers of a set of pages, apart from the managers every page has; `polite` ends a sentence, `plain` a clause. */
function readersText(group: Group, stewardId: TargetId, language: PlanLanguage, form: 'polite' | 'plain'): string {
  const ja = language === 'ja';
  const levels = form === 'polite' ? LEVEL_POLITE : LEVEL_PLAIN;
  const clauses: string[] = [];
  const say = (names: string, verb: string) => (ja ? `${particle(names, 'は')}${verb}` : `${names} ${verb}`);
  if (group.everyone !== 'none') {
    const verb = levels[group.everyone][language];
    clauses.push(ja ? `サインインしている全員が${verb}` : `everyone who is signed in ${verb}`);
  }

  const own = (reader: AccessReader) => reader.grants.some((grant) => grant.kind === 'exact-user' || grant.kind === 'synthetic-role');
  const now: { label: string; level: Level }[] = [];
  const later: { label: string; level: Level }[] = [];
  const denied: string[] = [];
  for (const reader of group.readers) {
    if (reader.kind !== 'role') continue;
    if (reader.id === stewardId || reader.grants.some((grant) => grant.kind === 'synthetic-role')) continue;
    if (reader.level === 'none' || reader.level === group.everyone) continue;
    const label = roleLabel(reader.id, reader.name, language);
    now.push({ label: ja ? label : `the ${label}`, level: reader.level });
  }
  for (const reader of group.readers) {
    if (reader.kind !== 'person' || !own(reader)) continue;
    const label = personLabel(reader.id, reader.name, reader.status, language);
    if (reader.level === 'none') denied.push(label);
    else if (reader.status === UserPublicStatus.ACTIVE) now.push({ label, level: reader.level });
    else later.push({ label, level: reader.level });
  }

  /** One clause for the names of each level, the highest first. */
  const byLevel = (entries: readonly { label: string; level: Level }[], unit: 'item' | 'person', verb: (level: Level) => string) => {
    for (const level of [...new Set(entries.map((entry) => entry.level))].sort((a, b) => LEVEL_RANK[b] - LEVEL_RANK[a])) {
      const names = entries.filter((entry) => entry.level === level).map((entry) => entry.label);
      clauses.push(say(listed(names, language, unit), verb(level)));
    }
  };
  byLevel(now, 'item', (level) => levels[level][language]);
  byLevel(later, 'person', (level) => (ja ? `有効にすると${levels[level].ja}` : `${levels[level].en} once activated`));
  if (denied.length > 0) clauses.push(say(listed(denied, language, 'person'), levels.none[language]));

  if (clauses.length === 0) {
    if (!ja) return 'only members of the managing role can read';
    return `管理するロールのメンバーだけが${levels.read.ja}`;
  }
  return clauses.join(ja ? (form === 'polite' ? '。' : '、') : '; ');
}

function groupLines(summary: AccessSummary, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const counts = new Map<string, number>();
  for (const group of summary.groups) {
    const text = readersText(group, summary.steward.roleId, language, 'polite');
    counts.set(text, (counts.get(text) ?? 0) + group.pages.length);
  }
  const groups = [...counts];
  const lines = groups.slice(0, PAGE_LIMIT).map(([text, n]) => `${ja ? `${n} ページ` : plural(n, 'page', 'pages')}: ${text}`);
  const rest = groups.slice(PAGE_LIMIT);
  if (rest.length > 0) {
    const n = rest.reduce((total, [, count]) => total + count, 0);
    lines.push(ja ? `ほか ${rest.length} 組 (${n} ページ)` : `${plural(rest.length, 'more group', 'more groups')} (${plural(n, 'page', 'pages')})`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// The list of changes
// ---------------------------------------------------------------------------------------------

export type ChangeRow = Readonly<{
  subject: AccessChange['subject'];
  page: AccessChange['page'];
  action: AccessChange['action'];
  reasons: readonly AccessReason[];
  before: AccessChange['before'];
  after: AccessChange['after'];
}>;

/** Whether a row only says that a file or past revision follows its page, which the sentences count rather than list. */
const followsPageOnly = (change: Readonly<{ reasons: readonly AccessReason[] }>): boolean =>
  change.reasons.length > 0 && change.reasons.every((reason) => reason === 'follows-page');

const addsManagerOnly = (row: ChangeRow): boolean =>
  row.action !== 'expose-history' && row.reasons.length > 0 && row.reasons.every((reason) => reason === 'steward');

const isPageSubject = (row: ChangeRow): boolean => row.subject.startsWith('page/');

const unitText = (rows: readonly ChangeRow[], n: number, language: PlanLanguage): string => {
  if (rows.every(isPageSubject)) return language === 'ja' ? `${n} ページ` : plural(n, 'page', 'pages');
  return language === 'ja' ? `${n} 件` : plural(n, 'item', 'items');
};

/** The subject of a row in words: the page, or a file or past revision of it. */
function subjectText(row: ChangeRow, pageName: PageNames, language: PlanLanguage): string {
  const name = withTitle(pageName(row.page));
  if (isPageSubject(row)) return name;
  const attachment = row.subject.startsWith('attachment/');
  if (language === 'ja') return `${particle(name, 'の')}${attachment ? '添付' : '過去のバージョン'}`;
  return `${attachment ? 'attachment of' : 'earlier revision of'} ${name}`;
}

/** The rows that changed access, one entry for each set of the same reason and ranges, and a count of those only adding the managers. */
export function changeListLines(
  rows: readonly ChangeRow[],
  values: Readonly<{ accessBefores: readonly AccessValue<ImportExpectedAccess>[]; accessAfters: readonly AccessValue<AccessAfter>[] }>,
  pageName: PageNames,
  language: PlanLanguage,
): string[] {
  if (rows.length === 0) return [];
  const ja = language === 'ja';
  const befores = new Map(values.accessBefores.map((entry) => [entry.digest, entry.value as RangeInput]));
  const afters = new Map(values.accessAfters.map((entry) => [entry.digest, entry.value as RangeInput]));
  const names = new Map(
    values.accessAfters.flatMap(({ value }) => value.principals.flatMap((p) => (p.ref === null || p.name === '' ? [] : [[p.ref, p.name] as const]))),
  );

  const lines = [ja ? `元の閲覧範囲と違う形で取り込むもの (${rows.length} 件)` : `Imported with access that differs from the source (${rows.length})`];
  const added: ChangeRow[] = [];
  const sets = new Map<string, { reason: string; rank: number; from: string; to: string; path: string; rows: ChangeRow[] }>();
  const ordered = [...rows].sort((a, b) => compareUtf8(pageName(a.page).path, pageName(b.page).path) || compareUtf8(a.subject, b.subject));
  for (const row of ordered) {
    if (addsManagerOnly(row)) {
      added.push(row);
      continue;
    }
    const { text: reason, rank } = changeReason(row.action, row.reasons, language);
    const from = rangeText(row.before === null ? null : (befores.get(row.before) ?? null), names, language, false);
    const to = rangeText(afters.get(row.after) ?? null, names, language, true);
    const key = JSON.stringify([reason, from, to]);
    const set = sets.get(key) ?? { reason, rank, from, to, path: pageName(row.page).path, rows: [] };
    set.rows.push(row);
    sets.set(key, set);
  }

  const sorted = [...sets.values()].sort((a, b) => a.rank - b.rank || compareUtf8(a.reason, b.reason) || compareUtf8(a.path, b.path));
  for (const set of sorted.slice(0, PAGE_LIMIT)) {
    const counts = new Map<string, number>();
    for (const row of set.rows) {
      const text = subjectText(row, pageName, language);
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    const items = [...counts].map(([text, n]) => (n > 1 ? `${text}${ja ? ` ${n} 件` : ` (${n})`}` : text));
    lines.push(
      `  ${set.reason} (${unitText(set.rows, set.rows.length, language)}): ${listed(items, language, set.rows.every(isPageSubject) ? 'page' : 'item')}`,
      `    ${ja ? '元の範囲' : 'Source'}: ${set.from}`,
      `    ${ja ? '取り込み後' : 'After import'}: ${set.to}`,
    );
  }
  const rest = sorted.slice(PAGE_LIMIT);
  if (rest.length > 0) {
    const hidden = rest.flatMap((set) => set.rows);
    lines.push(
      ja
        ? `  ほか ${rest.length} 組 (${unitText(hidden, hidden.length, language)})`
        : `  ${plural(rest.length, 'more group', 'more groups')} (${unitText(hidden, hidden.length, language)})`,
    );
  }
  if (added.length > 0) {
    const count = unitText(added, added.length, language);
    lines.push(ja ? `  元の範囲に管理ロールを加えるだけ (${count})` : `  Only the managing role is added (${count})`);
  }
  return lines;
}

/** Every page whose source access is unknown and that the same answer of the mapping file opens to the same readers. */
function singleUnknownLine(summary: AccessSummary, rows: readonly ChangeRow[], language: PlanLanguage): string | null {
  if (rows.length === 0) return null;
  const readers = new Set(summary.groups.map((group) => readersText(group, summary.steward.roleId, language, 'polite')));
  if (readers.size !== 1) return null;
  const unknownOnly = rows.every(
    (row) =>
      row.subject === row.page &&
      row.before === null &&
      row.reasons.includes('unknown-page') &&
      row.reasons.every((reason) => reason === 'unknown-page' || reason === 'steward'),
  );
  if (!unknownOnly) return null;
  const pages = new Set(summary.groups.flatMap((group) => group.pages.map((page) => page.ref as string)));
  const changed = new Set(rows.map((row) => row.page as string));
  if (pages.size !== changed.size || [...changed].some((ref) => !pages.has(ref))) return null;
  const text = readersText(summary.groups[0], summary.steward.roleId, language, 'plain');
  const n = pages.size;
  if (language === 'ja') return `${n} ページは元の閲覧範囲が分からないので、対応付けファイルの指定どおり、${text}ようにします`;
  return `${plural(n, 'page', 'pages')} had unknown access in the source, so ${n === 1 ? 'it follows' : 'they follow'} the mapping file: ${text}`;
}

// ---------------------------------------------------------------------------------------------
// Who can read
// ---------------------------------------------------------------------------------------------

function stewardLines(summary: AccessSummary, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  if (summary.steward.membership === 'implicit-all') {
    return [ja ? 'サインインしている全員が、取り込むすべてのページを読んで管理できます' : 'Everyone who is signed in can read and manage every imported page'];
  }
  const label = roleLabel(summary.steward.roleId, summary.steward.name, language);
  return [ja ? `${label} のメンバーは、取り込むすべてのページを読んで管理できます` : `Members of the ${label} can read and manage every imported page`];
}

/** The status of a person with no name, so that an invited one is worded as such. */
const statusOf = (report: AccessReport, userId: TargetId): number | null => (report.invitedUserIds?.includes(userId) ? UserPublicStatus.INVITED : null);

function activationLines(report: AccessReport, language: PlanLanguage): string[] {
  const n = report.activationIncreases.length;
  if (n === 0) return [];
  const ja = language === 'ja';
  const lines = [ja ? `有効にすると権限が増える人 (${n} 人)` : `People whose access grows once their accounts are active (${n})`];
  for (const person of report.activationIncreases.slice(0, PAGE_LIMIT)) {
    const rows = person.pages.map((page) => `${safe(page.path)} ${LEVEL_PLAIN[page.before][language]} → ${LEVEL_PLAIN[page.after][language]}`);
    lines.push(`  ${personLabel(person.userId, person.name, statusOf(report, person.userId), language)}: ${listed(rows, language)}`);
  }
  const rest = n - PAGE_LIMIT;
  if (rest > 0) lines.push(ja ? `  ほか ${rest} 人` : `  ${plural(rest, 'more person', 'more people')}`);
  lines.push(
    ja
      ? '  この人たちは、アカウントが有効になるまではこれらのページを開けず、有効にすると上の権限を得ます。添付と過去のバージョンにも同じ権限が及びます。元の wiki では読めなかった人も含みます。有効にする前に権限を見直してください'
      : '  These people cannot open these pages until their accounts are active, and then get the listed access. The same access applies to the pages’ attachments and imported earlier versions. Some of them could not read these pages in the source wiki. Review their access before you activate their accounts.',
  );
  return lines;
}

const EXISTING_VERB: Record<string, Words> = {
  read: { ja: '読めます', en: 'read' },
  comment: { ja: 'コメントできます', en: 'comment on' },
  edit: { ja: '編集できます', en: 'edit' },
  manage: { ja: '管理できます', en: 'manage' },
};

function existingRoleLines(report: AccessReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const lines: string[] = [];
  let granting = false;
  for (const role of report.existingRoleAccess) {
    const name = roleLabel(role.roleId, role.name, language);
    if (role.levels.length === 0 || role.members.length === 0) {
      lines.push(ja ? `今ある${name} のメンバーに、新しく広がる権限はありません` : `No current member of the ${name} gains access`);
      continue;
    }
    granting = true;
    const active = role.members.filter((member) => member.status === UserPublicStatus.ACTIVE).length;
    const later = role.members.length - active;
    const members = role.members.map((member) => personLabel(member.userId, member.name, member.status, language));
    for (const { level, pages } of role.levels) {
      const verb = EXISTING_VERB[level][language];
      const note = later === 0 ? '' : ja ? ` (停止中などの ${later} 人は、有効にすると同じことができます)` : ` (${later} more once their accounts are active)`;
      lines.push(
        ja
          ? `今ある${name} のメンバー ${active} 人が、取り込む ${pages.length} ページを${verb}${note}`
          : `${plural(active, 'current member', 'current members')} of the ${name} can ${verb} ${plural(pages.length, 'imported page', 'imported pages')}${note}`,
        `  ${ja ? 'メンバー' : 'Members'}: ${listed(members, language, 'person')}`,
        `  ${ja ? 'ページ' : 'Pages'}: ${listed(pages.map(withTitle), language)}`,
      );
    }
  }
  if (granting) {
    lines.push(ja ? '添付と、一緒に移す過去のバージョンにも同じ権限が及びます' : 'The same access applies to attachments and imported earlier revisions');
  }
  if (lines.length > 0 && report.pending.length > 0) {
    lines.push(ja ? '上のロールのまとめは、権限が決まったページだけを数えています' : 'The role summaries count only pages whose access is decided');
  }
  return lines;
}

const followsPage = (report: AccessReport, kind: 'attachment' | 'revision'): number =>
  report.changes.filter((change) => change.subject.startsWith(`${kind}/`) && change.reasons.includes('follows-page')).length;

function followsAttachmentLines(report: AccessReport, language: PlanLanguage): string[] {
  const n = followsPage(report, 'attachment');
  if (n === 0) return [];
  return [
    language === 'ja'
      ? `添付 ${n} 件は、ページを編集できる人が差し替えや削除もできるようになります (元の wiki では読むだけだった人も含みます)`
      : `${plural(n, 'attachment', 'attachments')} can be replaced or deleted by anyone who can edit the page, including people who could only read them in the source wiki`,
  ];
}

function followsRevisionLines(report: AccessReport, language: PlanLanguage): string[] {
  const n = followsPage(report, 'revision');
  if (n === 0) return [];
  return [
    language === 'ja'
      ? `過去のバージョン ${n} 件は、ページと同じ権限になります`
      : `${plural(n, 'earlier revision gets', 'earlier revisions get')} the same access as their page`,
  ];
}

function unlistedPeopleLines(report: AccessReport, language: PlanLanguage): string[] {
  if (!report.unlistedPeopleWarning) return [];
  return [
    language === 'ja'
      ? '取り込み元のデータに現れないゲストと外部協力者の権限と、各ユーザーのライセンスは確かめていません。この wiki でアカウントを作るか有効にすると、サインインしている全員に与えた権限を得ることがあります。すでにアカウントがあるゲストや外部協力者は、そのアカウントに対応付けると元の制限を引き継げます'
      : 'Access was not verified for guests and external collaborators who do not appear in the imported data, and no one’s license status was checked. If their accounts are created or enabled at the destination, they may receive the permissions granted to all signed-in users. Map guests and external collaborators who already have an account on this wiki to that account to keep their source restrictions.',
  ];
}

function unknownPageLines(report: AccessReport, language: PlanLanguage): string[] {
  const n = new Set(report.changes.filter((change) => change.subject === change.page && change.before === null).map((change) => change.page)).size;
  if (n === 0) return [];
  return [
    language === 'ja'
      ? `元の閲覧範囲が分からなかった ${n} ページは、下の範囲にします`
      : `${plural(n, 'page', 'pages')} had unknown access in the source; ${n === 1 ? 'it gets' : 'they get'} the range below`,
  ];
}

/** The source's anonymous and share-link readers: who loses them, and where they were never checked. */
function publicReaderLines(report: AccessReport, language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const befores = new Map(report.accessBefores.map((entry) => [entry.digest, entry.value]));
  const anonymous = new Set<string>();
  const linkShared = new Set<string>();
  let anonymousUnchecked = false;
  let linkUnchecked = false;
  for (const change of report.changes) {
    const before = change.before === null ? undefined : befores.get(change.before);
    if (!before) continue;
    if (before.anonymous !== null && before.anonymous !== 'none') anonymous.add(change.page);
    if (before.linkClaimant !== null && before.linkClaimant !== 'none') linkShared.add(change.page);
    if (change.reasons.includes('recorded-access') && before.everyone !== null) {
      anonymousUnchecked ||= before.anonymous === null;
      linkUnchecked ||= before.linkClaimant === null;
    }
  }
  const lines: string[] = [];
  const a = anonymous.size;
  const b = linkShared.size;
  if (a > 0 || b > 0) {
    if (ja) {
      const parts = [...(a > 0 ? [`匿名で読めた ${a} ページ`] : []), ...(b > 0 ? [`共有リンクで読めた ${b} ページ`] : [])];
      lines.push(`${parts.join('と、')}は、サインインしたユーザーだけが読めるようになります。共有リンクは作りません`);
    } else {
      const parts = [
        ...(a > 0 ? [`${plural(a, 'page', 'pages')} readable anonymously`] : []),
        ...(b > 0 ? [`${plural(b, 'page', 'pages')} readable by a share link`] : []),
      ];
      const verb = parts.length === 1 && a + b === 1 ? 'becomes' : 'become';
      lines.push(`${parts.join(' and ')} ${verb} readable by signed-in users only. No share link is created`);
    }
  }
  if (anonymousUnchecked && linkUnchecked) {
    lines.push(ja ? '匿名と公開リンクで読めたかは、確かめていません' : 'Whether anonymous or public link access existed was not checked.');
  } else if (anonymousUnchecked) {
    lines.push(ja ? '匿名で読めたかは、確かめていません' : 'Whether anonymous access existed was not checked.');
  } else if (linkUnchecked) {
    lines.push(ja ? '公開リンクで読めたかは、確かめていません' : 'Whether public link access existed was not checked.');
  }
  return lines;
}

function syntheticRoleLines(report: AccessReport, language: PlanLanguage): string[] {
  const roles = report.summary?.syntheticRoles ?? [];
  if (roles.length === 0) return [];
  const ja = language === 'ja';
  const names = roles.map((role) => `${safe(role.name)} (${ja ? `${role.people.length} 人` : plural(role.people.length, 'person', 'people')})`);
  const list = listed(names, language, 'item');
  return [
    ja
      ? `1 人ずつの権限は、次のロールを作って置き換えます (${roles.length} 件): ${list}`
      : `Individual access is replaced by these new roles (${roles.length}): ${list}`,
  ];
}

// ---------------------------------------------------------------------------------------------
// What is still to be decided
// ---------------------------------------------------------------------------------------------

function pendingLines(report: AccessReport, pageName: PageNames, language: PlanLanguage): string[] {
  if (report.pending.length === 0) return [];
  const ja = language === 'ja';
  const n = report.pending.length;
  const rows = report.pending.slice(0, PAGE_LIMIT).map((entry) => {
    const kinds = entry.kinds.map((kind) => KIND_TEXT[kind][language]).join(ja ? '、' : ', ');
    return `  ${safe(pageName(entry.page).path)}: ${kinds}`;
  });
  const rest = n - PAGE_LIMIT;
  if (rest > 0) rows.push(ja ? `  ほか ${rest} ページ` : `  ${plural(rest, 'more page', 'more pages')}`);
  const pending = new Set(report.pending.flatMap((entry) => entry.kinds));
  const example = Object.fromEntries(EXAMPLE_VALUES.filter(([kind]) => pending.has(kind)));
  return [
    ja ? `閲覧範囲を決めていないページ ${n} 件` : `Pages whose access is undecided (${n})`,
    ...rows,
    ja ? '対応付けファイルに書く例 (狭いほうの値です)' : 'Example for the mapping file (the narrower values)',
    `"access": ${JSON.stringify(example)}`,
    // The report does not say which pages are stopped, and a stop outranks the example.
    ja
      ? '"access" の "except" で "stop" にしたページがあれば、その指定も変えてください'
      : 'If "except" in "access" sets a page to "stop", change that entry too',
  ];
}

function differenceLines(report: AccessReport, pageName: PageNames, language: PlanLanguage): string[] {
  const n = report.levelDifferences.length;
  if (n === 0) return [];
  const ja = language === 'ja';
  const rows = report.levelDifferences.slice(0, PAGE_LIMIT).map((difference) => {
    const who =
      difference.principal === 'everyone'
        ? ja
          ? 'サインインしている全員'
          : 'everyone who is signed in'
        : difference.principal === 'role'
          ? `${ja ? '' : 'the '}${roleLabel(difference.targetId as TargetId, difference.name ?? '', language)}`
          : personLabel(difference.targetId as TargetId, difference.name ?? '', statusOf(report, difference.targetId as TargetId), language);
    const path = safe(pageName(difference.page).path);
    let target = path;
    if (difference.subject.startsWith('attachment/')) target = ja ? `${particle(path, 'の')}添付` : `attachment of ${path}`;
    else if (difference.subject.startsWith('revision/')) target = ja ? `${particle(path, 'の')}過去のバージョン` : `earlier revision of ${path}`;
    const source = difference.expected.map((level) => (level === null ? (ja ? '不明' : 'unknown') : LEVEL_PLAIN[level][language])).join('/');
    const candidate =
      difference.candidate === null
        ? ''
        : ja
          ? `、候補 (未承認の試算) ${LEVEL_PLAIN[difference.candidate].ja}`
          : `, candidate (unapproved estimate) ${LEVEL_PLAIN[difference.candidate].en}`;
    return `  ${target} ${who}: ${ja ? '元' : 'source'} ${source}${candidate}`;
  });
  const rest = n - PAGE_LIMIT;
  if (rest > 0) rows.push(ja ? `  ほか ${rest} 件` : `  ${plural(rest, 'more item', 'more items')}`);
  return [ja ? `元の権限と合わないもの ${n} 件` : `Access that does not match the source (${n})`, ...rows];
}

export function formatImportAccessReport(report: AccessReport, language: PlanLanguage, known: KnownPages = new Map()): AccessReportText {
  const summaryPages = new Map<string, ReportPage>();
  for (const group of report.summary?.groups ?? []) for (const page of group.pages) summaryPages.set(page.ref, page);
  const pageName: PageNames = (ref) => {
    const page = summaryPages.get(ref);
    const other = known.get(ref);
    return { path: page?.path ?? other?.path ?? ref, title: page?.title ?? other?.title ?? null };
  };
  const rows = report.changes.filter((change) => !followsPageOnly(change));
  const single = report.summary ? singleUnknownLine(report.summary, rows, language) : null;

  const readers = [
    ...(report.summary ? stewardLines(report.summary, language) : []),
    ...activationLines(report, language),
    ...existingRoleLines(report, language),
    ...followsAttachmentLines(report, language),
    ...unlistedPeopleLines(report, language),
    ...(single !== null
      ? [single]
      : [
          ...(report.summary ? groupLines(report.summary, language) : []),
          ...unknownPageLines(report, language),
          ...changeListLines(rows, report, pageName, language),
        ]),
    ...publicReaderLines(report, language),
    ...followsRevisionLines(report, language),
    ...syntheticRoleLines(report, language),
  ];
  return {
    readers,
    undecided: [...pendingLines(report, pageName, language), ...differenceLines(report, pageName, language)],
    scope: [
      language === 'ja'
        ? 'ここで確かめたのは、計画した時点での、取り込むページの権限です。取り込んだ後に所属・ロール・権限を変えると、読める人も変わります。'
        : 'This covers the access of the imported pages as planned. If you change memberships, roles or permissions after the import, who can read changes too.',
    ],
  };
}
