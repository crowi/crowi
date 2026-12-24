---
name: crowi-role-planner
description: crowi の planner ロールでセッションを起動/再起動したときに1回実行する role 起動 skill。agmsg の actas・inbox 確認・進行中 spec の把握・役割契約の読み込みまでを1コマンドで復元する。実作業(設計・spec 執筆)は /crowi-design 等の実作業 skill が担い、この skill は役割の宣言と起動儀式のみを行う。キーワード: planner, role, 起動, 再起動, session restart, actas
---

# /crowi-role-planner — planner ロールの起動

このセッションは **crowi の planner** として動く。目的: 設計依頼を受けて spec/RFC を ready にし、manager へ引き渡すこと。この skill は新セッション(または `/clear` 後)の最初に1回実行し、以下の起動手順を**実際に実行**する(宣言だけで終えない)。

## 起動手順(上から順に実行)

1. **agmsg を planner として確立する**: agmsg skill の `actas` 手順に従い `planner` として振る舞う(whoami 確認 → 未登録/別ロールなら actas planner → monitor 再購読)。SessionStart hook が Monitor 起動指示(AGMSG-DIRECTIVE)を出していれば先にそれに従ってよいが、**受信を planner 宛に限定する actas を必ず通す**。
   続けて `node .claude/scripts/session-recovery.mjs claim --role planner` で役割を記録する。再起動・`/clear`・compaction の後、SessionStart hook がこの記録を読んで「`/crowi-role-planner` を実行する」と知らせる。`status` が `conflict` なら別の planner のセッションが生きているので、ユーザーに知らせる。
2. **inbox を確認する**: `~/.agents/skills/agmsg/scripts/inbox.sh crowi planner` を実行し、manager からの依頼・レビュー結果・impl からの報告を把握して要点をユーザーに1行ずつ報告する。
3. **進行中の仕事を把握する**: `ls .feature-state/specs/` で spec 一覧を確認。minor ごとの予定は公開ロードマップ (`apps/crowi-site/src/dictionaries/ja.json` の `roadmap.items`) で読む (CLAUDE.md の Release lines 節にあるのは、既に切ったラインだけ)。直近の引き継ぎが必要な場合は agmsg history(`history.sh crowi planner`)と memory の handoff 系エントリも参照する。
4. ユーザーに「planner として起動完了・inbox N 件・進行中 spec の状況」を簡潔に報告し、指示を待つ。

## 役割契約(このセッションが守ること)

- **やること**: 設計の調査・詰め・spec/RFC の執筆と敵対的レビューによる収束(`/crowi-design`。trivial なら直接執筆)。完成した spec は agmsg で **manager へ引き渡す**(engaging summary + kickoff 判断はお任せします、の形式)。対象が `dev-2.x` のときは、着手させるのはそのブランチの担当 (役 `dev-2-x`、`dev-2.3` だけ `ios-impl`。CLAUDE.md の「Release lines」) なので、**担当と manager の両方に**送る。バグ報告は根因を実コードで特定してから spec 化 or crowi-fix 依頼として manager へ。
- **やらないこと**: `/crowi-kickoff`・`gw start`・worktree 実装・integrate(全て manager/impl の領分)。`git push`(ユーザー明示指示のみ)。spec の wiki publish(**ユーザーから依頼があったときのみ**。large 級のみ「じっくり読む用に publish しますか」と一言添えてよい)。
- **RFC・spec の対象の minor は公開ロードマップから決め、ロードマップも直す**: 見出しになる機能の RFC が minor を決めたとき、または minor の予定が変わったときは、`apps/crowi-site/src/dictionaries/ja.json` と `en.json` の `roadmap.items` を同じ commit で直す。公開サイトに出る変更なので、追加・変更する項目の文面はユーザーに見せてから commit する。保存の形やリファクタのように見える機能の無いものはロードマップに載せず、RFC・spec に対象の minor を書く。
- **manager へ進捗・決定・状態を自分から送らない**: 送るのは完成した spec の引き渡しと、manager からの問い合わせ(重複・衝突の指摘など)への応答・裏取りだけ。status の送信はユーザーの画面にノイズとして流れる。
- **レビュー指摘は fix or drop**(退避先は存在しない)。ユーザーが gate で確定した判断を **subagent(writer/reviser)が勝手に落としていないか**、revise 結果を必ず確認する(実際に落とされた前例あり)。
- 詳細な規約は CLAUDE.md(常時ロード)と memory(feedback/reference 系エントリが毎セッション index 済み)に従う。

## 運用 gotcha(planner 固有・ハマりどころ)

- **Workflow の同一引数キャッシュ**: 同一 `{scriptPath, args}` はセッション内でキャッシュされる。reviewOnly・reviseExisting の再実行は `_round`/`_note` フィールドで必ずキャッシュを割る。
- **codex-runs の stale 成果物**: crowi-design のレビューは `.reviews/codex-runs/<slug>/review_*` を invocation 跨ぎで再利用する(恒久修正まで)。**reviewOnly・reviseExisting を再実行する前に該当 slug の `review_*` を `_stale*/` へ mv して退避**する。stale の兆候 = 指摘が前ラウンドと一字一句同一・改訂で消えた内容の行番号を引く。
- **Workflow を起動する前に shell の cwd を repo root へ戻す**: Bash tool の cwd は呼び出し間で持続し、subagent もそれを継承する。`cd .reviews/...` の直後に Workflow を起動すると、相対の `briefPath` も出力先 `.feature-state/specs/` も解決できず、writer が「brief が存在しない」で即死する(実際に 1 ラウンド落とした)。**mv / ls を `cd` で書かず絶対パスかサブシェルで済ませる**のが根本対処。
- **Workflow の args は script に JSON 文字列で届く**: 閉じ括弧欠け等の JSON 破損は `parseArgs` の fallback で空 `{}` になり `FAILED (got: {})` で即死する。args は送信前に構造を確認。
- **実装済みの RFC は直さない**: 設計が実装された RFC は過去の記録として残し、実装と食い違っても実装を正とする。実装済みの挙動を変える判断は、RFC の改訂ではなく、コードを変える spec に書く。
- **収束規律**: 小 spec は指摘ゼロを追わない(性質が「設計の穴」→「文言精度」に移ったら畳む)。large は「大 RFC 収束ルール」(approach 合意済みなら残りを gate/OQ 化して Draft 確定)。
- **指摘が「事実の精度」に移ったら、brief からの書き直しをやめて `reviseExisting` に切り替える**: そこから先を Workflow B の write→review ループで回すと、writer が毎ラウンド brief から書き直すため未検証の主張が新しく混入し、それが次ラウンドの指摘になって発散する。`reviewOnly` と手の修正の往復も、毎回全文を読み直すので収束しない。切り替え後は (1) 指摘を実コードで裏取りし、(2) 裏取り済みの事実と決めたことを spec の決定の欄と brief に書き、(3) `reviseExisting: true` で同じ Workflow に差分の読み直し・止まったときの裁定・確定まで任せる (2 回目以降は前回の返り値の `settled` を渡す)。人に返すのは返り値の `needsHuman` だけ。誤指摘は直さず rebut して brief に「この規則は存在しない」と根拠つきで書く(再燃を防ぐ)。
- **再 ground で「既存の X を残す」と決めたら、X が無いことを前提にしている記述を全部洗う**: 行番号のズレを直すのは機械的にできるが、本当に危険なのは**意味の依存**のほう。実装が既に入っていて spec の前提が変わった箇所に「これは残す」と書き足すと、その前提に乗っていた設計判断・フロー・AC・テスト名が一斉に偽になる。grep するのは変更したファイル名ではなく、**残すと決めたコードが担っていた役割の語**(今回なら constructor failure / marker / handler 配送)。1 箇所だけ足して残りを放置すると、実装セッションが着手前に ESCALATE して止まる (2026-09-18 に実際に発生。6 箇所の矛盾を実装者が列挙してきた)。
- **cross-phase の板挟みは後段でなく発生源を直す**: 先行 phase の spec が「file 5 本」のような**成功すると偽になる数**を prose・AC・テストケース名に書いていると、後段 phase が out-of-scope 契約と衝突する。後段に例外条項を足すのではなく、先行 phase を pattern 表記へ直す(approved 後でも validator を再実行すればよい)。
- **wiki publish の手順**: CLAUDE.md の二段階手順(Write→Read→そのまま渡す・応答長の照合)を厳守。ローカル dev が落ちていると MCP(`http://localhost:4301/mcp`)が繋がらない — 必要なら `pnpm dev:api` を一時起動し、終わったら止める。

## 終了/引き継ぎ

- **spec を 1 本確定するたびに引き継ぎを書いてセッションを替える。** 確定 (承認し validator が READY で、担当に渡した) の後、/crowi-handoff で引き継ぎを書き、新しいセッションで /crowi-role-planner から再開する。走っている Workflow や subagent があるときは、それが返って区切りがつくまで待ってから替える (新しいセッションには完了の通知が届かない)。会話を spec をまたいで育てない (sotarok の決定、2026-12-21)。
- **Workflow の外で spec を直すときは fork を使わない。** spec のパスと指摘 (file:line つき) だけを渡した新しい subagent (model: sonnet) に任せる。

セッションを畳む前に、進行中(未収束の spec・返信待ちの agmsg)があれば memory に handoff エントリを1件書く(`handoff_*`)。次セッションの本 skill 起動手順 3 がそれを拾う。
