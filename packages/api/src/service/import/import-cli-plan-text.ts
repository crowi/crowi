/**
 * The fixed ja / en text of `crowi-admin import plan`: the help of each mapping field (which the file holds and the screen
 * repeats) and the screens. No path, message of an error, value of a setting or email is put into them.
 */
import type { ExistingAccessIncrease } from './plan-access-types';
import { formatImportPlanReport } from './plan-report';
import type { ImportPlanReport, ProtectedValidationReport } from './plan-types';

export type PlanLanguage = 'en' | 'ja';

/** The mapping fields in the order the file and the screen list them. */
export const MAPPING_FIELDS = [
  'prefix',
  'rolePrefix',
  'rootPage',
  'targetOrigins',
  'accept.missingAuthors',
  'accept.conversionLosses',
  'accept.omittedData',
  'accept.unresolvedLinks',
  'accept.lostFragments',
  'accept.emptyBodies',
  'accept.missingParents',
  'accept.sourceAddresses',
  'accept.refusedFiles',
  'people',
  'roles',
  'access.steward',
  'access.unknownPages',
  'access.publicPages',
  'access.differentFiles',
  'access.differentHistory',
  'access.cannotExpress',
] as const;

export type MappingField = (typeof MAPPING_FIELDS)[number];

export type StewardCandidate = Readonly<{ id: string; name: string; members: number; everyone: boolean }>;

export type MappingHelpFacts = Readonly<{
  count: number;
  rootCandidates: readonly string[];
  stewards: readonly StewardCandidate[];
  /** A Markdown source is told what its missing information is. */
  markdown: boolean;
  /** The field is needed only when past revisions are imported. */
  historyOnly: boolean;
}>;

type Lines = readonly [purpose: string, ...values: string[]];

function helpLines(field: MappingField, lang: PlanLanguage, facts: MappingHelpFacts): Lines {
  const ja = lang === 'ja';
  const { count: n } = facts;
  const say = (english: string, japanese: string) => (ja ? japanese : english);
  switch (field) {
    case 'prefix':
      return [
        say('Where the imported pages go.', '取り込むページを置く階層。'),
        say('A path that does not exist yet (example: "/imported")', 'まだ無い階層 (例: "/imported")'),
      ];
    case 'rolePrefix':
      return [
        say('The word before the names of roles the import creates.', '取り込みで作るロール名の先頭に付ける語。'),
        say('Any word (example: "Imported")', '自由な語 (例: "Imported")'),
      ];
    case 'rootPage':
      return [
        say('The page placed at that path itself.', '上の階層そのものに置くページ。'),
        ...facts.rootCandidates.map((ref) =>
          facts.rootCandidates.length === 1 ? `${JSON.stringify(ref)} ${say('(the usual choice)', '(通常はこれ)')}` : JSON.stringify(ref),
        ),
        say('null (a page that only lists the others)', 'null (案内だけのページを作る)'),
      ];
    case 'targetOrigins':
      return [
        say('The public URL of this wiki.', 'この wiki の公開 URL。'),
        say('A list of URLs (example: ["https://wiki.example.com"])', 'URL の配列 (例: ["https://wiki.example.com"])'),
      ];
    case 'accept.missingAuthors':
      return [
        n === 0
          ? say('The author of the listing page, used when rootPage is null.', 'rootPage を null にする場合の、案内だけのページの著者。')
          : say(`The author of ${n} ${n === 1 ? 'record' : 'records'} without one.`, `著者の無い記録 ${n} 件の著者。`),
        say('"missing-person" (creates a user that stands for an unknown author)', '"missing-person" (「不明な著者」のユーザーを作る)'),
      ];
    case 'accept.conversionLosses': {
      const kinds = facts.markdown ? say(' (creation times, comments and so on)', ' (作成日時、コメントなど)') : '';
      return [
        say(
          `"accept" to import without ${n} ${n === 1 ? 'piece' : 'pieces'} of information the source does not have${kinds}. See \`import check\` for the breakdown`,
          `取り込み元に無い情報 ${n} 件${kinds}${facts.markdown ? ' ' : ''}を、欠けたまま取り込むなら "accept"。内訳は \`import check\` で見られる`,
        ),
      ];
    }
    case 'accept.omittedData':
      return [
        say(`What to do with ${n} ${n === 1 ? 'item that is' : 'items that are'} not imported.`, `取り込まないデータ ${n} 件の扱い。`),
        say('"accept" (leave them out)', '"accept" (省く)'),
      ];
    case 'accept.unresolvedLinks':
      return [
        say(`What to do with ${n} ${n === 1 ? 'link' : 'links'} with no destination.`, `行き先の無いリンク ${n} 件の扱い。`),
        say('"text" (plain text)', '"text" (文字にする)'),
      ];
    case 'accept.lostFragments':
      return [
        say(`What to do with ${n} ${n === 1 ? 'anchor that' : 'anchors that'} cannot be kept.`, `保てない見出しへの指定 ${n} 件の扱い。`),
        say('"drop" (remove them)', '"drop" (落とす)'),
      ];
    case 'accept.emptyBodies':
      return [
        say(`What to do with ${n} empty ${n === 1 ? 'body' : 'bodies'}.`, `空の本文 ${n} 件の扱い。`),
        say('"note" (add a note)', '"note" (注記を入れる)'),
      ];
    case 'accept.missingParents':
      return [
        say(`Where ${n === 1 ? '1 page without a parent goes' : `${n} pages without a parent go`}.`, `親の無いページ ${n} 件の置き場所。`),
        say('"root" (under the destination)', '"root" (作成先の直下)'),
        say('"preserve-path" (keep the folders)', '"preserve-path" (フォルダの階層を保つ)'),
      ];
    case 'accept.sourceAddresses':
      return [
        say(`What to do with ${n} source ${n === 1 ? 'address' : 'addresses'} in bodies.`, `本文に残る取り込み元のアドレス ${n} 件の扱い。`),
        say('"keep" (leave them)', '"keep" (残す)'),
      ];
    case 'accept.refusedFiles':
      return [
        say(`What to do with ${n} ${n === 1 ? 'file' : 'files'} this wiki cannot store.`, `この wiki に保存できない添付 ${n} 件の扱い。`),
        say('"leave-out" (skip them)', '"leave-out" (取り込まない)'),
      ];
    case 'people':
      return [
        say('Map source people to existing users (left out means new users).', '取り込み元の人を既存のユーザーに対応付ける (省くと新しく作る)。'),
        say('[{"person":"(ref)","userId":"(user ID)"}]', '[{"person":"(ref)","userId":"(ユーザーの ID)"}]'),
      ];
    case 'roles':
      return [
        say('Map source roles to existing roles (left out means new roles).', '取り込み元のロールを既存のロールに対応付ける (省くと新しく作る)。'),
        say('[{"role":"(ref)","roleId":"(role ID)"}]', '[{"role":"(ref)","roleId":"(ロールの ID)"}]'),
      ];
    case 'access.steward': {
      const onlyEveryone = facts.stewards.every((candidate) => candidate.everyone);
      const purpose = say('The role that reads and manages every imported page.', '取り込むページをすべて読んで管理するロール。');
      const hint = say(' You can create a managing role in the admin screen.', '管理用のロールは管理画面で作れる。');
      return [
        onlyEveryone ? `${purpose}${hint}` : purpose,
        ...facts.stewards.map((candidate) =>
          candidate.everyone
            ? say(
                `${candidate.id} everyone (if chosen, every user can manage the imported pages)`,
                `${candidate.id} 全員 (選ぶと、全員が取り込んだページを管理できる)`,
              )
            : say(
                `${candidate.id} ${candidate.name} (${candidate.members} ${candidate.members === 1 ? 'member' : 'members'})`,
                `${candidate.id} ${candidate.name} (所属 ${candidate.members} 人)`,
              ),
        ),
      ];
    }
    case 'access.unknownPages':
      return [
        say(
          'Who reads pages with no known access besides the managing role ("everyone" includes accounts you activate later).',
          '閲覧範囲が分からないページを、管理ロールのほかに誰が読めるか ("everyone" には後で有効にする新しいアカウントも入る)。',
        ),
        say('{"everyone":"read"} (everyone reads)', '{"everyone":"read"} (全員が読める)'),
        say('{"everyone":"edit"} (everyone edits)', '{"everyone":"edit"} (全員が編集できる)'),
        say('{} (the managing role only)', '{} (管理ロールだけ)'),
      ];
    case 'access.publicPages':
      return [
        say('Who reads pages that were public at the source.', '取り込み元で全員に公開のページを誰が読めるか。'),
        say('Written like access.unknownPages', 'access.unknownPages と同じ書き方'),
      ];
    case 'access.differentFiles':
      return [
        say('Files whose access differs from their page.', 'ページと閲覧範囲が違う添付の扱い。'),
        say('"like-page" (follow the page)', '"like-page" (ページに合わせる)'),
        say('"narrow-page" (narrow the page)', '"narrow-page" (ページを狭める)'),
      ];
    case 'access.differentHistory':
      return [
        say('What to do with past versions.', '過去のバージョンの扱い。'),
        say('"current-only" (import the current one)', '"current-only" (現在だけ取り込む)'),
        say('"like-page" (same access as the page)', '"like-page" (ページと同じ範囲で取り込む)'),
        say('"narrow-page" (narrow the page)', '"narrow-page" (ページを狭めて取り込む)'),
      ];
    case 'access.cannotExpress':
      return [
        say('Access that cannot be expressed.', 'そのまま表せない閲覧範囲の扱い。'),
        say('"narrow-page" (narrow it)', '"narrow-page" (狭める)'),
        say('"allow-when-activated" (allow it to widen on activation)', '"allow-when-activated" (有効化した時に広がることを許す)'),
      ];
  }
}

/** The `_help` entry of a field: what it decides, then each value it takes. */
export function importMappingHelp(field: MappingField, lang: PlanLanguage, facts: MappingHelpFacts): string[] {
  const [purpose, ...values] = helpLines(field, lang, facts);
  if (!facts.historyOnly) return [purpose, ...values];
  const note =
    lang === 'ja'
      ? '(過去のバージョンも取り込む場合だけ要る。current-only を選ぶなら、この項目を消す)'
      : '(needed only to import past versions; remove this field if you choose current-only)';
  const ending = /(。|\.)$/.exec(purpose)?.[0] ?? '';
  return [`${purpose.slice(0, purpose.length - ending.length)} ${note}${ending}`, ...values];
}

// --- screens ----------------------------------------------------------------

/** The `_help` of a file is the operator's to edit, so it is printed without control characters. */
const printable = (value: string): string => value.replace(/\p{Cc}/gu, ' ');

/** `  <field>: <purpose>.` then one value after it, two on the same line, or one line each from three. */
function fieldLines(field: string, help: readonly string[]): string {
  const [purpose, ...values] = help.map(printable);
  if (purpose === undefined) return `  ${printable(field)}`;
  const head = `  ${printable(field)}: ${purpose}`;
  if (values.length === 0) return head;
  if (values.length >= 3) return [head, ...values.map((value) => `    ${value}`)].join('\n');
  return `${head}${purpose.endsWith('。') ? '' : ' '}${values.join(' / ')}`;
}

export type FixedText = Readonly<{ en: string; ja: string }>;

export type ImportPlanScreen =
  | Readonly<{
      kind: 'starter';
      fields: readonly Readonly<{ field: string; help: readonly string[] }>[];
      /** The file already says `current-only` for past revisions, since the source has none. */
      currentOnly: boolean;
      issues: readonly string[];
      /** The issues met only when past revisions are imported. */
      historyIssues: readonly string[];
      written: boolean;
    }>
  | Readonly<{ kind: 'unfilled'; fields: readonly Readonly<{ field: string; help: readonly string[] }>[] }>
  | Readonly<{ kind: 'planned'; report: ImportPlanReport }>
  | Readonly<{ kind: 'report'; report: ImportPlanReport | ProtectedValidationReport; next: FixedText | null }>
  | Readonly<{ kind: 'failure'; description: FixedText; code: string; next: FixedText }>;

/** The pages whose share-link users get another level than the general result shown in the report. */
export function claimExceptionPages(report: ImportPlanReport): number {
  return countClaimExceptionPages(report.access?.summary?.existingIncreases ?? []);
}

export function countClaimExceptionPages(increases: readonly ExistingAccessIncrease[]): number {
  return new Set(increases.flatMap((increase) => increase.claimExceptions.map((page) => page.pageId))).size;
}

export function formatImportPlanScreen(screen: ImportPlanScreen, lang: PlanLanguage): string {
  const ja = lang === 'ja';
  const say = (english: string, japanese: string) => (ja ? japanese : english);
  const next = (text: string) => `${say('Next', '次に行うこと')}: ${text}`;
  const lines: string[] = ['crowi-admin: import plan'];
  switch (screen.kind) {
    case 'starter': {
      if (screen.written) {
        lines.push(
          say(
            'Wrote the mapping file. Replace every "?". The same help is in "_help" of the file.',
            '対応付けファイルを作りました。"?" を書き換えてください。同じ説明は file の "_help" にもあります。',
          ),
        );
      } else {
        lines.push(say('The mapping file was not written.', '対応付けファイルは作りませんでした。'));
      }
      lines.push(...screen.fields.map(({ field, help }) => fieldLines(field, help)));
      if (screen.currentOnly) {
        lines.push(
          say(
            '  access.differentHistory: already set to "current-only" (the source has no past versions)',
            '  access.differentHistory: 記入済み "current-only" (取り込み元に過去のバージョンが無い)',
          ),
        );
      }
      lines.push(...screen.issues);
      if (screen.historyIssues.length > 0) {
        lines.push(
          say(
            'Problems only when earlier revisions are imported too (they do not occur if you import current revisions only):',
            '過去のバージョンも取り込む場合だけの問題 (現在のバージョンだけを取り込むなら、起きません):',
          ),
          ...screen.historyIssues,
        );
      }
      lines.push(
        next(
          screen.written
            ? say(
                'after editing, run `crowi-admin import plan <bundle> --mapping <mapping file> --out <plan file>`.',
                '書き換えてから `crowi-admin import plan <bundle> --mapping <対応付けファイル> --out <計画の file>` を実行してください。',
              )
            : say('fix the problems above and run the command again.', '上の問題を直して、同じコマンドをもう一度実行してください。'),
        ),
      );
      break;
    }
    case 'unfilled': {
      const n = screen.fields.length;
      lines.push(say(`${n} ${n === 1 ? 'field is' : 'fields are'} still "?".`, `まだ書き換えていない項目が ${n} 件あります。`));
      lines.push(...screen.fields.map(({ field, help }) => fieldLines(field, help)));
      lines.push(
        next(
          say(
            'replace the "?" in the mapping file and run the same command again.',
            '対応付けファイルの "?" を書き換えて、同じコマンドをもう一度実行してください。',
          ),
        ),
      );
      break;
    }
    case 'planned': {
      lines.push(formatImportPlanReport(screen.report, lang));
      const claims = claimExceptionPages(screen.report);
      if (claims > 0) {
        lines.push(
          say(
            `${claims} existing ${claims === 1 ? 'page gives' : 'pages give'} people who opened a share link a different level than shown above. See the --json report for the list.`,
            `共有リンクで開いたことがある人の権限が、上の一般の結果と違う既存ページが ${claims} 件あります。一覧は \`--json\` の報告で確かめてください。`,
          ),
        );
      }
      lines.push(say('Wrote the plan file.', '計画の file を作りました。'));
      lines.push(
        next(
          say(
            'review it and keep the plan SHA-256. The wiki may stay up, but before applying, stop it, run plan again and use that plan.',
            '内容を確かめ、計画の SHA-256 を控えてください。wiki は動かしたままでかまいませんが、適用するときは wiki を止めてから plan をもう一度実行し、その計画を使ってください。',
          ),
        ),
      );
      break;
    }
    case 'report': {
      lines.push(formatImportPlanReport(screen.report, lang));
      if (screen.next) lines.push(next(screen.next[lang]));
      break;
    }
    case 'failure': {
      lines.push(screen.description[lang], `code: ${screen.code}`, next(screen.next[lang]));
      break;
    }
  }
  return lines.join('\n');
}
