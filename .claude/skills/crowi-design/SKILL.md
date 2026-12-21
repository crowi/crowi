---
name: crowi-design
description: |
  設計アイデアを RFC か spec に落とすワークフロー。新機能 / 記法 / アーキの設計を
  「調査 → 設計 → 敵対的レビュー → ドキュメント化」で詰めたいとき。重い調査・設計・
  レビュー・執筆を subagent (Workflow) に散らして main を軽く保ち、ユーザーとの収束だけ
  対話ゲートに残す。crowi-feature (実装) の設計版。
  キーワード: 設計, design, rfc, spec, 設計レビュー, 調査, ドキュメント化, brainstorm, 設計判断, 壁打ち
globs:
  - "docs/rfcs/**"
  - ".feature-state/specs/**"
  - ".feature-state/design/**"
---

# Crowi Design Skill (調査 → 設計 → 設計レビュー → ドキュメント化)

設計アイデアを **RFC**(大きな設計判断・OSS 資産・commit する / 英語)か
**spec**(コードレベルの判断まで完了した実装指示書・commit しない / 日本語)に落とすワークフロー。
spec は `.claude/skills/_shared/spec-contract.md` の implementation-ready contract v2 に従い、
実装時にアーキテクチャ・配置・契約・テスト観点を再発見させない。
**RFC も spec も wiki で読まれる。**主体をまたぐ順序や実体をまたぐ多重度など、散文にすると
読み手が頭の中で組み直すことになる箇所には mermaid の図を置く — 使いどころ・図と散文の
分担・`erDiagram` に差分を書かせる書き方は spec-contract の「図(mermaid)」節が正本で、
RFC の執筆にも同じ規則を適用する。
重い調査・設計・レビュー・執筆を **subagent に散らして main を軽く** 保つのが目的。
実装は `crowi-feature`、その **設計版** がこれ。

## いつ使う

- 新機能 / 記法 / アーキの設計を、調査から詰めて RFC か spec にしたいとき。
- 「設計を詰めたい」「RFC 書きたい」「spec 切りたい」「これ設計レビューして」。
- **使わない**: 1 ショットで書ける trivial な spec(直接書けばよい)、すでに実装が
  始まっている(→ `/code-review`)、既存 spec の単体検証だけ(→ `/crowi-spec-review`)。

## 核心: 2 Workflow + 対話ゲート

設計の収束(案の選択・RFC/spec 判断・open question の解決)は main が行い、Workflow には追い出さない(背景実行は途中でユーザーに問えない)。だから crowi-feature と同じく **ゲートを Workflow の外** に置く。ゲートは推奨案で決めて進むのが既定で、ユーザーにしか答えられない点があるときだけ wiki に書いて待つ(§起動フロー 3)。

```
/crowi-design <topic>
  └ Workflow A (explore-frame): 調査 ×3 並列 → 設計案 + RFC/spec 判定 → brief 保存 + サマリ返却
  ── GATE (main): 案 / 出力種別 / open Q を推奨で確定(ユーザー判断が要る点だけ wiki に書いて待つ) ──
  └ Workflow B (review-document): 執筆 → 敵対的レビュー(spec ×4 / RFC ×3) → 是正ループ → ready 確定
  → main: doc + verdict + 次の一手を報告
```

main が保持するのは **brief サマリ + ゲート + 最終報告** だけ(生の調査ログ・コード読み・
執筆は subagent 側に留まる)。

## stage アサイン(Workflow 内・コードで固定)

分析・批評・長文執筆は **Codex**(`codex exec`)が主担当。各 Codex ステージは
**thin glue agent(haiku/low)** が `.claude/scripts/codex-run.sh` 経由で駆動する
ので、Claude 消費はほぼゼロ。Codex 不可時は **fail-open で従来の Claude 実装に
自動 fallback** する(spec: feature-codex-role-split)。

各 Codex ステージは `codex-run.sh --tier` で **semantic なモデル tier**(astra=最上位 / sol=最難 /
terra=一般 / luna=単純)を選ぶ。実 model id と tier 既定
effort(astra=high / sol=high / terra=medium / luna=low)は wrapper に 1 箇所だけ持つ。astra は最も高いモデルなので、ステージの既定にもレビューの既定にもしない。使うのは下の「最上位モデルへのエスカレーション」の条件を満たしたときだけである。tier 名は難易度のラベルで model 名ではない(codex は世代ごとに model の名前と格付けを入れ替える)ので、次の世代へは名前の一致ではなく、各 model の用途と費用 (codex のモデル一覧の説明) で対応させる。一覧の `priority` は表示順で、強さの順ではない。

| stage | 主担当 | tier | fallback(fail-open) |
|---|---|---|---|
| 調査: codebase + prior decisions | **Codex**(read-only・1 run) | terra | Explore sonnet ×2 |
| 調査: prior art(web 調査) | Explore sonnet | —(Claude) | —(Claude 固定) |
| 設計案(architect・brief 執筆) | **Codex**(workspace-write) | **sol** | general-purpose(session / high) |
| **収束(ゲート)** | **main**(session) | — | — |
| 執筆 RFC | **Codex**(workspace-write) | **sol** | general-purpose(session) |
| 執筆 spec(選択案のコードレベル詳細化) | **Codex**(workspace-write) | **sol** | general-purpose(session / high) |
| 設計レビュー(spec ×4 / RFC ×3、並列) | **Codex**(read-only) | terra →(最終 attempt)**sol**。`escalate: true` のときだけ、判定 round の critical レンズ 1 本を **astra** | general-purpose(session / high) |
| Claude lens(critical 時のみ +1) | general-purpose(session / high)。`escalate: true` のときだけ判定 round で **fable** | — | — |
| 是正(revise) | **Codex** | terra | general-purpose |
| 裁定(周回が止まったときだけ 1 回) | general-purpose **fable**(`judgeOnStall`。`escalate` とは別の、唯一の自動の例外) | — | 同じ依頼を session のモデルで 1 回やり直す |
| spec ready 確定 | haiku/low(機械的 validator 実行) | — | — |

**レビューのエスカレーション**: 設計レビューは早期ラウンドは terra、APPROVED/NEEDS_WORK を
分ける**最終 attempt(`attempt === maxReviewAttempts`)だけ sol** に上げる — terra が弾き
続ける doc に一度だけ強い判定を当てる(毎ラウンド sol を焚かない)。

### 最上位モデルへのエスカレーション (astra / fable)

**既定の上限は Codex は sol、Claude は opus(session)。** astra (Codex の最上位) と fable (Claude の最上位) は、どのレンズ・どの round でも自動では使わない。例外は 1 つだけで、Workflow B の周回が止まったときに 1 回だけ呼ぶ fable の判定役 (`judgeOnStall`、下の NEEDS_WORK 節) である。判定役は文書を読み直すレビューではなく、レンズが出し終えた指摘を 1 件ずつ裁くだけで、ユーザーへの事前の連絡は要らない (裁定は返り値の `judged` で事後に報告する)。手で上げる入口は `escalate: true` だけで、main が Workflow B の args に `escalate: true` を立てたときだけ、判定 round の critical レンズ 1 本 (spec は red-team、RFC は completeness) が Codex は astra、Claude lens は fable で走る。

`escalate: true` を立ててよいのは、sol / opus で回した結果、文書が収束しないと分かったときだけである。

- 同じ文書のレビューで、2 round 続けて mustFix の件数が減らない (`notConverging`)。
- 前の round で直したはずの指摘が、形を変えて戻ってくる。
- sol の是正が、レビューの指摘を実コードで裏取りできずに反証と再指摘を往復している。

初回のレビュー、`critical: true` であること、文書が重要であることは、それだけでは理由にならない。立てる前に「sol / opus で解けなかった点」と「最上位モデルに何を判定させるか」をユーザーに 1 行で伝える。同じ考え方は Workflow の外にも当てはまる。調査・是正・デバッグを subagent や `codex-run.sh` に回すときも、既定は sol / opus までにし、それで解けなかったときだけ fable / astra に上げる。

### critical フラグ(Claude lens の追加基準)

topic / spec が **データ消失・認証認可・並行 race・migration・crypto** に絡むなら、
main が Workflow B の args に `critical: true` を立てる。critical 時は通常の Codex lens 群に
**Claude lens(red-team 系)が 1 本追加**される — Codex の盲点を単一障害点にしない
ための保険。通常時は Claude lens ゼロ。

### fallback の報告義務

Workflow の返り値 `codexFallbacks[]` に fallback 発動が記録される。**最終報告には
「stage X は Claude fallback で実行(理由)」を必ず明記**する(黙って Claude で
走らせない)。

## 起動フロー(skill = main がやること)

1. **slug を決める**: topic から **英語 kebab slug**(RFC/spec のファイル名規約に合わせる。
   例 `image-display-attributes`)。`/crowi-design rfc|spec <topic>` なら `outputHint` を
   その種別に固定、無ければ `auto`。
2. **Workflow A を起動**(同じ turn 内で必ず発火):
   ```
   Workflow({ scriptPath: '.claude/skills/crowi-design/explore-frame.workflow.js',
              args: { slug, topic, outputHint } })
   ```
   返り値 = FRAME(`approaches` / `recommendedOutput` / `openQuestions` / `briefPath` / `scope`)。
   `status: 'FAILED'` なら reason を提示して止める。
3. **ゲート**: 案の選択と open question は、architect の recommendation で自分で決めて Workflow B へ進む。決めた内容と理由は最終報告に書く。「どの案にしますか」とユーザーに聞いて止まらない。
   - RFC か spec か: `outputHint` が指定済みならそれ、無ければ `recommendedOutput`。
   - 答えの出ない open question は **「open のまま」** として持ち越す(doc に明記される)。
   - **ユーザーにしか答えられない点**(製品仕様・優先順位・外部事情)があるときだけ止まる。そのときも `AskUserQuestion` に詰めず、wiki の `/crowi/spec/feature-<slug>` に書いて読んでもらう。載せるのは、判断が要る点(番号つき)、各案の利点・欠点と比較、実コードで取り直した現状(行番号つき)、ゲート不要で確定済みの決定、最初の実装スライス、非目標。書き込みは CLAUDE.md の wiki 書き込み手順(ファイル経由・書いたら照合)に従い、「判断 N 件を wiki に書いた」と伝えて回答を待つ。回答が来てから Workflow B を起動する。
   - **`scope` が large(目安: 800 行・AC 40 件を超えそう)なら、Workflow B の前に leaf へ割る。** 境界は「その部分だけ性質が違うところ」に引く。レビューを回してから割ると、同じ契約を書き直す箇所の伝播漏れで指摘が収束しない。
4. **Workflow B を起動**:
   ```
   Workflow({ scriptPath: '.claude/skills/crowi-design/review-document.workflow.js',
              args: { slug, title, outputType, briefPath, scope,
                      decisions: { approach, answers }, maxReviewAttempts: 2,
                      critical: <bool>,        // critical フラグの基準は上記
                      escalate: <bool> } })   // 既定 false。最上位モデルへのエスカレーションの条件を満たしたときだけ true
                                               // judgeOnStall は既定 true (止まったら裁定)。false で裁定せずに返す
   ```
   **`decisions` の組み立て方** — ここの作り方が、Workflow B が何ラウンドかかるかをほぼ決める:
   - **先頭は「これは何であるか」**。作るものの positive な形を 1 項目目に置く。禁止から始めない。
   - **禁止事項を単調に増やさない。** 差し戻しのたびに禁止を足していくと、writer の失敗は「勝手に作る」から
     「作らない・許さない」へ反転する (実例: 禁止 19 項目・positive 記述ゼロの指示で、writer が対象機能の
     本体そのものを拒否する spec を書いた)。**同じ禁止を 2 回書きたくなったら、それが含意する positive な
     1 文に置き換える。**
   - **brief を節番号で名指しする。** 機構は brief に既に書かれていることが多い。再導出させず
     「brief §53 のとおり実装せよ」と書く。指示は writer にとって brief より上位の権威なので、
     長い禁止リストは brief を実質的に押し流す。
   - **実コードで裏を取った事実は「確認済み・再調査不要」と明示して渡す。** 前ラウンドの調査成果 (行番号つき)
     を捨てさせない。
   - 項目数が 15 を超えたら、それ自体が「leaf が大きすぎる」か「禁止で positive を代用している」のサイン。

   spec の writer は、ゲートで選ばれた案だけを対象にコードを再度ピンポイントで読み、
   `.claude/skills/_shared/spec-contract.md` の path/symbol 単位の実装マップ、処理フロー、
   契約・不変条件、AC→test 対応、実装順序まで確定する。production code 全文は書かない。
   レビュー中は `status: draft` / `implementation_ready: false`。全 lens APPROVED 後、
   finalizer が provisional に `status: approved` / `implementation_ready: true` へ変更して
   `.claude/skills/_shared/validate-implementation-spec.sh` を実行し、green なら確定、
   red なら draft/false へ戻す。

   返り値 = `{ status, docPath, verdict, residualOpenQuestions, rebutted?, judged?, deferred?, settled?, needsHuman?, notConverging?, mustFixCounts?, blocking?, preexisting?, findings?, reviewStats?, reviewSummary, codexFallbacks }`。`rebutted[]` は「レビュー指摘自体が誤りだったので実コード反証つきで適用しなかった」もの — 最終報告に載せる。`judged` は判定役の裁定 (`{ summary, rulings: [{ lens, finding, ruling, reason, instruction }] }`)、`deferred[]` は差分の読み直しで出たが止めなかった指摘、`settled[]` は反証と裁定の台帳 (再実行に渡す)。DONE でも `judged` の中身 (特に risk と reject) と `deferred[]` は最終報告に並べる。人はそれを読んで、合わないものを戻す。`findings[]` / `preexisting[]` / `reviewStats` の意味は reviewOnly(§reviewOnly 節)と同じ。
5. **報告**(`status` で分岐):
   - **DONE**(verdict APPROVED)→ doc を提示:
     - **spec** → `.feature-state/specs/feature-<slug>.md`(敵対的レビュー済み)。
       次の一手: **`/crowi-feature feature-<slug>`** で実装へ(または `/crowi-kickoff`)。
       **wiki への publish は、ユーザーから依頼があったときだけ行う。** 小さい spec では publish するかも聞かない(作業中の正本は `.feature-state/specs/` で足りる)。scope が large の spec や RFC と並走する spec のときだけ、「じっくり読む用に wiki に publish しますか」と一言添える。publish する場合:
       `crowi_get_page` で `/crowi/spec/feature-<slug>` の存在を確認 → 無ければ
       `crowi_create_page`(body = spec 全文そのまま)、有れば revision_id を取って
       `crowi_update_page`(楽観ロック。409 は再取得して 1 回リトライ)。
       **CLAUDE.md「Wiki page writes」の二段階手順(Write→Read→そのまま渡す。
       body をその場で組み立てない)を必ず守る**。
       MCP 未接続のセッションでは「wiki publish は skip(MCP 未接続)」と報告するだけで
       よい(エラーにしない)。**RFC は spec の publish の対象外**(正本は repo の docs/rfcs/)。ただし日本語訳は下の RFC の手順で必ず team wiki に書く。
     - **RFC** → `docs/rfcs/00NN-<slug>.md`(**未 commit**)。レビューを頼む前に、CLAUDE.md の決まりどおり日本語訳を team wiki の `/crowi/rfc/00NN-<slug>` に書き(`crowi -p crowi-team-wiki create` / `update` → `diff` で一致を確認)、その URL を添えてユーザーにレビューを依頼する。直したら wiki も同じ返信で直す。
       OK をもらったら **`docs(rfc): add RFC-00NN ...` を main 直 commit**(push しない)し、wiki の冒頭の訳した元を commit に書き換える。
       実装パス: RFC → spec(`/crowi-design spec ...`)→ `/crowi-feature`。
   - **NEEDS_WORK** → `needsHuman` を提示し、人間の設計判断を仰ぐ (doc は残す)。方針が定まったら、決めたことを spec の決定の欄に書いて `reviseExisting: true` で再実行する (下の §既存 doc の是正)。再実行の args には、前回の返り値の `settled` をそのまま `settled` として渡す。渡さないと、前回 reject した指摘を全文の読み直しがもう一度拾い、裁き直すことになる。
     - **2 round 目以降のレビューは、直した差分と前の指摘だけを見る。** 全文を毎回新しく読み直すと、読み直すたびに長い裾の新しい指摘が出て、周回が減らない。レンズは改訂前の写し (`.reviews/codex-runs/<slug>/revise_<n>/before.md`) との diff・自分の前の指摘・`settled` を渡され、止めてよいのは `[unresolved]` (直っていない前の指摘)・`[introduced]` (改訂が持ち込んだ問題)・`[new-critical]` (変えていない箇所の、データの消失・権限の突破・データの破損・書いたとおりに実装できない誤り) だけである。ほかの指摘は `deferred[]` に入り、止めない。
     - **止まった周回は、Workflow の中の裁定で終わる。** `notConverging` (改訂の後も mustFix の件数が減らない) か `maxReviewAttempts` に達したら、Workflow が fable の判定役を 1 回だけ呼び、残った指摘を 1 件ずつ fix / test / risk / reject / human に裁く。fix・test・risk は 1 回の改訂でまとめて反映し (失敗したら改訂前の写しに戻す)、レンズは反映した差分だけを確かめる (反映されていない裁定は `[unapplied]` で止める)。この確認の round は判定 round なので sol で走る。
     - **人に聞くのは `needsHuman` だけにする。** 裁定が「製品の判断が要る」とした指摘と、裁定の後にも残った指摘が入る。`needsHuman` が空の NEEDS_WORK (改訂の失敗・validator の失敗) は、人に聞かずに原因を直して再実行する。
     - `judgeOnStall: false` で起動したときだけ、従来どおり残った `blocking` がそのまま返る。
     **大 RFC の収束ルール**: approach が合意済みなら、残 blocking を実装 gate +
     open question に落として **Draft として確定してよい**(指摘ゼロまでレビューループを
     回さない — 大 RFC は long tail になる)。是正必須なのは fundamental な誤りと
     自分の混入誤りのみ。
   - **FAILED** → reason を提示。
   - **DEGRADED** → この round は独立した codex 判定をほぼ経ていない(`reviewStats` で内訳が見える)ので verdict として採用しない。doc 自体はディスクに残っている(`status: draft` / `implementation_ready: false`)。**brief からの再実行はしない** — writer が brief から書き直し、それまでの revise round で積んだ修正が失われる。codex の復旧を待ってから、ディスクに残った doc を `reviseExisting: true` (返り値の `settled` を渡す) で再実行するか、`acceptFallback: true` を args に足して明示的に縮退した判定を受け入れる(spec を approved に上げる根拠にはしない)。
   - いずれの分岐でも `codexFallbacks` が非空なら「stage X は Claude fallback で実行」を
     報告に含める。

> skill 側で守るのは 1 つだけ: **§2 と §4 の Workflow 起動を実際に発火** すること
> (「あとは自動で進みます」と予告して Workflow を呼ばずに turn を締めない)。
> Workflow を呼ぶのは「skill の指示で呼ぶ」= 正当な opt-in(勝手な多エージェント化ではない)。
> **Workflow 起動後に `ScheduleWakeup` / heartbeat を張らない** — ハーネスが追跡する
> background task なので完了時に自動再起動される(保険の wakeup は不要かつ、非 /loop
> では prompt 無しで `prompt is required when stop is not true` エラーになる。crowi-feature
> SKILL.md の同注記参照)。

## サブコマンド

```
/crowi-design <topic>          # 全自動: A → ゲート → B
/crowi-design rfc <topic>      # 出力を RFC に固定(ゲートの種別問いを省略)
/crowi-design spec <topic>     # 出力を spec に固定
/crowi-design explore <topic>  # Workflow A だけ(brief + 案を提示して止まる)
/crowi-design review <path>    # 既存 doc に敵対的レビューだけ(Workflow B を reviewOnly で)
/crowi-design revise <path>    # 既存 doc をレビュー・是正・裁定・確定まで(Workflow B を reviseExisting で)
```

`/crowi-design review <path>`:
```
Workflow({ scriptPath: '.claude/skills/crowi-design/review-document.workflow.js',
           args: { slug, outputType, reviewOnly: true, docPath: <path>,
                   critical: <bool>, round: <毎回変える値> } })
```

返り値には `blocking[]` に加えて構造化 `findings[]`(`{lens, category, text}` の
dedup 済み)、round を跨いで蓄積された `preexisting[]`、`reviewStats`(lens の
実行内訳)が載る。**`status: 'DEGRADED'` は「この round は独立した codex 判定を
ほぼ経ていない」の意味で、OK/ISSUES の代わりに返る** — verdict として採用せず、
codex 復旧後の再実行か `acceptFallback: true` での明示受け入れを選ぶ。

**同じ doc を再レビューするときは `args` に必ず区別できる値(`round` 等)を入れる。**
Workflow は同一 `{scriptPath, args}` をセッション全体でキャッシュするので、doc を直して
から同じ引数で呼び直すと、**編集前のレビュー結果がそのまま返る**(指摘の行番号が現行 doc と
合わない、既に直した内容を未修正として指摘する、という形で現れる)。`args` が違えば
キャッシュは効かない。
### 既存 doc の是正 (`reviseExisting`)

```
Workflow({ scriptPath: '.claude/skills/crowi-design/review-document.workflow.js',
           args: { outputType, reviseExisting: true, docPath: <path>, critical: <bool>,
                   settled: <前回の返り値の settled。初回は省く>, round: <毎回変える値> } })
```

既存の spec・RFC を検査が通る形に直すときは、`reviewOnly` を何度も回して指摘を自分で直すのではなく、これで同じ Workflow に差分の読み直し・止まったときの裁定・確定まで任せる。`reviewOnly` と手の修正の往復は、毎回全文を読み直すので収束しない。slug は省くと doc のファイル名から決まり、brief は無くてよい。spec は最初に `status: draft` / `implementation_ready: false` に戻すので、承認されなかった run の後の spec は着手できない (承認されれば finalizer が戻す)。返り値は write path と同じ。

**Workflow の外で spec を直すときは、fork の subagent を使わない。** fork は起動元の会話をまるごと引き継ぐので、planner のように会話が長いセッションほど 1 回の作業が重くなる。spec のパスと直す指摘 (file:line つき) だけを渡した新しい subagent (`model: 'sonnet'`) に任せる。会話の中にしか無い判断が要るなら、先にそれを spec の決定の欄に書けば、新しい subagent に渡せる。

(spec の単体検証は `/crowi-spec-review` が人間入口 — そちらは本質的に
correctness-critical 用なので `critical: true` 固定で本 Workflow を呼ぶ。)

## crowi-spec-review / crowi-feature との関係

- Workflow B のレビュー段は、**spec 向けに `crowi-spec-review` の 3 観点・実コード裏取りの
  敵対的レンズ**(根本原因再検証 / 修正の red-team / 網羅+アーキ)に
  **implementation-ready contract 検証 lens**を加え、**RFC 向けに設計批評
  パネル**(代替案の十分性 / 網羅性・セキュリティ / OSS 品質)を使う。
  `crowi-spec-review` スキルは「既存 spec の単体検証」の人間入口として残す。
- 出力(spec)は **`.claude/skills/_shared/spec-contract.md` の implementation-ready contract v2**
  に従う。frontmatter の `spec_contract: 2` / `grounded_at`、path+symbol 単位の実装マップ、
  契約・不変条件、stable AC→test 対応を持つので、`/crowi-feature feature-<slug>` で
  設計をやり直さず実装に入れる。

## state

- 中間 brief: `.feature-state/design/<slug>.brief.md`(gitignore 済みスクラッチ。
  architect が書き、Workflow B の writer が読む)。
- spec 出力: `.feature-state/specs/feature-<slug>.md`(非 commit)。
- RFC 出力: `docs/rfcs/00NN-<slug>.md`(レビュー後に commit)。

**wiki との正本ルール**(crowi-kickoff と共通):
1. 作業中の正本は `.feature-state/specs/`(gitignore・エージェントが読む・完了時に削除)。
2. wiki `/crowi/spec/<id>` は**耐久スナップショット**(セッション横断・複数マシン・実装後も残る)。
3. 同期は一方向のみ: design → wiki(publish)/ wiki → specs/(kickoff の pull)。
   双方向同期・差分マージはしない。両方に存在して食い違ったら `.feature-state/specs/` が勝つ。

## 重要な前提

- **パイプライン本体は 2 つの Workflow スクリプト**(この skill ディレクトリ)。制御フロー・
  model アサイン・レビューループはコードに集約され、「予告して turn を締める」失敗は起きない。
- **main 直コミット運用**(RFC のみ・レビュー後)。`git push` は明示指示まで行わない。
- crowi commit に `Co-Authored-By` trailer は付けない。
- HTML・CSS・ブラウザの JS を含む spec を書く前に、`modern-web-guidance` skill の手順で guide を引く。プロジェクトの方針や既存の共通部品と食い違うときはプロジェクトに従う。
- 画面を作る・変える spec では、次の 3 つを writer への decisions に入れる (基準は `~/.claude/skills/_shared/ui-motion.md` と `ui-robustness.md`。web の共通部品の既定 (`components/ui/` の開閉、`sonner` の toast) があるところはそちらが優先):
  - 画面ごとに「動き」を 1 行書く (使う頻度の段と目的、または「動かさない」)。
  - データを表示する画面の AC に「現実の最悪データ (長い名前・0 件・1 件・上限・未設定) と 320px の幅で崩れない」を入れる。
  - ゲートで見せる画面の案は、名前の付いた軸 (配置・密度・操作の仕方・動き) で分ける。軸を言えない案は 1 つにまとめる。
- `apps/apple` を触る spec は `.claude/skills/_shared/apple-swift.md` に沿って書く。
- **設計で新しい環境変数を足さない。** 値が要るときは、まず持ち主が決められる形にする (driver・plugin が自分の性質として申告する定数、plugin の configSchema で管理画面から変える設定、既存の設定への相乗り)。環境変数は起動前に決まっていないと動かない値 (秘密・接続先) に限る。writer への decisions にもこの規則を入れる。
- **この skill は Claude(Workflow ランタイム)専用**。Codex は `codex-run.sh` 経由で
  「ステージとして呼ばれる側」(research digest / architect / RFC writer / reviewer)。
  Codex セッションでこの skill を直接実行しようとしない。
