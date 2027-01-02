/**
 * The fixed ja / en text of `crowi-admin import sources`, `prepare` and `check`. Every value put into it is an
 * identifier, a fixed code or a count: no message of an error or a diagnostic, path, locator or credential.
 */
import { ImportBundleError, type ImportBundleErrorCode, type ValidationReport } from '@crowi/import-contract';

export type ImportTextLanguage = 'en' | 'ja';

export const text = (lang: ImportTextLanguage, en: string, ja: string): string => (lang === 'ja' ? ja : en);

const JA_ERRORS: Record<ImportBundleErrorCode, string> = {
  'import.bundle.unsealed': 'bundle が封印されていません。',
  'import.bundle.layout': 'bundle の directory の構成か権限が想定と違います。',
  'import.bundle.io': 'bundle の file 操作に失敗しました。',
  'import.bundle.seal_uncertain': 'bundle は公開しましたが、書込みが確定したか分かりません。',
  'import.bundle.unsupported_schema_version': 'bundle の schema のバージョンに対応していません。',
  'import.bundle.unknown_required_feature': 'bundle がこの Crowi にない機能を必要としています。',
  'import.bundle.invalid_schema': '値が bundle の schema に合いません。',
  'import.bundle.unknown_field': '定義されていない field があります。',
  'import.bundle.noncanonical': 'byte 列が正規形の JSON ではありません。',
  'import.bundle.digest_mismatch': 'digest が一致しません。',
  'import.bundle.size_mismatch': 'サイズが一致しません。',
  'import.bundle.count_mismatch': 'レコードの件数が一致しません。',
  'import.ref.invalid': '取り込み元の参照が不正です。',
  'import.revision.order': 'バージョンの順序が正しくありません。',
  'import.link.order': 'link の順序が正しくありません。',
  'import.link.parse_failed': '本文を解析できませんでした。',
  'import.link.unlocated_destination': '本文の link 先の位置を特定できません。',
  'import.link.overlap': '本文の link 先が重なっています。',
  'import.link.missing_destination': '本文の link 先に link のレコードがありません。',
  'import.link.extra_destination': '本文に無い link 先のレコードがあります。',
  'import.link.destination_mismatch': 'link のレコードが本文の link 先と一致しません。',
  'import.link.invalid_classification': 'link の分類が link 先と矛盾しています。',
  'import.bound.exceeded': 'サイズの上限を超えました。',
  'import.checkpoint.unsupported': 'この取得は再開できません。',
  'import.checkpoint.mismatch': 'checkpoint は別の取得のものです。',
  'import.checkpoint.invalid': 'checkpoint が無いか壊れています。',
  'import.bundle.state': '今の状態ではこの操作はできません。',
  'import.bundle.aborted': '操作は中断されました。',
  'import.bundle.incomplete': '取得が完了していません。',
  'import.source.invalid_selection': '取り込み元の selection が不正です。',
  'import.source.no_pages': '選んだ範囲にページがありません。',
  'import.source.unavailable': '取り込み元を使えません。',
  'import.source.read_failed': '取り込み元を読めませんでした。',
  'import.source.unsupported_entry': '取り込み元に対応していない項目があります。',
  'import.source.invalid_encoding': '取り込み元の名前か本文の文字コードが不正です。',
  'import.source.changed': '読取り中に取り込み元が変わりました。',
  'import.source.access_denied': '取り込み元がアクセスを拒否しました。',
  'import.source.invalid_response': '取り込み元が想定外の応答を返しました。',
  'import.source.result_limit': '取り込み元が選んだ範囲の全部を返せません。',
  'import.source.credential_in_content': '取り込み元の URL に資格情報が含まれています。',
  'import.input.output_overlap': '出力先は入力の directory の外にする必要があります。',
  'import.validation.duplicate_natural_key': '同じ自然キーが複数回使われています。',
  'import.validation.duplicate_ref': '同じ参照が複数回使われています。',
  'import.validation.duplicate_diagnostic_id': '同じ診断 ID が複数回使われています。',
  'import.validation.unresolved_ref': '参照先のレコードがありません。',
  'import.validation.wrong_ref_kind': '参照先のレコードの種類が違います。',
  'import.validation.diagnostic_reference_missing': '参照している診断がありません。',
  'import.validation.diagnostic_reference_mismatch': '参照している診断の内容が参照元と合いません。',
  'import.validation.parent_cycle': 'ページの親子関係が循環しています。',
  'import.validation.parent_missing_diagnostic': '親が無いページに診断がありません。',
  'import.validation.page_revision_missing': 'バージョンの無いページがあります。',
  'import.validation.current_revision_mismatch': 'ページの現在のバージョンが一致しません。',
  'import.validation.history_capability_mismatch': '履歴の対応範囲がバージョンと矛盾しています。',
  'import.validation.history_access_claim_invalid': '履歴のアクセス権の申告を確かめられません。',
  'import.validation.history_access_diagnostic_missing': '判断が必要な履歴のアクセス権に診断がありません。',
  'import.validation.history_order_decision_missing': '変換した履歴の順序に決定がありません。',
  'import.validation.policy_missing': 'ページか添付に権限のレコードがありません。',
  'import.validation.attachment_access_mismatch': '添付の内容が権限のレコードと矛盾しています。',
  'import.validation.attachment_blob_mismatch': '添付が file と一致しません。',
  'import.validation.unreferenced_blob': 'どの添付も使っていない file があります。',
  'import.validation.coverage_contradiction': '申告した対応範囲がレコードと矛盾しています。',
  'import.validation.coverage_loss_missing': '不完全な対応範囲に損失の診断がありません。',
  'import.validation.link_diagnostic_mismatch': '解決できない link の診断が link と一致しません。',
  'import.validation.diagnostic_target_invalid': '診断の対象がその種類に許されていません。',
  'import.validation.decision_target_invalid': '取得の決定が診断に合いません。',
  'import.validation.blocking_decision_missing': '続行を止める損失に、取得の決定がありません。',
  'import.validation.blocking_not_releasable': '続行を止める診断は、決定では解除できません。',
  'import.validation.snapshot_diagnostic_missing': '時点が揃わない取得に、欠落の診断がありません。',
  'import.validation.missing_record_diagnostic': '存在しない人の参照に診断がありません。',
};

/**
 * `fixable`: goes away when the source is changed. `check`: the result of a selection or a conversion, not necessarily
 * something to change. `absent`: information the source does not have, whatever its content.
 */
type DiagnosticGroup = 'fixable' | 'check' | 'absent';

/** The codes a diagnostic can carry that are not codes of the SDK's own errors. */
export const DIAGNOSTIC_TEXT: Record<string, { group: DiagnosticGroup } & Record<ImportTextLanguage, string>> = {
  'import.link.unresolved_not_found': { group: 'fixable', en: 'The linked page or file is not found', ja: 'リンク先のページや file が見つからない' },
  'import.link.unresolved_ambiguous': { group: 'fixable', en: 'More than one item matches the link target', ja: 'リンク先に当たるものが複数ある' },
  'import.link.unresolved_unsupported': { group: 'fixable', en: 'This kind of link cannot be kept', ja: 'この書き方のリンクは保てない' },
  'import.link.unresolved_unreadable': { group: 'fixable', en: 'The link target cannot be read', ja: 'リンク先を読めない' },
  'import.markdown.missing_parent': {
    group: 'fixable',
    en: 'A folder above the page has no index.md or README.md',
    ja: '上のフォルダに index.md か README.md が無い',
  },
  'import.markdown.unused_asset': {
    group: 'fixable',
    en: 'A file no page refers to (not imported)',
    ja: 'どのページからも参照されていない file (取り込まない)',
  },
  'import.markdown.outside_selection': {
    group: 'check',
    en: 'Left out by the selection (.git is always left out)',
    ja: '選択から外れた file か folder (.git は常に外れる)',
  },
  'import.markdown.index_wins': {
    group: 'check',
    en: "Both index.md and README.md exist; index.md is the folder's page",
    ja: 'index.md と README.md があり、index.md をフォルダのページにする',
  },
  'import.markdown.linked_image': { group: 'check', en: 'A linked image is rewritten as HTML', ja: 'リンク付きの画像を HTML に書き換える' },
  'import.confluence.body_conversion': { group: 'check', en: 'Part of a body changes or is lost in conversion', ja: '変換で本文の一部の形が変わるか失われる' },
  'import.notion.body_conversion': { group: 'check', en: 'Part of a body changes or is lost in conversion', ja: '変換で本文の一部の形が変わるか失われる' },
  'import.notion.property_loss': { group: 'check', en: 'Part of a property value changes or is lost', ja: 'プロパティの値の一部が変わるか失われる' },
  'import.markdown.missing_author': { group: 'absent', en: 'No author is recorded', ja: '著者が記録されていない' },
  'import.markdown.missing_dates': { group: 'absent', en: 'No creation or update time is recorded', ja: '作成日時と更新日時が記録されていない' },
  'import.markdown.missing_history': { group: 'absent', en: 'No past versions, only the current content', ja: '過去のバージョンが無く、現在の内容だけ' },
  'import.markdown.missing_permission': { group: 'absent', en: 'No access rules on each page or attachment', ja: 'ページや添付ごとの閲覧権限の指定が無い' },
  'import.markdown.missing_permissions_scope': { group: 'absent', en: 'No access rules for the folder as a whole', ja: 'フォルダ全体の閲覧権限の指定が無い' },
  'import.markdown.snapshot_limit': {
    group: 'absent',
    en: 'Changing the folder while it is read can leave the content inconsistent (changes are compared)',
    ja: '読み取っている間にフォルダを変えると、内容が揃わないことがある (変化は照合する)',
  },
  'import.markdown.unavailable_page_data': {
    group: 'absent',
    en: 'Comments and other data attached to pages cannot be read',
    ja: 'コメントなど、ページに付くデータは読めない',
  },
};

export const isKnownImportCode = (code: string): code is ImportBundleErrorCode => Object.hasOwn(JA_ERRORS, code);

/** `null` for a code only its plugin knows. */
export function describeCode(code: string, lang: ImportTextLanguage): string | null {
  if (isKnownImportCode(code)) return lang === 'ja' ? JA_ERRORS[code] : new ImportBundleError(code).message;
  return Object.hasOwn(DIAGNOSTIC_TEXT, code) ? DIAGNOSTIC_TEXT[code][lang] : null;
}

type NextKey =
  | 'sources'
  | 'descriptor'
  | 'incomplete'
  | 'unknownSource'
  | 'inputFile'
  | 'selection'
  | 'emptySelection'
  | 'fixSource'
  | 'sourceChanged'
  | 'access'
  | 'sourceRead'
  | 'smaller'
  | 'overlap'
  | 'layout'
  | 'notABundle'
  | 'badCandidate'
  | 'bundleIo'
  | 'sealUncertain'
  | 'state'
  | 'unsealed'
  | 'damaged'
  | 'noResume'
  | 'checkpoint'
  | 'version'
  | 'interruptedPrepare'
  | 'interrupted'
  | 'incompatible'
  | 'bundleContent'
  | 'decisions'
  | 'internal';

const NEXT: Record<NextKey, Record<ImportTextLanguage, string>> = {
  sources: {
    en: 'Check crowi.config.json and package.json of this project, and that every plugin listed there is installed.',
    ja: 'この project の crowi.config.json と package.json を確かめ、記載した plugin がすべて install されているか見てください。',
  },
  descriptor: {
    en: 'Check the source plugins listed in crowi.config.json and their versions: update or remove the one that does not fit this Crowi, then run `crowi-admin import sources` again.',
    ja: 'crowi.config.json に記載した取り込み元の plugin とそのバージョンを確かめ、この Crowi に合わないものを更新するか外してから、`crowi-admin import sources` をもう一度実行してください。',
  },
  incomplete: {
    en: 'Check the source plugin and its version, --input and --selection. If a checkpoint remains, run the same command with --resume; otherwise use a new --out.',
    ja: '取り込み元の plugin とそのバージョン、--input、--selection を確かめてください。checkpoint が残っていれば同じコマンドに --resume を付けて実行し、残っていなければ新しい --out を指定してください。',
  },
  unknownSource: {
    en: 'Run `crowi-admin import sources` and pass one of the names it lists.',
    ja: '`crowi-admin import sources` を実行し、表示される名前を指定してください。',
  },
  inputFile: {
    en: 'Check that the file given to --selection or --decisions exists, is a regular file you can read, holds valid JSON and is within the size limit.',
    ja: '--selection や --decisions に指定した file が存在し、読める通常の file で、正しい JSON が入っていて、サイズの上限内か確かめてください。',
  },
  selection: {
    en: 'Fix the --selection file as the source requires (the Markdown source needs a JSON object with `instance` and `dataset`).',
    ja: '--selection の file を取り込み元の要求に合わせて直してください (Markdown は `instance` と `dataset` を持つ JSON が必要です)。',
  },
  emptySelection: {
    en: 'Check --input and --selection: together they select no page.',
    ja: '--input と --selection を確かめてください。合わせるとページが 1 件も選ばれていません。',
  },
  fixSource: { en: 'Fix the source, then run prepare again with a new --out.', ja: '取り込み元を直し、新しい --out を指定して prepare をやり直してください。' },
  sourceChanged: {
    en: 'Stop changing the source, then run prepare again with a new --out.',
    ja: '取り込み元の変更を止めてから、新しい --out を指定して prepare をやり直してください。',
  },
  access: {
    en: 'Check the --credentials file and what those credentials may read, then run prepare again.',
    ja: '--credentials の file と、その資格情報で読める範囲を確かめてから、prepare をやり直してください。',
  },
  sourceRead: {
    en: 'Check that the --input location is reachable and readable. If a checkpoint remains, run the same command with --resume; otherwise use a new --out.',
    ja: '--input の場所に到達でき読めることを確かめてください。checkpoint が残っていれば同じコマンドに --resume を付けて実行し、残っていなければ新しい --out を指定してください。',
  },
  smaller: {
    en: 'Select a smaller part with --selection, then run prepare with a new --out.',
    ja: '--selection で範囲を小さくし、新しい --out を指定して prepare してください。',
  },
  overlap: { en: 'Choose an --out outside the --input directory.', ja: '--input の directory の外を --out に指定してください。' },
  layout: {
    en: 'For a new extraction, choose an --out that does not exist yet. For --resume or --recover-seal, the directory must be a bundle that only you can read (mode 0700).',
    ja: '新しく取得する場合は、まだ存在しない --out を指定してください。--resume と --recover-seal では、自分だけが読める (0700) bundle の directory が必要です。',
  },
  notABundle: {
    en: 'Pass the bundle directory that `import prepare` sealed, readable only by you (mode 0700).',
    ja: '`import prepare` が封印した bundle の directory を指定してください。自分だけが読める (0700) 必要があります。',
  },
  badCandidate: {
    en: 'The candidate in this directory cannot be published. Run prepare again with a new --out.',
    ja: 'この directory の候補は公開できません。新しい --out を指定して prepare をやり直してください。',
  },
  bundleIo: {
    en: 'Check the free space and the permissions of the bundle directory and its parent. If a sealed candidate remains, run prepare --out <dir> --recover-seal.',
    ja: 'bundle の directory とその親の空き容量と権限を確かめてください。封印の候補が残っている場合は prepare --out <dir> --recover-seal を実行してください。',
  },
  sealUncertain: {
    en: 'Run `crowi-admin import check <dir>` to see whether the bundle is sealed.',
    ja: '`crowi-admin import check <dir>` で封印できているか確かめてください。',
  },
  state: {
    en: 'The bundle may already be sealed: run `crowi-admin import check <dir>`. To extract again, use a new --out.',
    ja: 'すでに封印されている可能性があります。`crowi-admin import check <dir>` で確かめてください。取り直すときは新しい --out を指定してください。',
  },
  unsealed: {
    en: 'Check that the directory path is right. Then finish the extraction with prepare --resume, or publish a finished candidate with prepare --out <dir> --recover-seal.',
    ja: 'directory の path が正しいか確かめてください。正しければ、prepare --resume で取得を完了するか、完成した候補を prepare --out <dir> --recover-seal で公開してください。',
  },
  damaged: {
    en: 'The bundle does not match what was sealed. Do not use it; run prepare again with a new --out.',
    ja: 'bundle が封印した内容と一致しません。使わずに、新しい --out を指定して prepare をやり直してください。',
  },
  noResume: {
    en: 'This source cannot resume. Run prepare without --resume and with a new --out.',
    ja: 'この取り込み元は再開できません。--resume を外し、新しい --out を指定して prepare してください。',
  },
  checkpoint: {
    en: 'Resume with the same --input-kind, --input and --selection as before, or run prepare with a new --out.',
    ja: '前回と同じ --input-kind・--input・--selection で再開するか、新しい --out を指定して prepare してください。',
  },
  version: {
    en: 'Use a source plugin and a Crowi of versions that support each other.',
    ja: '互いに対応するバージョンの取り込み元 plugin と Crowi を使ってください。',
  },
  interruptedPrepare: {
    en: 'To continue, run the same command with --resume (same --input-kind, --input and --selection). If the source cannot resume, use a new --out. If it stopped while sealing, run prepare --out <dir> --recover-seal.',
    ja: '続ける場合は、同じコマンドに --resume を付けて実行してください (--input-kind・--input・--selection は同じもの)。再開できない取り込み元では新しい --out を指定してください。封印中に止まった場合は prepare --out <dir> --recover-seal を実行してください。',
  },
  interrupted: { en: 'Run the command again.', ja: 'コマンドをもう一度実行してください。' },
  incompatible: {
    en: 'Check that `crowi-admin import sources` lists the --input-kind you passed, that the --decisions file is an array of {diagnostic, action, reason}, and the version of the source plugin.',
    ja: '指定した --input-kind が `crowi-admin import sources` の表示にあるか、--decisions の file が {diagnostic, action, reason} の配列か、取り込み元の plugin のバージョンが合っているかを確かめてください。',
  },
  bundleContent: {
    en: 'The source produced a bundle that fails the check. Fix what the codes point at in the source, then run prepare again with a new --out.',
    ja: '取り込み元から作った bundle が検査に通りません。code が指す箇所を取り込み元で直し、新しい --out を指定して prepare をやり直してください。',
  },
  decisions: {
    en: 'Write a JSON file [{"diagnostic":"<id>","action":"<action>","reason":"<why>"}] for the rows above, and run prepare again with --decisions, the same source and --selection, and a new --out. Editing this directory or --recover-seal does not pass.',
    ja: '上の行について [{"diagnostic":"<id>","action":"<action>","reason":"<理由>"}] の形の JSON file を作り、同じ取り込み元と --selection で、--decisions を付けて新しい --out へ取得し直してください。この directory を編集しても --recover-seal しても通りません。',
  },
  internal: {
    en: 'Check the configuration and the plugins of this project (the cause is not printed), then run the command again.',
    ja: 'この project の設定と plugin を確かめてから (原因の文は表示しません)、コマンドをもう一度実行してください。',
  },
};

export const nextText = (key: NextKey, lang: ImportTextLanguage): string => NEXT[key][lang];

/** What the operator does after a failure with `code`. */
export function nextForCode(code: string): NextKey {
  switch (code) {
    case 'import.source.invalid_selection':
      return 'selection';
    case 'import.source.no_pages':
      return 'emptySelection';
    case 'import.source.changed':
      return 'sourceChanged';
    case 'import.source.access_denied':
      return 'access';
    case 'import.source.unavailable':
    case 'import.source.read_failed':
    case 'import.source.invalid_response':
      return 'sourceRead';
    case 'import.source.result_limit':
    case 'import.bound.exceeded':
      return 'smaller';
    case 'import.bundle.incomplete':
      return 'incomplete';
    case 'import.input.output_overlap':
      return 'overlap';
    case 'import.bundle.layout':
      return 'layout';
    case 'import.bundle.io':
      return 'bundleIo';
    case 'import.bundle.seal_uncertain':
      return 'sealUncertain';
    case 'import.bundle.state':
      return 'state';
    case 'import.bundle.unsealed':
      return 'unsealed';
    case 'import.bundle.digest_mismatch':
    case 'import.bundle.size_mismatch':
    case 'import.bundle.count_mismatch':
    case 'import.bundle.noncanonical':
      return 'damaged';
    case 'import.checkpoint.unsupported':
      return 'noResume';
    case 'import.checkpoint.mismatch':
    case 'import.checkpoint.invalid':
      return 'checkpoint';
    case 'import.bundle.unsupported_schema_version':
    case 'import.bundle.unknown_required_feature':
      return 'version';
    default:
      if (code.startsWith('import.source.')) return 'fixSource';
      return isKnownImportCode(code) ? 'bundleContent' : 'internal';
  }
}

/** `import check` takes a directory and none of the options of `prepare`. */
export const nextForCheck = (code: string): NextKey => (code === 'import.bundle.layout' ? 'notABundle' : nextForCode(code));

const RECOVERABLE: readonly NextKey[] = ['layout', 'bundleIo', 'sealUncertain', 'state', 'unsealed', 'version', 'internal'];

/** `--recover-seal` reads no source: whatever is wrong with the candidate itself, only a new extraction helps. */
export function nextForRecoverSeal(code: string): NextKey {
  const next = nextForCode(code);
  return RECOVERABLE.includes(next) ? next : 'badCandidate';
}

// --- the bundle -------------------------------------------------------------------

type BundleReport = Pick<
  ValidationReport,
  | 'counts'
  | 'blobCount'
  | 'capabilities'
  | 'issuesTruncated'
  | 'diagnosticCountsByCode'
  | 'diagnosticCountsComplete'
  | 'requiredDecisionCount'
  | 'acceptedExtractionDecisionCount'
> &
  // The protected report drops the message of an issue.
  Readonly<{ issues: readonly Pick<ValidationReport['issues'][number], 'code'>[] }>;

/** The command that succeeded, or `null` when the next step is already on a line of its own. */
type Retry = 'prepare' | 'check' | null;

type Words = Readonly<Record<ImportTextLanguage, string>>;

const COUNT_LABELS: Record<keyof NonNullable<BundleReport['counts']> | 'blob', Words | null> = {
  person: { en: 'people', ja: '人' },
  role: { en: 'roles', ja: 'ロール' },
  roleMembership: { en: 'memberships', ja: '所属' },
  page: { en: 'pages', ja: 'ページ' },
  revision: { en: 'versions', ja: 'バージョン' },
  policy: { en: 'access records', ja: '閲覧権限の記録' },
  attachment: { en: 'attachments', ja: '添付' },
  link: { en: 'links', ja: 'リンク' },
  // The diagnostics have a line of their own.
  diagnostic: null,
  blob: { en: 'stored files', ja: 'ファイルの実体' },
};

const PERMISSIONS: Record<NonNullable<BundleReport['capabilities']>['pages']['permissions'], Words> = {
  absent: { en: 'not in the source', ja: '取り込み元に無い' },
  partial: { en: 'read in part', ja: '一部だけ読めた' },
  complete: { en: 'read in full', ja: 'すべて読めた' },
};

const HISTORY: Record<NonNullable<BundleReport['capabilities']>['pages']['history'], Words> = {
  unavailable: { en: 'not available', ja: '取得できない' },
  'current-only': { en: 'current versions only', ja: '現在のバージョンだけ' },
  available: { en: 'past versions included', ja: '過去のバージョンも読めた' },
};

const CHECKPOINT: Record<NonNullable<BundleReport['capabilities']>['checkpoint'], Words> = {
  none: { en: 'not supported', ja: 'できない' },
  resumable: { en: 'supported', ja: 'できる' },
};

const RETRY: Record<NonNullable<Retry>, Words> = {
  prepare: {
    en: 'To fix them, change the source and run prepare again with a new --out.',
    ja: '直す場合は、取り込み元を直してから、新しい --out で prepare をやり直してください。',
  },
  check: {
    en: 'To fix them, change the source and run `crowi-admin import prepare` with a new --out.',
    ja: '直す場合は、取り込み元を直してから `crowi-admin import prepare` を新しい --out で実行してください。',
  },
};

function countLines(lang: ImportTextLanguage, { counts, blobCount }: BundleReport): string[] {
  if (!counts) return [];
  const all = { ...counts, blob: blobCount };
  const entries = (Object.keys(COUNT_LABELS) as (keyof typeof COUNT_LABELS)[]).flatMap((kind) => {
    const label = COUNT_LABELS[kind];
    return label ? [`${label[lang]}${text(lang, ':', '')} ${all[kind]}`] : [];
  });
  return [`${text(lang, 'Counts', '件数')}: ${entries.join(text(lang, ', ', '、'))}`];
}

function coverageLines(lang: ImportTextLanguage, { capabilities }: BundleReport): string[] {
  if (!capabilities) return [];
  const { pages, attachments, checkpoint } = capabilities;
  return [
    text(lang, 'What was read from the source:', '取り込み元から読めた範囲:'),
    `  ${text(lang, 'page access rules', 'ページの閲覧権限')}: ${PERMISSIONS[pages.permissions][lang]}`,
    `  ${text(lang, 'page history', 'ページの履歴')}: ${HISTORY[pages.history][lang]}`,
    `  ${text(lang, 'attachment access rules', '添付の閲覧権限')}: ${PERMISSIONS[attachments.permissions][lang]}`,
    `  ${text(lang, 'resuming an interrupted read', '中断した取得の再開')}: ${CHECKPOINT[checkpoint][lang]}`,
  ];
}

function issueLines(lang: ImportTextLanguage, { issues, issuesTruncated }: BundleReport): string[] {
  if (issues.length === 0) return [];
  const counts = new Map<string, number>();
  for (const { code } of issues) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [
    text(lang, 'Problems found:', '見つかった問題:'),
    ...[...counts].map(([code, count]) => `  ${code}: ${count} — ${describeCode(code, lang) ?? ''}`),
    ...(issuesTruncated ? [text(lang, '  (the check stopped at the limit of problems)', '  (問題の件数が上限に達したので検査を打ち切りました)')] : []),
  ];
}

function diagnosticLines(lang: ImportTextLanguage, report: BundleReport, retry: Retry): string[] {
  const { counts, diagnosticCountsByCode, diagnosticCountsComplete: complete, requiredDecisionCount, acceptedExtractionDecisionCount: accepted } = report;
  const amount = (count: number) => (complete ? `${count}` : text(lang, `at least ${count}`, `少なくとも ${count}`));

  const groups: Record<DiagnosticGroup | 'other', string[]> = { fixable: [], check: [], other: [], absent: [] };
  for (const { code, count } of [...diagnosticCountsByCode].sort((a, b) => (a.code < b.code ? -1 : 1))) {
    const description = describeCode(code, lang);
    const counted = `${amount(count)}${text(lang, '', ' 件')}`;
    const group = Object.hasOwn(DIAGNOSTIC_TEXT, code) ? DIAGNOSTIC_TEXT[code].group : 'other';
    // The SDK's messages end in a period, which does not fit before the count.
    groups[group].push(description ? `  ${description.replace(/[.。]$/, '')}: ${counted} (${code})` : `  ${code}: ${counted}`);
  }
  const section = (heading: string, rows: readonly string[], ...after: string[]) => (rows.length === 0 ? [] : [heading, ...rows, ...after]);

  const lines: string[] = [];
  if (complete && groups.fixable.length + groups.check.length + groups.other.length === 0) {
    lines.push(text(lang, 'There is nothing to fix.', '直せる問題はありません。'));
  }
  if (counts) {
    const notes: string[] = [];
    if (!complete || requiredDecisionCount !== counts.diagnostic) {
      const decided = amount(requiredDecisionCount);
      notes.push(text(lang, `${decided} of them are decided in the target plan`, `うち移行先の計画で決めるもの ${decided} 件`));
    }
    if (accepted > 0) {
      notes.push(text(lang, `${amount(accepted)} losses were accepted while reading`, `取得のときに受け入れた損失 ${amount(accepted)} 件`));
    }
    const note = notes.length === 0 ? '' : ` (${notes.join(text(lang, '; ', '、'))})`;
    lines.push(`${text(lang, 'Diagnostics', '診断')}: ${counts.diagnostic}${text(lang, '', ' 件')}${note}`);
  }
  return [
    ...lines,
    ...section(text(lang, 'Problems you can fix:', '直せる問題:'), groups.fixable, ...(retry ? [RETRY[retry][lang]] : [])),
    ...section(text(lang, 'Things to check:', '確かめること:'), groups.check),
    ...section(text(lang, 'Other diagnostics:', 'その他の診断:'), groups.other),
    ...section(
      text(
        lang,
        'Information this source does not have. You decide how to handle it when you make the import plan:',
        'この取り込み元には無い情報です。取り込む計画を作るときに、扱いを決めます:',
      ),
      groups.absent,
    ),
  ];
}

/** What `prepare` and `check` say about a bundle: the counts, what was read, the problems and the diagnostics. */
export function bundleLines(lang: ImportTextLanguage, report: BundleReport, retry: Retry): string[] {
  return [...countLines(lang, report), ...coverageLines(lang, report), ...issueLines(lang, report), ...diagnosticLines(lang, report, retry)];
}
