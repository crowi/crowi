/**
 * The words the import plan report and its access section share: the safe text of a value, the lists of names and pages,
 * the names of levels, reasons, changes, people, roles and ranges, and the rows of the files the upload rules refuse.
 */
import { UserPublicStatus } from '@crowi/api-contract';
import type { Level } from './access-types';
import type { AccessReason } from './plan-access-types';
import type { AccessChange, AttachmentRefusalReason, ImportPermissionLevel, IssueSubject, RefusedAttachmentReport, TargetId } from './plan-types';

export type PlanLanguage = 'ja' | 'en';

export type Words = Readonly<Record<PlanLanguage, string>>;

/** Control and format characters are written as JSON escapes, so a title cannot break the layout. */
export const safe = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

export const PAGE_LIMIT = 20;

export const plural = (n: number | null, one: string, many: string): string => `${n ?? 'unknown'} ${n === 1 ? one : many}`;

const pageLabel = (subject: IssueSubject, language: PlanLanguage): string => {
  const path = subject.path ?? subject.ref ?? (language === 'ja' ? '不明' : 'unknown');
  return safe(path);
};

export const titled = (subject: IssueSubject, language: PlanLanguage): string => {
  const label = pageLabel(subject, language);
  return subject.title === null ? label : `${label} (${safe(subject.title)})`;
};

// Japanese is written with a space between it and Latin letters or digits, and without one between Japanese words.
const endsLatin = (text: string): boolean => /[\x20-\x7e]$/.test(text);
const startsLatin = (text: string): boolean => /^[\x20-\x7e]/.test(text);

/** A Japanese particle after a word: `hanako は`, `全員は`. */
export const particle = (word: string, tail: string): string => `${word}${endsLatin(word) ? ' ' : ''}${tail}`;

type ListUnit = 'page' | 'person' | 'item';

const MORE: Record<ListUnit, Record<PlanLanguage, (rest: number) => string>> = {
  page: { ja: (rest) => `ほか ${rest} ページ`, en: (rest) => `${rest} more ${rest === 1 ? 'page' : 'pages'}` },
  person: { ja: (rest) => `ほか ${rest} 人`, en: (rest) => `${rest} more ${rest === 1 ? 'person' : 'people'}` },
  item: { ja: (rest) => `ほか ${rest} 件`, en: (rest) => `${rest} more ${rest === 1 ? 'item' : 'items'}` },
};

/** The words joined as a sentence lists them, and a note of how many are left out. */
function limited(words: readonly string[], rest: number, language: PlanLanguage, unit: ListUnit = 'page'): string {
  let joined = words.join('');
  if (words.length > 1) {
    const last = words.at(-1) as string;
    const before = words.slice(0, -1);
    joined = language === 'ja' ? `${particle(before.join('、'), 'と')}${startsLatin(last) ? ' ' : ''}${last}` : `${before.join(', ')} and ${last}`;
  }
  if (rest <= 0) return joined;
  return language === 'ja' ? `${joined}、${MORE[unit].ja(rest)}` : `${joined} and ${MORE[unit].en(rest)}`;
}

/** The first 20 of the words, and how many more there are. */
export const listed = (words: readonly string[], language: PlanLanguage, unit: ListUnit = 'page'): string =>
  limited(words.slice(0, PAGE_LIMIT), words.length - Math.min(words.length, PAGE_LIMIT), language, unit);

/** As the attachment list of the web page writes a size (`formatBytes`). */
export function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** The levels from the one that can do the least. */
export const LEVEL_RANK: Record<Level, number> = { none: 0, read: 1, comment: 2, edit: 3, manage: 4 };

/** What someone at a level can do, to end a sentence or a clause: `読める`, `can read`. */
export const LEVEL_PLAIN: Record<Level, Words> = {
  none: { ja: '読めない', en: 'cannot read' },
  read: { ja: '読める', en: 'can read' },
  comment: { ja: 'コメントできる', en: 'can comment' },
  edit: { ja: '編集できる', en: 'can edit' },
  manage: { ja: '管理できる', en: 'can manage' },
};

export const LEVEL_POLITE: Record<Level, Words> = {
  none: { ja: '読めません', en: 'cannot read' },
  read: { ja: '読めます', en: 'can read' },
  comment: { ja: 'コメントできます', en: 'can comment' },
  edit: { ja: '編集できます', en: 'can edit' },
  manage: { ja: '管理できます', en: 'can manage' },
};

export const personLabel = (id: TargetId, name: string, status: number | null, language: PlanLanguage): string => {
  if (name !== '') return safe(name);
  if (status === UserPublicStatus.INVITED) return language === 'ja' ? `招待中のユーザー (${id})` : `Invited user (${id})`;
  return language === 'ja' ? `名前を表示できないユーザー (${id})` : `User whose name is not shown (${id})`;
};

/** `ロール HR` / `role HR`: in English a sentence puts `the` in front. */
export const roleLabel = (id: TargetId, name: string, language: PlanLanguage): string => {
  if (name !== '') return language === 'ja' ? `ロール ${safe(name)}` : `role ${safe(name)}`;
  return language === 'ja' ? `名前を表示できないロール (${id})` : `role whose name is not shown (${id})`;
};

const ACTION_TEXT: Record<AccessChange['action'], Words> = {
  'replace-page-access': { ja: 'ページの権限を置き換える', en: 'page access is replaced' },
  'narrow-page-access': { ja: 'ページの権限を狭める', en: 'page access is narrowed' },
  'expose-history': { ja: '過去のバージョンを読めるようにする', en: 'earlier revisions become readable' },
  'replace-attachment-access': { ja: '添付の権限を置き換える', en: 'attachment access is replaced' },
  'narrow-history-access': { ja: '過去のバージョンの権限を狭める', en: 'access to earlier revisions is narrowed' },
  'narrow-attachment-access': { ja: '添付の権限を狭める', en: 'attachment access is narrowed' },
  'accept-recorded-access': { ja: '記録されていた、サインインしたユーザーの範囲を使う', en: 'the recorded signed-in range is used' },
  'change-page-access': { ja: 'ページの権限を変える', en: 'page access is changed' },
};

/** Where a change stands among the others when its row has no reason: replacing first, narrowing last. */
const ACTION_RANK: Record<AccessChange['action'], number> = {
  'expose-history': 0,
  'replace-page-access': 1,
  'replace-attachment-access': 1,
  'accept-recorded-access': 2,
  'change-page-access': 2,
  'narrow-page-access': 3,
  'narrow-history-access': 3,
  'narrow-attachment-access': 3,
};

/** The reasons of a row in the order the report words them. */
const REASON_WORDS: readonly (readonly [AccessReason, Words])[] = [
  ['allowed-when-activated', { ja: '有効にすると広がることを許す', en: 'may widen when accounts are activated' }],
  ['file-like-page', { ja: '添付をページに合わせる', en: 'attachments follow their page' }],
  ['history-like-page', { ja: '過去のバージョンをページに合わせる', en: 'earlier revisions follow their page' }],
  ['unknown-page', { ja: '指定した読み手にする', en: 'replaced by the readers you named' }],
  ['recorded-access', { ja: '記録されていた範囲を使う', en: 'the recorded range is used' }],
  ['mapped-role', { ja: '対応付けたロールに権限を与える', en: 'a mapped role is given access' }],
  ['public-page', { ja: '公開の範囲を置き換える', en: 'public access is replaced' }],
  ['file-narrow-page', { ja: '添付に合わせてページを狭める', en: 'pages are narrowed to their attachments' }],
  ['history-narrow-page', { ja: '過去のバージョンに合わせてページを狭める', en: 'pages are narrowed to their history' }],
  ['cannot-express', { ja: 'そのまま表せないので狭める', en: 'narrowed because it cannot be expressed' }],
  ['source-wider', { ja: '元のほうが広い', en: 'the source was wider' }],
  ['steward', { ja: '管理ロールを加える', en: 'the managing role is added' }],
  ['follows-page', { ja: 'ページの権限に合わせる', en: 'same access as the page' }],
];

/** The words of a row's change and its place among the rows; a row without reasons is worded by its action. */
export function changeReason(
  action: AccessChange['action'],
  reasons: readonly AccessReason[],
  language: PlanLanguage,
): Readonly<{ text: string; rank: number }> {
  const given = REASON_WORDS.flatMap(([reason, words], i) => (reasons.includes(reason) ? [{ words, rank: i + 1 }] : []));
  if (given.length === 0) return { text: ACTION_TEXT[action][language], rank: ACTION_RANK[action] };
  const exposes = action === 'expose-history';
  const parts = [...(exposes ? [ACTION_TEXT[action]] : []), ...given.map((entry) => entry.words)];
  return { text: parts.map((words) => words[language]).join(language === 'ja' ? '・' : ', '), rank: exposes ? 0 : given[0].rank };
}

export type RangeInput = Readonly<{
  everyone: ImportPermissionLevel | null;
  anonymous: ImportPermissionLevel | null;
  linkClaimant: ImportPermissionLevel | null;
  principals: readonly Readonly<{ principal: 'person' | 'role'; ref: string | null; level: ImportPermissionLevel; name?: string }>[];
}>;

const principalLabel = (principal: RangeInput['principals'][number], names: ReadonlyMap<string, string>, language: PlanLanguage): string => {
  const name = principal.name || (principal.ref !== null ? names.get(principal.ref) : undefined);
  if (principal.principal === 'role') {
    if (!name) return language === 'ja' ? '名前を表示できないロール' : 'role whose name is not shown';
    return language === 'ja' ? `ロール ${safe(name)}` : `role ${safe(name)}`;
  }
  if (!name) return language === 'ja' ? '名前を表示できないユーザー' : 'user whose name is not shown';
  return safe(name);
};

/** A viewing range: everyone, then anonymous and share-link readers, then each principal; `after` leaves out the ones like everyone. */
export function rangeText(range: RangeInput | null, names: ReadonlyMap<string, string>, language: PlanLanguage, after: boolean): string {
  const ja = language === 'ja';
  if (range === null) return ja ? '分からない' : 'unknown';
  const level = (value: ImportPermissionLevel) => LEVEL_PLAIN[value][language];
  const parts: string[] = [];
  if (range.everyone === null) parts.push(ja ? '全員の権限は不明' : 'access of everyone is unknown');
  else parts.push(ja ? `全員は${level(range.everyone)}` : `everyone ${level(range.everyone)}`);
  if (range.anonymous === null) parts.push(ja ? 'サインインなしで読めたかは不明' : 'unknown whether readable without signing in');
  else if (range.anonymous !== 'none') parts.push(ja ? `サインインなしでも${level(range.anonymous)}` : `without signing in: ${level(range.anonymous)}`);
  if (range.linkClaimant === null) parts.push(ja ? '共有リンクで読めたかは不明' : 'unknown whether readable by share link');
  else if (range.linkClaimant !== 'none') parts.push(ja ? `共有リンクでも${level(range.linkClaimant)}` : `by share link: ${level(range.linkClaimant)}`);
  for (const principal of range.principals) {
    if (after && principal.level === range.everyone) continue;
    const label = principalLabel(principal, names, language);
    if (ja) parts.push(`${particle(label, 'は')}${level(principal.level)}`);
    else parts.push(`${principal.principal === 'role' ? 'the ' : ''}${label} ${level(principal.level)}`);
  }
  return parts.join(ja ? '、' : ', ');
}

export const REFUSAL_REASONS: Record<AttachmentRefusalReason, Words> = {
  'disallowed-mime': { ja: '形式が許可されていない', en: 'type not allowed' },
  'too-large': { ja: '上限より大きい', en: 'over the upload limit' },
};

/** Every refused file, at most 20 of them in words. */
export function refusedRows(files: readonly RefusedAttachmentReport[], language: PlanLanguage): string[] {
  const ja = language === 'ja';
  const rows = files.slice(0, PAGE_LIMIT).map((file) => {
    const reasons = file.reasons.map((reason) => REFUSAL_REASONS[reason][language]).join(ja ? '、' : ', ');
    const size = formatSize(file.size);
    const limit = formatSize(file.maxBytes);
    return `${titled(file.page, language)}: ${safe(file.fileName)} (${reasons}${ja ? '、' : ', '}${size}${ja ? '、上限 ' : ', limit '}${limit})`;
  });
  const rest = files.length - PAGE_LIMIT;
  if (rest > 0) rows.push(ja ? `ほか ${rest} 件は機械可読報告にあります。` : `${rest} more are in the machine-readable report.`);
  return rows;
}
