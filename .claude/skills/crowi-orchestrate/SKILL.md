---
name: crowi-orchestrate
description: |
  main セッションで /loop から 1 tick ごとに呼ぶ前提のオーケストレーション skill。
  (A) ready for merge になった worktree を裏取りして integrate-worktree で取り込む、
  (B) specs/ を groom して着手 ready / 不足要素 / 削除候補を報告する、
  (C) main に直接積まれた作業が意味のある塊になったら code-review をかける、
  (D) GitHub Dependabot security alerts を確認し、新規 advisory が出たら /crowi-deps で直す (判断が要るものは報告して止まる)、
  (E) 統合 signal の立っていない停滞 worktree を検知して報告する、
  (F) flake-report が起票した flaky-test issue の新規/更新を検知して報告する、
  (G) main の基盤 (skill・hook・workflow・lockfile) の変更を、まだ取り込んでいない worktree の role に知らせる、
  (H) team wiki の backlog (/crowi/backlog/) を 1 日 1 回と実装の枠が空いたときに見て、着手するかを決める、
  の 8 系統を実行する。push しない・spec を自動削除しない・dirty な main に勝手に
  commit しない・判断が要る dep の更新 (major など) を強行しない・詰まったら ping して待つ。
  キーワード: orchestrate, loop, watcher, integrate, groom, spec 整理, code-review, dependabot, security, 停滞, stalled, 統合漏れ, flaky, flake-report, flaky-test
---

# Crowi Orchestrate (per-tick: ready worktree 取り込み + spec groom + main review + dependabot + 停滞検知 + flaky-test 検知)

main セッションで `/loop /crowi-orchestrate` として **1 tick ごとに呼ばれる** 前提の
skill。単発 (`/crowi-orchestrate`) でも動く。6 系統 (A〜F) を順に実行する。

**鉄則 (毎 tick 守る):**
- main への push は CLAUDE.md の「main-direct commit strategy」に従い、許可を求めずにまとめて送る。
- **spec を自動削除しない** (削除は提案のみ、user 承認を待つ)。
- **main が dirty なら integrate しない / dirty な main に勝手に commit しない**
  (skip して報告)。
- **依存の更新は `/crowi-deps` の自動実行の範囲だけ行う** (D 系統)。`/crowi-deps` の「自動で進めず判断を仰ぐもの」に当たる alert は直さずに報告し、user の判断を待つ。
- **不可逆 / 判断系で詰まったら強行せず ping して待つ**。

## 運用モード: watch(推奨・event-driven)と /loop(polling)

**watch モード(推奨)**: `.claude/scripts/orchestrate-watch.sh --until-event` を background Bash で動かす。bash がトークンゼロで監視し、新しい event を出したところで終了するので、モデルはその終了通知で 1 回だけ起きる(/loop は変化のない tick にもトークンを使い、セッションが寝ている間の event は拾えない — その逆)。

起動(main セッション。すでに動いていれば二重に起動しない):

```
Bash({ command: 'pgrep -f "^bash .*orchestrate-watch.sh --until-event" >/dev/null && echo already-running || exec bash .claude/scripts/orchestrate-watch.sh --until-event',
       description: 'orchestrate watch (A/C/D/E/F/G lanes)', run_in_background: true })
```

終了通知が来たら、出力の各行を下表どおりに処理し、同じコマンドで起動し直す。**Monitor では張らない**: Claude Code 2.1.271 以降の Monitor は最長 30 分で必ず期限切れになり(`persistent` は廃止)、期限切れのたびに何も起きていなくてもモデルを起こす。

event → 対応(各 lane の実行手順・鉄則は下記の従来定義のまま):

| event | lane | action |
|---|---|---|
| `READY_TO_INTEGRATE: <id>` | A | A の裏取り → `/integrate-worktree <id>` |
| `STALLED: <id> (...)` | E | 報告のみ(割り込まない) |
| `REVIEW_THRESHOLD: <n> impl commits since <sha>` | C | `/crowi-review <sha>..main` → 完了後 `lastReviewedMainSha` を更新 |
| `NEW_DEPENDABOT: #<n> <sev> <pkg>` | D | 確認を挟まず `/crowi-deps` を実行する (判断を仰ぐものだけ報告して止まる)。`knownDependabotAlerts` の更新は act 時 |
| `NEW_DEPENDABOT_PR: #<n> <title>` | D | 確認を挟まず `/crowi-deps` の「Dependabot の PR」の手順を行う (main で同じ更新をして push し、PR は merge せずに閉じる) |
| `NEW_FLAKY_ISSUE: #<n> <title>` / `UPDATED_FLAKY_ISSUE: #<n> <title>` | F | 報告のみ(fix は manager 判断で `/crowi-fix`)。`knownFlakyTestIssues` の更新は act 時 |
| `BACKLOG_REVIEW_DUE: daily <date>` / `BACKLOG_REVIEW_DUE: slot-free (<n>/<上限> active)` | H | backlog を見て 1 件ごとに着手・判断を仰ぐ・まだ、を決める (下記 H) |
| `MAIN_INFRA_CHANGED: <sha> [<areas>] -> <ids>` | G | 列挙された worktree の role に、そのラインの取り込みを頼む(下記 G。dev-2.1 の worktree は `<id>@dev-2.1` と出る) |

B(spec groom)は分析仕事なので watch に含めない — 単発 `/crowi-orchestrate` で
on-demand 実行する。

注意: 一度出した event は `.feature-state/orchestrate-watch.seen` に記録され、起動し直しても再通知されない(`READY_TO_INTEGRATE` は signal の headSha ごとなので、手直しして立て直した signal は再び通知される)。セッションを起動し直したときの現況把握は、この通知ではなく state ファイルを直接読んで行う(crowi-role-manager 起動手順 4)。script が書くのはこの seen ファイルだけで、lane の state ファイルは**読むだけ**(書き込みはモデルが act するときに従来どおり行う)。/loop モードも従来どおり使える(watch が動かせない環境の fallback)。

## リリースライン

> **`dev-2.1` と書いた手順は、main 以外のすべてのライン (`$LINE`) に同じように当てはめる。** checkout・lock は `release-line.sh` に `$LINE` を渡して引く。ラインに取り込むのは main ではなく 1 つ前のライン (`dev-2.5` なら `dev-2.4`)。参照用に残した `dev-2.6` には何も取り込まず、push もしない (CLAUDE.md の「Release lines」)。

worktree の統合先は、ブランチのリリースライン (`main` か `dev-2.1`) で決まる。ラインの正本は CLAUDE.md の「Release lines: main is 2.0, `dev-2.1` is 2.1」節で、ブランチのライン・統合先の checkout・write lock は `.claude/scripts/release-line.sh` だけが知っている (`line <branch>` / `checkout <line>` / `lock <line>` / `drift <line>`)。以下で `<line>` と書いたところはこの値で、記録の無いブランチは main。dev-2.1 の統合用 checkout (ブランチが `dev-2.1` の worktree) はライン自身なので、feature の worktree として扱わない (A の対象・E の停滞・G の送り先のどれにもしない)。

## A. integrate watcher (行動系)

ready for merge な worktree を取り込む。

1. `.feature-state/tasks/*.json` を読み、`status === "READY_TO_INTEGRATE"` の
   task を探す。なければ A は skip。
2. 各 ready task について、`git worktree list` から worktree を特定
   (worktree 名 = task id の運用)。worktree が見つからなければ報告して skip。
3. **裏取り (signal を鵜呑みにしない):**
   - worktree が clean (`git -C <wt> status --porcelain` 空)
   - `git log <line>..<branch>` が非空 (`<line>` = `bash .claude/scripts/release-line.sh line <branch>`)
   - `tasks/{id}.json` の `readyForMerge.headSha` が現在の branch HEAD と一致
     (古い signal でない。ズレていたら「signal が stale」と報告して skip)
4. 統合先の作業ツリー (`release-line.sh checkout <line>` が返す checkout。main なら main worktree) が clean か確認。dirty なら **integrate せず** その旨を報告
   (この tick では取り込まない)。dev-2.1 の checkout が無いときも integrate せずに報告する。
5. 揃ったら **`/integrate-worktree <id>` を起動** (Skill 経由)。
   - integrate-worktree は merge → conflict 解消 → check → gw end → simplify を行う。
   - **conflict 解消に設計判断が要る / check が落ちる** で詰まったら、強行せず中断し、
     `PushNotification` で「worktree <id> の取り込みが <理由> で詰まりました」と ping。
6. 取り込めた / 詰まった結果を簡潔に記録。

> 複数 ready があっても **1 tick で 1 worktree** にする (integrate-worktree の範囲外
> ポリシーに合わせる)。残りは次 tick で。

## B. spec groomer (分析中心)

`.feature-state/specs/*.md` を 1 つずつ評価する (read-only 中心)。

各 spec について、repo root で `bash .claude/skills/_shared/validate-implementation-spec.sh <spec>` を実行する。spec が `release_line: dev-2.1` を持つ (`bash .claude/scripts/release-line.sh spec <spec>` が `dev-2.1` を返す) ときは、dev-2.1 の checkout (`release-line.sh checkout dev-2.1`) に移って spec を絶対パスで渡す (crowi-kickoff の Step 2 と同じ。main で回すと 2.1 にしか無いコードを根拠にした spec が stale と判定される)。dev-2.1 の checkout が無ければ、その spec は判定せず「dev-2.1 の checkout が無いため未判定」と報告する。ready 条件の正本は `.claude/skills/_shared/spec-contract.md` + validator であり、lane B 独自の簡易判定を持たない。依存(他 spec / 他機能)の解決状況だけは machine-readable でない場合があるため、validator green 後に追加確認する。exit 0 は `WARN:` が stderr に出ていても ready(symbol 粒度の freshness 判定が共有ファイルへの無関係な変更を soft に落としたもの)。1 回の scan の間、各 spec の validator 実行について **stdout・stderr・exit status を当該 spec id と対応づけて**保持し(spec をまたいで混ざらないようにするため)、走査した spec id ごとにその `WARN:` 行を保持しておく。

分類して報告:

- **着手 ready**: validator green (exit 0) かつ依存解決済み → 「`<id>` は implementation-ready」と報告。`WARN:` があれば同じ報告に spec id ごとグループ化して raw `WARN:` 行を原文のまま添える(要約・書き換えしない)。必要なら「`/crowi-kickoff <id>` で worktree を切って実装に着手できます」と提案する (worktree 作成・実装着手は user 判断、ここでは提案まで)。
- **not ready**: validator の `ERROR:`(exit 1)と未解決依存を列挙する。legacy contract / path-symbol map 欠落 / AC-test 対応欠落 / stale(symbol line hard stale、または path-only・5 条件不成立の file-level hard stale)も not ready。自動補完・安価なモデルでの再設計はしない。
- **stale 削除候補 (提案のみ・自動削除しない)**: 対応機能が main (spec が `release_line: dev-2.1` なら dev-2.1) に integrate 済みに
  見える spec。判定根拠の例: 同名 task が `COMMITTED` かつ worktree が既に無い、かつ
  機能コードが main に存在。→ 「`<id>` は削除候補 (根拠: …)」と提示し、**削除は
  user 承認を待つ** (絶対に自分で消さない)。
- **化石 task (アーカイブ候補・提案のみ)**: `tasks/*.json` のうち以下すべてを満たすもの:
  (1) status が `COMMITTED` / `INTEGRATED` 相当の終端状態、(2) `git worktree list` に
  同名 worktree が無い、(3) `specs/` に同名 spec が無い (= 進行の気配ゼロ)。
  → 一覧で提示し、**user 承認後にまとめて `rm`** (gitignore 配下なので commit 不要)。
  自動削除しない。初回は歴史的化石が大量に出る想定なので、一括承認の UX
  (「全部消す / 個別に選ぶ / 何もしない」) を許容する。

## C. main 直作業の review watcher (品質系)

main に **直接** 積まれた作業 (worktree 経由でない) が **意味のある塊** になったら、
その範囲をレビューする。手段は **`crowi-review` を既定**とする (codex preflight OK 時。
wrapper が落ちれば skill 側が Claude subagent に自動 fallback)。codex が使えない環境
でのみ組み込み `/code-review` (Claude subagent) を使う。worktree 経由の取り込みは
integrate-worktree の Step 7 (simplify) で既にレビュー済みなので、ここでは
**二重レビューしない**。

### 状態

`.feature-state/orchestrate-state.json` の `lastReviewedMainSha` を基準にする。
- 無ければ初回は **現在の main HEAD で初期化**し (過去履歴は遡って review しない)、
  この tick の C は skip。
- 書き込みは tmp+rename で atomic に。

### 直作業の抽出

```
git log --first-parent --no-merges <lastReviewedMainSha>..main
```

- **`--first-parent`**: integrate-worktree の merge 経由で入った worktree の個別 commit を
  除外 (本流のみ歩く)。
- **`--no-merges`**: merge commit 自体も除外。
- → 残るのは **main の本流に直接積まれた非マージ commit** = 「main で直接作業されたもの」。

### 「意味のある塊」判定 (発火条件)

上記のうち **housekeeping を除いた実装 commit が 2 つ以上**あるとき発火する。
- housekeeping (除外): `chore(.claude…)` / format-only / orchestrate の
  状態ファイル更新など、`packages/**` の source を触らない commit。
- 実装 commit: `packages/**` の source を触る `feat` / `fix` / `refactor` / `perf` /
  `test` 等。
- 閾値に満たない (0〜1 個) なら **`lastReviewedMainSha` を進めず** 次 tick へ持ち越し
  (溜まってからまとめて review)。

### レビュー実行

発火したら `<lastReviewedMainSha>..main` の直作業差分をレビュー (correctness bug +
reuse / simplify / efficiency)。手段は **`crowi-review` が既定** (そのスコープを渡す。
`command -v codex` が通らない環境でのみ組み込み `/code-review`)。
- **low-risk な指摘**: main が clean なら直接修正して別 commit (例 `refactor(review): …`)。
- **main が dirty** (= user が作業中): 勝手に commit しない。指摘を**報告に留め**、適用は
  main clean 時 or user 承認後。
- **大きい / 判断系**: 報告に留めユーザー判断を仰ぐ(直す指示が出れば直す、出なければ**捨てる**)。
  **どこにも書き残さない**(fix or drop — 全 skill 共通方針)。重要なら `PushNotification` で ping。

### 後始末

レビューが終わったら `lastReviewedMainSha = 現在の main HEAD` に更新 (atomic)。
発火しなかった tick では更新しない (閾値到達まで蓄積)。

## D. Dependabot security alerts watcher (品質系)

GitHub Dependabot の open security alerts を定期チェックし、**前回の tick 時点から
新しく出てきた advisory** を見つけ、**ユーザーに確かめずに `/crowi-deps` を実行して直す** (sotarok の決定)。直し方 (direct bump / parent bump / per-major override)・検証・commit は `/crowi-deps` に集約してあり、D は検知と起動だけを持つ。`/crowi-deps` の「自動で進めず判断を仰ぐもの」に当たる alert (major の更新が要る、patched 版が無い、製品のコードの変更が要る、dismiss する、など) は直さずに報告し、user の判断を待つ。

Dependabot が作った open の PR (`gh pr list --author app/dependabot --state open`) も同じ系統で見る。見つけたら、確かめずに `/crowi-deps` の「Dependabot の PR」の手順を行う。

### 取得

```bash
gh api repos/crowi/crowi/dependabot/alerts --paginate -X GET -f state=open \
  --jq '.[] | {number, ghsa: .security_advisory.ghsa_id,
               severity: .security_advisory.severity,
               package: .dependency.package.name,
               scope: .dependency.scope,
               first_patched: .security_vulnerability.first_patched_version.identifier}'
```

`gh` が無い / 認証されていない環境では D 系統を skip(エラーは出さず、報告に
「D: gh 未認証で skip」とのみ記す)。

### 状態

`.feature-state/orchestrate-state.json` に `knownDependabotAlerts: [<number>, ...]`
の配列で保存する (alert number は GH 内で安定)。
- 無ければ初回は **現在 open な全 alert で初期化**し (= 既存はサイレント受理)、
  この tick の D の報告は skip。
- 書き込みは tmp+rename で atomic に。

### 報告条件

`open_now - known` の差集合 = 新規 alert のみを報告する。
- **新規 0 件**: D は黙る。
- **新規あり**: severity / package / first_patched をテーブルで列挙。
  - **direct dep** か **transitive** かを `grep -E '"<pkg>"\s*:' packages/*/package.json
    apps/*/package.json package.json` で簡易判定 (見つかれば direct)。
  - 報告の後、同じ返信の中で `/crowi-deps` を実行する。報告するのは、直した結果と、判断を仰ぐものに当たって止めた alert (何を決めるかと推奨を 1 件 1 行)。
  - **high / critical** が混じってる、または **prod scope** だけで 3件以上溜まったら
    `PushNotification` で ping。

### 自動更新ルール

- **対応した GHSA を含む commit が main に入った**(commit message に `GHSA-<id>` を
  含む、もしくは `chore(deps)` 系で `pnpm-lock.yaml` が変更されている)場合、次 tick で
  GH 側の alert が `state: fixed` に変わる → `open_now` から自然に消えるので、
  `knownDependabotAlerts` のメンテは何もしなくて良い (差集合計算の自然な縮退)。
- **手動で dismiss された alert** も `open_now` から消えるので同じ扱い。

### 後始末

`knownDependabotAlerts = open_now の number 配列` で常に上書き (atomic)。
- これにより「次回までに新たに出た / 消えた」が正しく差分管理される。
- 報告したかどうかは別管理せず、open ⇄ known の集合差で判定する。

## E. worktree 停滞 watcher (検知系)

orchestrate A は READY_TO_INTEGRATE **signal を待つだけ**なので、complete-feature を
打ち忘れた worktree は永遠に不可視になる (過去の実害: editor-preview-reliability
39 commit・ci-automation 12 commit の長期滞留)。E はこれを検知して**報告だけ**する watcher。

閾値: `STALL_THRESHOLD_DAYS = 3` (仮置き。運用で調整)。ただし対応する
`.feature-state/tasks/<id>.json` の `longLived` が `true` の worktree は
`ORCH_STALL_DAYS_LONG`(既定 14。`orchestrate-watch.sh` の env)が閾値になる —
release ready まで数フェーズを跨ぐような長期 worktree(例: umbrella spec の実装)を
通常閾値で誤検知しないための marker。event 名・報告形式は不変(閾値だけが変わる —
完全放置はこれまでどおり検知される)。longLived の `STALLED` は「統合漏れ」より
「作業中断」の可能性が高い読み筋になる — ただし E 自身の行動原則(下記「行動しない」)
は longLived でも変わらない。integrate を急がず、状況確認は報告を受けた側の判断で
行う(E が能動的に agmsg で割り込むわけではない)。

### 検知ロジック

```bash
git worktree list --porcelain   # main 以外の各 worktree を列挙
# 各 worktree <wt> (id = dir basename から crowi- を除去) について:
git -C <wt> log <line>..HEAD --oneline | wc -l  # 積んだ commit 数 (<line> は worktree のブランチのライン)
git -C <wt> log -1 --format=%ct                  # 最終 commit の epoch
git -C <wt> status --porcelain | head -1         # dirty か (作業中の気配)
# .feature-state/tasks/<id>.json の status / readyForMerge.headSha
```

**停滞判定** (すべて成立):

1. `<line>..HEAD` の commit 数 > 0 (ライン自身の checkout は対象外)
2. `readyForMerge` が無い、または `readyForMerge.headSha` ≠ 現在の HEAD (stale signal)
3. 最終 commit から閾値以上経過

dirty な worktree は「セッション作業中の可能性が高い」ので併記するが、判定からは
除外しない (dirty のまま放置も負債)。

### 状態管理

`.feature-state/orchestrate-state.json` に `worktreeWatch` を追加 (既存キーと同居):

```json
"worktreeWatch": {
  "<id>": { "stalledSince": "<ISO>", "lastReportedHead": "<sha>" }
}
```

- **報告は変化のみ** (D と同じ思想): 新規に停滞入りした worktree / head が進んで
  (or signal が立って) 解消した worktree だけを報告。毎 tick の全列挙はしない。
- 解消したら entry を削除。書き込みは tmp+rename で atomic (既存パターン)。

### 行動しない

E は**報告のみ**。integrate しない・worktree セッションに agmsg で割り込まない・
complete-feature を代行しない(`longLived` task でも同じ — 上記の「作業中断の可能性
が高い」という読み筋は判断材料であって、E 自身の行動を変えるものではない)。報告
文面の例:
「`<id>` が停滞候補 (N commits ahead, 最終 commit M 日前, signal 無し)。worktree
セッションで `/crowi-complete-feature` か `/crowi-handoff` の実行を検討してください」。
`longLived` task の場合は「(longLived task — 統合漏れというより作業中断の可能性が
高い。状況確認は worktree セッション/impl への agmsg で)」を文面に添えてよい。

## F. flaky-test issue watcher (検知系)

CI `flake-report` job (`scripts/test-flake-report-issue.mjs`) は FLAKY≥1 の分類ごとに
`flaky-test` label 付き GitHub issue を起票/occurrence コメント追記するが、これ自体は
non-blocking job の一部で誰も見ていない可能性がある。F はこの起票/更新を検知して
**報告だけ**する watcher(D・E と同じく行動しない)。

### 取得

watcher event 起点(通常はこちら)。手動 tick(単発 `/crowi-orchestrate`)では同じ
コマンドを直接叩く:

```bash
gh issue list --repo crowi/crowi --label flaky-test --state open --json number,title,updatedAt --limit 200
```

### 状態

`.feature-state/orchestrate-state.json` の `knownFlakyTestIssues: [{number, updatedAt}]`
を**読みのみ**(D と同じ契約。書き込みは act 時にモデルが行う)。

- **無ければ初回は現況(現在 open な全 flaky-test issue)で silent 初期化**し(D と同じ
  思想 — 過去に溜まっていた分をまとめて new 扱いしない)、この tick の F の報告は skip。
- 書き込みは tmp+rename で atomic に。

### 報告条件

known に無い issue number → 新規(`NEW_FLAKY_ISSUE`)、known にあるが `updatedAt` が
進んだ issue → 新しい occurrence が追記された(`UPDATED_FLAKY_ISSUE`)。それぞれ
manager 向けに 1 行で要約する: issue の title(= `flake: <path>`)・直近 occurrence の
run URL / ref・(分かれば)これまでの発生回数目安。

### 対応判断

F(および watcher・orchestrate 全体)は**検知報告のみ**。issue のクローズ/再オープン・
テストの修正は一切代行しない — 優先度判断は manager が行い、修正が必要なら
`/crowi-fix` へ回す。flake の root-cause は早合点しやすく誤診断のコストが高いので、
F はここでも断定せず事実(issue 番号・title・occurrence)の伝達に徹する。

### 後始末

act 後(報告した後)に `knownFlakyTestIssues` を **現況の open flaky-test issue 一覧
(`[{number, updatedAt}]`)で常に上書き**する(D の後始末と同じ、open ⇄ known の集合差で
次回の新規/更新を判定する)。

## G. main の基盤の変更を worktree に配る (行動系)

worktree のセッションは、自分の checkout にある skill・hook・workflow・changeset の設定・lockfile で動く。main でそれらを変えても、worktree が main を取り込むまで届かない。G は、main の新しい commit がそれらに触れたとき、まだその commit を含んでいない worktree を列挙する。

- 対象のパス: `.claude/**`(skills)、`.github/workflows/**`(workflows)、`lefthook.yml`(hooks)、`.changeset/config.json`(changesets)、`package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml`(deps)。新しい `.changeset/*.md` はリリースノートなので対象外。
- 最初の 1 回は現在の main を起点にするだけで、過去の commit は報告しない。

### 対応

1. event に並んだ id ごとに、`.feature-state/orchestrate-state.json` の `mainSyncHold`(id の配列)を見る。含まれる id には送らない。最終 QA の途中など、取り込むと困る worktree をユーザーの指示で入れておく。
2. 送る前に、送る id と送らない id (理由つき) を 1 行で manager の報告に出す。確認は待たない。
3. 送る id それぞれの role に agmsg で送る。role は kickoff と同じく spec id。`<id>@dev-2.1` と出た worktree は dev-2.1 から切られているので、頼むのは main ではなく dev-2.1 の取り込み (role 名は `@dev-2.1` を除いた id)。本文の「main を取り込み」を「dev-2.1 を取り込み」に変える。dev-2.1 がまだその commit を含んでいない (`git merge-base --is-ancestor <sha> dev-2.1` が偽) ときは、本文に「dev-2.1 はまだこの commit を含んでいないので、dev-2.1 に main が取り込まれてから取り込んでください」と足し、報告にも「dev-2.1 が main を未取り込み」と書く (main の dev-2.1 への取り込みは integrate-worktree の Step 8.7 と crowi-kickoff が行い、orchestrate は行わない):

```bash
~/.agents/skills/agmsg/scripts/send.sh crowi manager <id> \
  "main の <sha> が <areas> を変えました (<commit の subject>)。ひと段落したら main を取り込み、変わった手順に合わせてください。取り込みが作業の途中で困る場合は manager に返信してください。"
```

- 同じ worktree に複数の commit が続いたら 1 通にまとめる (commit を列挙する)。
- worktree のセッションが動いていない (role が agmsg に居ない) ときは送らずに、報告にその id を書く。
- worktree の作業そのものには割り込まない。取り込む時機は worktree 側が決める。

## H. backlog の見直し (判断系)

team wiki の `/crowi/backlog/YYYY/MM/DD/<name>` に溜まったアイデアは、放っておくと着手を考える場面が無い。manager が定期的に見て、取り掛かるかを決める (sotarok の決定)。

### いつ見るか

watch の `BACKLOG_REVIEW_DUE` が合図になる。

- `daily <date>`: 1 日 1 回。
- `slot-free (<n>/<上限> active)`: 実装の worktree が上限 (`DEV_MAX_PARALLEL`、未設定なら 2) を下回り (数えるのは crowi-kickoff の Step 3 と同じ `task-state.sh slots`)、`kickoff-chain.json` も無くなったとき。同じ空き方では 1 回だけ出る。

### 何を見るか

1. `crowi -p crowi-team-wiki ls /crowi/backlog/` から年・月・日を下りて、ページを集める。
2. `.feature-state/backlog-reviewed.json` (`{ "pages": { "<path>": { "revision": "<id>", "decision": "start|ask|later", "note": "<1 行>", "at": "<UTC>" } } }`) と突き合わせる。ページの今の revision は `crowi -p crowi-team-wiki get <path> --json` の `revisionId` で読む。
3. 新しいページと、記録した revision から更新されたページだけを判断する。変わっていないページは読み直さない。
4. 判断したら、そのページの revision・判断・1 行の理由を記録に書く (tmp+rename で atomic に)。

### 1 件ごとに 3 つから選ぶ

今の線 (2.0 は凍結。新機能は dev-2.1 以降。CLAUDE.md の「Release lines」節) と、公開のロードマップ (`apps/crowi-site/src/dictionaries/ja.json` の `roadmap.items`) に照らして選ぶ。

- **着手 (`start`)**: planner に agmsg で spec 化を頼む。ページの path、狙う線、ロードマップのどの項目に当たるかを書く。kickoff は、承認済みの spec ができてから通常どおり行う。
- **sotarok の判断が要る (`ask`)**: 何を決めるか・今どうなっているか・推奨とその理由を、1 回だけ中身つきで示す。同じページを毎日示し直さない (ページが更新されたときだけもう一度判断する)。
- **まだ (`later`)**: 理由を 1 行で記録に残す。報告には件数だけを書く。

### 鉄則

- 承認済みの spec が無いまま kickoff しない。
- 判断の結果は、着手と判断を仰ぐものだけを報告する。新しいページも更新されたページも無ければ、報告は書かない。
- backlog のページそのものは書き換えない (アイデアの持ち主は sotarok と planner)。

## 出力

- A で何かが起きた (integrate した / 詰まった / stale signal)、B で新規に ready / stale /
  化石 task が出た、C で review を実行した (指摘あり)、D で新規 advisory が出た、
  E で停滞の出入りがあった、F で flaky-test issue の新規/更新があった、または G で main の取り込みを頼んだ場合のみ、
  簡潔に報告。
- **staleness warnings**(B の `WARN:`)はそれ単独では出力条件にしない。`WARN:` は再 ground されるまで毎回の validation で出続けるので、条件に含めると orchestrate が毎 tick 報告し続け、「新規イベントのみ / 変化なし」の契約を壊す。B が ready / stale を新規報告するときに、その spec id の `WARN:` があれば**添えて**出す(spec id ごとにグループ化した raw `WARN:` 行)。
- **dev-2.1 のずれ**: 何かを報告するときと単発の `/crowi-orchestrate` では、`bash .claude/scripts/release-line.sh drift dev-2.1` の値を 1 行添える (「dev-2.1: 未 push <N> commits / main から未取り込み <M> commits」)。報告するだけで、取り込みも push もしない。`M` が 0 でなければ、次の integrate (Step 8.7) か kickoff で取り込まれる。ブランチが無ければ (exit 3) 書かない。
- どれも変化なしなら「変化なし」一言で終える (毎 tick の冗長な列挙はしない)。

## loop との組み合わせ

```
/loop /crowi-orchestrate
```

で自律ループに乗せる。各 tick でこの skill が走り、loop 側が pacing と
「3 連続変化なしなら ping して縮退」等を司る。停止は `/loop stop`。
