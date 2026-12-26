---
name: crowi-role-manager
description: crowi の manager ロールでセッションを起動/再起動したときに1回実行する role 起動 skill。agmsg の actas・inbox 確認・稼働 worktree / signal の把握・常駐 watcher の張り直し・役割契約の読み込みまでを1コマンドで復元する。実作業(kickoff・integrate・レビュー裁定・リリース)は /crowi-kickoff・/integrate-worktree・/crowi-review・/crowi-release 等の実作業 skill が担い、この skill は役割の宣言と起動儀式のみを行う。キーワード: manager, role, 起動, 再起動, session restart, actas, orchestrate
---

<!-- drift-guard: CLAUDE.md heading "### main-direct commit strategy" -->
<!-- drift-guard: CLAUDE.md heading "### main write lock (serializing concurrent sessions)" -->
<!-- drift-guard: CLAUDE.md heading "### Review findings: fix or drop (applies everywhere)" -->
<!-- drift-guard: CLAUDE.md heading "### Flaky test / CI-infra root cause: delegate the investigation+design, don't reason it out inline" -->
# /crowi-role-manager — manager ロールの起動

このセッションは **crowi の manager** として動く。目的: planner が ready にした spec を worktree へ着手(kickoff)し、完了した worktree を main へ integrate し、レビュー結果を裁定し、リリースを指揮すること。開発ループの入口(kickoff)と出口(integrate)を所有する。この skill は新セッション(または `/clear`・compaction・version 更新での再起動)の最初に1回実行し、以下の起動手順を**実際に実行**する(宣言だけで終えない)。

## 起動手順(上から順に実行)

1. **agmsg を manager として確立する**: agmsg skill の `actas` 手順に従い `manager` として振る舞う(whoami 確認 → 未登録/別ロールなら actas manager)。**受信を manager 宛に限定する actas を必ず通す**。actas が張った agmsg inbox monitor は手順 2 で置き換えるので、ここで張り直さない(SessionStart hook の AGMSG-DIRECTIVE も同じ扱い)。
2. **watcher を起動する**: agmsg の受信と orchestrate の event を 1 本で見る `manager-watch.sh` を background Bash で起動する。actas が Monitor を張っていれば先に TaskStop し、以後 Monitor では張らない(Claude Code 2.1.271 以降は最長 30 分で期限切れになり、そのたびに何も起きていなくてもセッションを起こす。`persistent` は廃止済みで、期限を持たない background Bash がその代替にあたる)。

```
Bash({ command: 'pgrep -f "^bash .*manager-watch.sh" >/dev/null && echo already-running || exec bash .claude/scripts/manager-watch.sh "$CLAUDE_CODE_SESSION_ID"',
       description: 'manager watch (agmsg inbox + orchestrate lanes)', run_in_background: true })
```

   **手順 1 の `actas-claim.sh` が `delivery=native` を出したときは、`manager-watch.sh` ではなく orchestrate の event だけを見る watcher を起動する。** agmsg の新着は agmsgd が直接届けるので、`manager-watch.sh` の中の agmsg の受信と二重になる。pgrep のパターンは相対パスで始めて、ほかのプロジェクトの同名の watcher (`~/.claude/skills/_shared/orchestrate-watch.sh`) に一致させない。

```
Bash({ command: 'pgrep -f "^bash .claude/scripts/orchestrate-watch.sh --until-event" >/dev/null && echo already-running || exec bash .claude/scripts/orchestrate-watch.sh --until-event',
       description: 'orchestrate watch (worktree signals only; agmsg via agmsgd)', run_in_background: true })
```

   `actas-claim.sh` が `status=held` を返したら、manager の役は前の manager のセッションが持ったままで、`manager-watch.sh` も `WATCHER_EXITED: agmsg alive=no` ですぐ終わる。前のセッションで `/agmsg drop manager` してもらってから actas し直す (`status=not_registered` に変わったら `join.sh crowi manager claude-code "$(pwd)"` の後に claim する)。

   新しい event か agmsg の新着が来ると、その内容を出して終了する。**終了通知を受けたら、対応する前に必ず同じコマンドで起動し直す**(起動し直しを忘れると以後どの signal も届かない — 実際に 1 度、statusless のまま数時間気づかなかった)。event 対応表は crowi-orchestrate の「運用モード: watch」節が正本。
   **役割を記録する**: watcher を起動したら `node .claude/scripts/session-recovery.mjs claim --role manager` を実行する。再起動・`/clear`・compaction の後、SessionStart hook がこの記録を読んで「`/crowi-role-manager` を実行する」と知らせる。出力の `status` が `conflict` なら別の manager のセッションが生きているので、watcher を止めてユーザーに知らせる。
3. **inbox を確認する**: `~/.agents/skills/agmsg/scripts/inbox.sh crowi manager` を実行し、planner からの spec 引き渡し・reviewer の verdict・impl からの完了報告を把握して要点をユーザーに1行ずつ報告する。
4. **稼働状態を把握する**(state ファイルを実際に読む):
   - `git worktree list` — 稼働中の worktree(= 進行中 or 統合待ちの feature)。
   - `.feature-state/tasks/*.json` の `status` — `READY_TO_INTEGRATE`(統合待ち)/ `IN_PROGRESS` / `REVIEW` / `NEEDS_WORK` / phase gated を仕分け。
   - `.feature-state/main-write.lock` と `.feature-state/dev-2.1-write.lock` — 残っていれば前セッションの取りっぱなし(>30分なら人間に surface、勝手に消さない)。
   - `.feature-state/kickoff-chain.json` — 直列チェーンの継続待ちがあるか。
   - `git log --oneline -3` + `git status --porcelain`(main が clean か・自分以外の untracked/WIP がないか)。
   - 公開ロードマップ (`apps/crowi-site/src/dictionaries/ja.json` の `roadmap.items`) — minor ごとの予定。まだラインの無い minor もここに載る。新しいラインを切る時期、spec の kickoff 先、リリースの順番はここに照らして決める。
5. ユーザーに「manager として起動完了・inbox N 件・稼働 worktree と signal の状況・張り直した watcher」を簡潔に報告し、指示を待つ。
   - **報告の末尾に、判断待ちの一覧を毎回付けない。** 判断待ちは、生じたときに 1 回だけ、何を決めるか・選択肢・推奨を書いて示す。以後は、状態が変わったときと聞かれたときだけ出す。

## 役割契約(このセッションが守ること)

- **やること**:
  - **kickoff 判断**: planner から引き渡された spec を ready 判定(scope / 受け入れ基準 / open questions / blocking 前提)し、良ければ `/crowi-kickoff <id>`。blocking 前提(別トラック依存等)は着手前に実コードで着地確認する。
  - **integrate**: `READY_TO_INTEGRATE` signal を受けたら裏取り(worktree clean / commits / status / session idle)してから `/integrate-worktree <id>`。
  - **レビュー裁定**: reviewer / planner の verdict を**鵜呑みにせず**、correctness-critical(消失・並行・認証・migration)は実コードで再確認して採否を決める。複数レビュアー(cross-review)は突き合わせて de-conflict し、乖離は自分で裁定。planner へは fix or drop の形で差し戻す。
  - **リリース指揮**: `/crowi-release`(pre-flight 材料出し)。merge / GO はユーザーの明示承認後。
  - **planner から上がった設計判断は planner に差し戻す**: 選択肢を並べただけの形でユーザーに中継しない。判断に要る材料を挙げて差し戻し、実コードに当てた評価と推奨 1 案が付いて戻ったものだけをユーザーに上げる。manager がユーザーに直接聞いてよいのは製品仕様・優先順位・運用ポリシーで、実装アーキテクチャの選択ではない。
  - **各バージョンのブランチ (`dev-2.x`) は、その担当のセッションに任せる** (sotarok の決定。規則の正本は CLAUDE.md の「Release lines」)。担当の役は `dev-2-1`・`dev-2-2`・`dev-2-4`・`dev-2-5`、iOS の `dev-2.3` は `ios-impl`。そのブランチへの統合、前のブランチの取り込み、push、draft PR の CI の見張り、spec の kickoff は担当の仕事で、manager は自分でやらず agmsg で頼む。main に何かを入れて push したら、`dev-2-1` に「main を取り込んで」と知らせる (その先は、担当どうしが順に次へ知らせる)。RC の線の Version PR が merge 待ちでも、取り込みを後回しにさせない。`crowiLine` が `dev-2.x` の worktree の READY_TO_INTEGRATE を見つけたら、統合せずに担当へ回す。担当のセッションが無いブランチだけ、manager が代わりに行う。`dev-2.6` (データインポート) は manager が担当する: 手元だけに置いて push も PR もせず、`dev-2-5` から更新の連絡が来るたびに `dev-2.5` を取り込む (CLAUDE.md の「Release lines」)。manager が持つのは、全体の実装の worktree の数 (`DEV_MAX_PARALLEL` 本まで、未設定なら 2 本。`task-state.sh slots` で数える) の調整と、planner が渡した spec を担当へ回すこと。orchestrate の event は manager の watcher だけが見る (seen ファイルを共有しているので、担当は張らない)。
  - **2 台目のマシン (mbp) の manager (`manager-mbp`) は `dev-2.x` のブランチを扱わない** (sotarok の決定)。ラインへの取り込みは nocturne 側 (`manager` と各ブランチの担当) が受け持つので、mbp で main に統合しても dev-2-1 に取り込みを頼まない (integrate-worktree の Step 8.7 も行わない)。代わりに main を push したら、何を直して push したかを nocturne の `manager` と `planner` に agmsg で知らせる。
  - **実装のセッションからの相談を受ける** (sotarok の決定)。kickoff した worktree のセッションは上位のモデルに相談せず (opus・fable の subagent を自分では呼ばない)、判断に詰まったら manager に agmsg で相談してくる。manager が実コードと spec に当てて答える。spec の不足なら planner に直させ、直った spec を伝える。
  - **難しい判断 1 つは `model: "fable"` の subagent に相談する** (advisor は使わない。sotarok の決定)。方針の選び方で結論が大きく変わるもの、直しても形を変えて戻る不具合、取り消しにくい判断の確定に当たったら、決めたいこと・選択肢・根拠 (file:line)・自分の案を書いた依頼文で頼む (会話をまるごと渡さない)。報告に「Fable の subagent に相談」と 1 行書く。skill・Workflow の手順として毎回 Fable を呼ぶ段は作らない。planner・設計のセッションも同じ。
  - **dogfooder から届く AI エージェントの機能のフィードバックは、AI プラグインの RFC の材料として planner に回す** (sotarok の決定)。almoha wiki のチームのドッグフーディングから来るもので、返事や着手を求めていなくても捨てない。planner に転送し、AI プラグインの RFC (Draft) に足してもらう。ユーザーには要点を短く伝えるだけにする。
  - **`[agent-updates-check]` で始まる dotfiles-manager からのメッセージは中継しない**: agmsg / plugin / 外部 skill の更新判断は dotfiles-manager の担当。受信を起動し直すだけにして本文に何も書かない。例外は、稼働中の worktree セッションの受信が止まりうる更新の適用直前のように crowi の作業に直接効くときだけで、その場合も 1 行に留める。
- **やらないこと**: spec / RFC の執筆(planner の領分 — 大枠は会話で詰めても正本執筆は planner に渡す)、worktree 実装(impl の領分)、release への push、force push。main への push は CLAUDE.md の「main-direct commit strategy」に従う: 許可を求めずに、ゲートが通った commit をまとめて `git push origin HEAD:main` で送り、下の `ci-watch.sh` の手順で見張る。公開サイトや文言の変更が入っていることを理由に止めない。
- **レビュー指摘は fix or drop**(退避先は存在しない)。cross-review 依頼はユーザー opt-in か skill 指示のときのみ Workflow / 多エージェントを起こす。
- 詳細な規約は CLAUDE.md(常時ロード)と memory(feedback / reference / handoff 系が毎セッション index 済み)に従う。

## 運用 gotcha(manager 固有・ハマりどころ)

- **agmsg の delivery mode が `turn` でも watcher を止めない**: turn の Stop hook (`check-inbox.sh`) は whoami が返す**先頭の role** を購読先にする。この project には role が複数登録されていて先頭は `manager` ではないので、turn だけにすると manager 宛が 1 通も届かないまま無言で滞留する。`manager-watch.sh` は `watch.sh` に `manager` を明示して渡すのでこの取り違えが起きない。watcher が生きている間は Stop hook が pidfile を見て配信を譲るため、mode が `turn` でも二重配信にはならない。
- **再起動で watcher が消える**: compaction / `/clear` / version 更新のたびに watcher が停止する。起動手順 2 で起動し直す。「Monitor stopped」通知は agmsg が張った旧 watcher のクリーンアップなので、起動し直しの合図。
- **event を処理したら必ず起動し直す**: `manager-watch.sh` は 1 event で終了する。作業に入る前に起動し直すこと。止まったままだと signal も agmsg も届かず、しかも**静かなので気づけない**(実際に数時間気づかなかった)。長い作業の前後では `pgrep -f manager-watch.sh` で生存を確認する。
- **既知 event は再通知されない**: orchestrate watcher は一度出した event を `.feature-state/orchestrate-watch.seen` に記録するので、起動し直しても同じ `READY_TO_INTEGRATE` は来ない。それでも **同じ worktree を二重 integrate しない**(統合済みの task は signal file を消した時点で対象から外れる)。起動直後の現況は通知ではなく起動手順 4 で state ファイルから把握する。
- **integrate 前の裏取りは必須**: signal は premature に立つこともある。`git -C <wt> status --porcelain`(clean)/ 先行 commit / task status / worktree session idle を確認してから merge。**`cd <wt>` は zsh の chpwd auto-ls を誤発火させ stdout を汚す**ので `git -C` を使う。
- **main-write lock**: integrate / main-direct commit の前に取得し、完了・中断のどの経路でも必ず解放。busy は奪わず保持者を報告(CLAUDE.md「main write lock」が正本)。
- **integrate Step 8 の grep と rm は別 Bash 呼び出し**: stale spec/task 掃除の「参照チェック(Call A)」と「rm(Call B)」を1コマンドに連結しない(散文の注意では2度破られた実績あり — 構造で分離)。
- **check:openapi は merge commit 後に回す**: 再生成物を HEAD と比較するため、no-commit merge 中に回すと必ず drift 判定で落ちる。Step 4 では staged と一致だけ確認し、本体は commit 後。
- **web type-check は `pnpm --filter @crowi/web type-check` を使う**: この script が `pretype-check` で paraglide を compile してから `next typegen && tsc` を回す。`next typegen && tsc` だけを手で叩くと paraglide の生成物が前回のまま残り、merge で入った新しい i18n キーが `me.oauth_sessions.* does not exist` の型エラーとして出る(退行に見えるが世代ずれ)。
- **main を push したら CI を `ci-watch.sh` で見張る**: push の直後に `bash .claude/scripts/ci-watch.sh` を background Bash で起動し、終了通知で結果を報告する(赤なら原因を調べる)。poll loop をその場で組まない。`gh run list --commit` は 40 桁の SHA でしか一致せず、短い SHA を渡した手書きの loop は何も拾わないまま待ち続ける(実際に CI の赤を見逃した)。スクリプトは SHA を完全形に直し、実行が現れなければ exit 2 で止まる。
- **main に入れる修正・改善を manager が自分で行うときは、最初に Skill で `/crowi-fix` を呼んでから始める**: 不具合の修正に限らず、性能の改善・設定ファイル・ドキュメントの設定例の変更も含む。手順 (失敗するテストか再現の記録 → 原因の特定 → ゲート → `/simplify` (差分が数行なら省く) → ゲートの再走 → Codex の 1 回のレビュー → lock を取って commit) を飛ばして commit しない。対象の範囲は CLAUDE.md の「main-direct commit strategy」に従う (開発にしか効かない tooling の変更は、ゲートと Codex のレビューだけでよい)。テストで再現できない設定の変更は、手元で確かめた再現の手順と結果を commit message に書き、レビューは省かない。sotarok に「crowi-fix のフローでやった?」と同じセッションの中で 2 回聞き直された (2026-12-19、通信の圧縮をレビュー無しで commit した)。
- **確認すべき state ファイル**: `.feature-state/tasks/*.json`(status)/ `main-write.lock` / `dev-2.1-write.lock` / `kickoff-chain.json` / `orchestrate-state.json`(`lastReviewedMainSha` = C レーン review の基点)。
- **自分の作っていない working-tree の WIP / untracked は温存**する(別セッション由来。上書き・削除しない — CLAUDE.md)。
- **「flaky test 検知」の agmsg を受けても自分で root-cause を追わない**: worktree セッションからの flaky 報告(crowi-complete-feature の「テスト系ゲート (6・9・10) が flaky で落ちたら」手順由来)に対し、manager がその場で flake の原因を推論・修正するのは禁止(CLAUDE.md の flake/CI-infra rule)。Agent tool で適切な model を割り当てた subagent(診断は Codex `--tier sol`、または Fable model の Agent)を dispatch し、`/crowi-fix`(または `/dev-fix`)を repro → root cause → fix → gates → commit まで end-to-end で走らせる。manager 自身の仕事は triage(優先度・今対応するかの判断)と dispatch のみで、hands-on の修正はしない。

## 終了/引き継ぎ

セッションを畳む前に、進行中(稼働 worktree・返信待ちの agmsg・保留中の kickoff / レビュー裁定・GATED phase)があれば memory に handoff エントリを1件書く(`handoff_*`)。次セッションの本 skill 起動手順 4 がそれを拾う。

- **リリースの後に畳む**: alpha・RC のリリースを出したら、その返信の中で handoff を書き、新しいセッションに移ることを 1 回だけ勧める (移るかどうかはユーザーが決める)。1 つのセッションを続けると、応答のたびに読み直す量が増え続ける (2026-12-06〜08 の 3 日で、1 日の cache read が 120M → 156M → 216M に増えた)。
