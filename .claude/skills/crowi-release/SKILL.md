---
name: crowi-release
description: |
  リリースの指揮 skill。pre-flight(changeset / 未統合 worktree / CI 状態 / Version PR)→
  Go/No-Go 材料の提示 →(ユーザー承認後の)Version PR merge → タグ後の成果物検証
  (npm / Docker / GitHub Release / team wiki の記録)。merge / tag / publish は常にユーザー承認後。
  検証は成果物に対して read-only(wiki の記録だけは欠けていれば書く)。
  2.0.0 の後は main (2.0.x の stable) と RC の線 (`RC_LINE`、次の minor の RC) の 2 本を扱い、
  予行 (release-rehearsal.mjs)・RC の線の有効化・線への main の取り込み・次の minor の stable・
  失敗したときの戻し方の手順を持つ。
  キーワード: release, リリース, alpha, タグ, publish, Version PR, 成果物検証, Go/No-Go
---

# Crowi Release (リリース指揮: pre-flight → GO → verify)

リリースは CI が自動化済み。この skill は **CI の外側に残る人間側の仕事** — 「いつ切るか」
の判断材料づくりと「ちゃんと出たか」の検証 — を定型化する。運用者向けの正本ドキュメントは
`apps/crowi-site/content/docs/{ja,en}/develop/release-runbook.mdx`(外部設定・
Trusted Publisher 等はそちら)。この skill はエージェント手順に徹する。

## CI がやること / この skill がやること(境界表・workflow 実測 2026-07)

| 段階 | 担い手 | 実体 |
|---|---|---|
| 状態の検査 (ブランチの種類・pre mode・版の揃い) | CI (`release.yml` の `gate`。`release-line-state.yml` が PR と push でも同じ検査) | `scripts/check-release-line-state.mjs` |
| 出すものの照合 (版・dist-tag・git tag・Release の印・Docker の tag) | CI (`release.yml`、App token と changesets/action の前) | `scripts/release-manifest.mjs`。job summary に manifest が出る。規則と 1 つでも食い違えば何も出さずに落ちる |
| Version PR の作成・更新 | CI (`release.yml`: push to main か RC の線 → changesets/action) | branch `changeset-release/<ブランチ>` (`<ブランチ>` は main か `RC_LINE`) |
| **Version PR を merge するか** | **人間(この skill が材料を出す)** | = 唯一の GO gate |
| npm publish(OIDC・provenance) | CI(merge 後の release.yml 再実行) | `pnpm changeset publish` |
| 配布バージョン算出 + umbrella tag `v*` push | CI | `scripts/compute-dist-version.mjs` |
| GitHub Release(集約ノート) | CI | `scripts/aggregate-release-notes.mjs` |
| Docker image(crowi/crowi full+slim, crowi/crowi-web, multi-arch) | CI(`docker.yml`: Release 完了の workflow_run 連鎖) | tag 規則は `scripts/release-tags.mjs` |
| Discord 告知 | CI(`docker.yml` 内・real release で自動) | 手動再ビルド時は `announce` input |
| **成果物の検証** | **この skill(verify モード)** | npm / Docker / GH Release |
| **team wiki の記録**(詳細ページ + index の 1 行) | **この skill(verify モード)** | CI は書かない — portal `/crowi/release/` の運用契約 |
| ES image | 別 workflow(`docker-elasticsearch.yml`) | 必要時のみ確認 |

> tag push は bot App のトークンで行うので `on: push: tags` のワークフローを起動する。docker.yml は tag ではなく workflow_run で連鎖させている (tag トリガーを足すと 1 回のリリースで二重に build される)。Version-PR-only run は dist-version artifact を上げないため image build は自然に skip される — 「publish したときだけ build」はこの仕組みで担保。

## モード

```
/crowi-release [--line <線>]  # pre-flight → Go/No-Go 材料の提示(ここで止まる)。省略時は main
/crowi-release verify [tag]   # タグ後の成果物検証(省略時は最新の v* tag)
```

**対象のブランチ (`<ブランチ>`)**: pre-flight は `--line` (省略時 main)。verify は tag から決める — `bash .claude/scripts/release-line.sh of-version <tag>` が main か `dev-<M>.<m>` を返す (stable と 2.0.0 の prerelease は main、それ以外の prerelease はその minor の線)。以下の手順の `<ブランチ>` はこれで、Version PR の枝・`gh run list --branch`・CI の見張り・前回からの差分はすべて `<ブランチ>` に読み替える。作業ツリーは `bash .claude/scripts/release-line.sh checkout <ブランチ>` が返す。

## モード 1: pre-flight(すべて read-only)

0. **照合の結果を読む**: 直近の `release.yml` の run の job summary にある manifest (`Release manifest ...`) を読み、版・npm の dist-tag・git tag・GitHub Release の印・Docker の tag が想定どおりかを確かめる。1 つでも食い違う run は Version PR を merge する材料にならない (違反は規則 id で出ている)。RC の線では版が `<base>-rc.<n>`・dist-tag が `rc`・Docker に `latest` が無いこと。main では patch だけで dist-tag が `latest` であること。
1. **changeset**: `pnpm changeset status` (RC の線の checkout ではローカルの `main` が無く動かない。`node scripts/release-manifest.mjs` の manifest が同じ計画を出す) — 溜まっている changeset と bump 内容。2.0.0 の正式版より後は、`@crowi/api` / `@crowi/web` / `@crowi/api-contract` が `minor` に上がるのは、ロードマップのマイナーの目玉の機能が入るときだけである (規則は `crowi-changesets` の bump level の節)。目玉の機能でない changeset が `minor` を持っていたら、材料に No-Go の理由として書き、`patch` に直すよう示す。
2. **Version PR**: `gh pr list --head changeset-release/<ブランチ> --state open --json number,title,url`
   — open なら差分(CHANGELOG / bump)を要約。無ければ「changeset が無い or CI 未走」。
   — RC の線では、main の先頭が線に入っているかも見る: `git fetch origin && git merge-base --is-ancestor origin/main origin/<ブランチ>`。偽なら No-Go (main で直した不具合が RC に残る)。pre-flight では取り込まず、線の担当に「線に main を取り込む (C)」を頼んで止まり、push された後に pre-flight をやり直す。
3. **CI**: `gh run list --branch <ブランチ> --limit 5 --json displayTitle,conclusion,workflowName`
   — <ブランチ> が green か (RC の線の Version PR でも CI が走る)。
4. **前回リリースからの差分**: 前回の tag は `git describe` でなく `node scripts/aggregate-release-notes.mjs --previous-of <今回の tag か HEAD の想定 tag>` で決める (main の 2.0.x が線の RC を前回にしない規則)。→
   `git log --first-parent --oneline <前回>..<ブランチ>` を feat / fix / その他に分類して要約。
5. **未統合 worktree**(orchestrate E と同じ突合): `git worktree list` の main 以外で
   `main..HEAD` 非空のもの = 「このリリースに**入らない**作業」として列挙。
6. **QA / prod build スモーク**: 既定で `/crowi-qa main --prod-build`(全 charter)を
   呼ぶ。人間が明示的にスキップを指示した場合のみ実行せず、Go/No-Go 材料に
   `prod build: skipped(human instruction)` として記録する(黙って省略しない)。
   実行した場合は結果(`ready` / `blocked` / 主要 finding の要約)を
   `prod build: <verdict>` として同じ材料に反映する。

**提示フォーマット**:

```
## <次バージョン> リリース判定材料
入るもの: <changeset ベースの feat/fix 一覧>
入らないもの(未統合 worktree): <id: N commits, 状態>
リスク / 未検証: <あれば>
CI: <ブランチ> <green/red> / Version PR: #NNN <open/none>
prod build: <verdict> (例: ready / blocked: <理由> / skipped(human instruction))
manifest: <job summary で版・dist-tag・tag が想定どおりか>
→ Go なら Version PR #NNN の merge を指示してください。
```

**ここで必ず止まる。** merge はユーザーの明示指示があった場合のみ
`gh pr merge <N> --squash`(以降は CI が publish → tag → image → 告知まで自動)。

**材料を出したら、merge を待つ見張りを張る。** ユーザーは GitHub で自分で merge することが多いので、merge の指示が来るのを待つだけにしない:

```bash
Bash({ command: 'bash .claude/scripts/pr-merge-watch.sh <N>', description: 'Version PR の merge を待つ',
       run_in_background: true, timeout: 2147483647 })
```

- `MERGED <sha>` で終わったら、確認を挟まずに続ける: `git pull --ff-only origin main` → `bash .claude/scripts/ci-watch.sh <sha>` を background で動かして Release / Docker を待つ → green なら `git fetch --tags origin` で Release が作った tag を取ってから、モード 2 (verify) を wiki の記録まで行う (取らないと `git describe` が前回の tag を返す)。進めることだけを 1 行で伝え、「merge してよいですか」「verify しますか」とは聞かない。
- `CLOSED` で終わったら報告して止まる。
- **merge を求める文を出す前に `gh pr view <N> --json state` を見る。** すでに MERGED なら求めずに上の続きへ進む。
- CI が red のときは verify に進まず、失敗した run を報告する (再 publish はしない — 鉄則)。

## モード 2: verify(タグ後 — 成果物は read-only、wiki の記録だけ書く)

対象 tag(既定 = `git describe --tags --abbrev=0 --match 'v*'` on latest main。RC の線のリリースは tag を明示する)について。まず `<ブランチ>` を `release-line.sh of-version <tag>` で決める:

1. **CI 完走**: `gh run list --workflow Release --limit 1` と
   `gh run list --workflow Docker --limit 1` が success (`gh run list --branch <ブランチ>`)。
   **Release がタグ push の拒否で落ちていたら、Release workflow を再実行しない。** タグの指すコミットの `.github/workflows/` がブランチ先端と食い違うと (Version PR の merge と workflow を変える別 PR が同時に入ったとき)、GitHub はその ref 作成に `Workflows: write` を要求して拒否する。npm publish はその前に成功しているので、再実行しても changesets が `published=false` を返し、tag・GitHub Release・Docker がすべて skip される。復旧は手で、ユーザーの承認を得てから次の順に行う (force は使わない):
   ```bash
   git push --atomic origin <拒否された tag ...>
   gh release create <tag> --verify-tag --notes-file <集約ノート>
   gh workflow run docker.yml -f version=<tag> -f ref=<tag> -f announce=true
   ```
2. **npm**: 公開パッケージを列挙して各バージョンを確認。一覧は**ハードコードしない**
   (workspace が正本):
   ```bash
   for d in packages/*/package.json; do
     node -e "const p=require('./$d'); if(!p.private) console.log(p.name)"
   done | while read pkg; do npm view "$pkg" dist-tags --json | head -3; done
   ```
   publish 漏れ(直近 bump のはずが古い)をゼロ確認。
   **今回出た各 package の git tag `<name>@<version>` が origin にあることを `git ls-remote --tags origin` で確かめる。** changesets/action は tag の push に失敗しても warning を出すだけで run を落とさないため、npm に出ていても tag が欠けることがある (欠けていれば「失敗したときの戻し方」の表に従う)。
   **npm の dist-tag は手で調べず、Docker の workflow の `npm-dist-tags` job の結果を読む。** この job が、今回 publish したパッケージの dist-tag をリリースの種類ごとの期待 (main の stable は `latest` が今回の版、RC の線は `rc` が今回の版で `latest` が stable) と照合する。job が失敗していれば、job summary の表にある食い違いと直すための `npm dist-tag add` のコマンドを報告し、ユーザーに実行を頼む。`plan` の行 (公開の予定と実績の食い違い) は、npm に部分的に出た版が無いかを確かめて報告する。job が `the run uploaded no dist-version artifact` で終わっていれば、その Release は何も publish していない。
3. **Docker**: `scripts/release-tags.mjs` の tag 規則に従い(実装が正本)、
   `crowi/crowi:<ver>`(full)/ slim variant / `crowi/crowi-web:<ver>` を
   `docker pull` → 起動スモーク(env 不足エラーに到達すれば「image は壊れていない」で
   OK。完全 boot は求めない):
   ```bash
   docker run --rm crowi/crowi:<ver> node --version   # 最低限
   ```
   **Docker の image (`crowi/crowi:<版>` と `-slim`、`crowi/crowi-web:<版>`) が出ていなければリリースは終わっていない。** 完了の報告と wiki の記録を止め、`docker.yml` の `workflow_dispatch` (`version=v<配布版>`) の実行を頼む (待機中の build が別の run に取り消されることがある。古い版を建て直しても移動 tag は最新の版から動かない)。
4. **GitHub Release**: `gh release view <tag>` — 集約ノートが生成されているか。prerelease の tag では prerelease で Latest でないこと (`gh release edit <tag> --prerelease --latest=false` で直す)。

   **RC の線のリリースの verify**: `npm view <pkg> dist-tags --json` で `latest` が `-rc.` の版を指していない (stable の版が 1 つも無い package は避けられないので、報告に書いて許す)、`rc` が今回の版であること。Docker は `crowi/crowi:<版>` と `crowi/crowi:rc` があり、`latest` が線の版を指していないこと。**main の stable の verify**: Docker の `latest` が今回の版を指していること。さらに stable の verify では `node scripts/check-site-image-tags.mjs` が通る (site の compose と docs に `crowi/crowi:rc`・`crowi/crowi-web:rc` と `-slim` の参照が残っていない。自前 runner の `package.json` の例 (`self-hosting.mdx` の ja / en) の版が今回の版と揃っている) ことを確かめ、落ちたら直す commit を作ってから、リリースは終わっていないと報告する (2.0.0 の手順 S0-6)。runner の例は patch のリリースでも毎回古くなる。
5. **wiki の記録**: team wiki の portal(`/crowi/release/`)が冒頭で「リリースを切るたびに
   **変更点の詳細ページを 1 枚**書き、この表に**一行要約**を足す」と定めている。CI はこれを
   やらないので、**verify がこの 2 つを確認する**(欠けていれば書く。詳細ページと index
   追記は必ず対になる — 片方だけでは portal から辿れない、または表に載らない):

   ```bash
   node .claude/skills/crowi-release/scripts/add-release-index-row.mjs --print-slug <tag>     # 詳細ページの slug (例 2-0-1、rc-3)
   node .claude/skills/crowi-release/scripts/add-release-index-row.mjs --print-section <tag>  # index の節 (例 v2.0.x、v2.1.0-rc)
   crowi -p crowi-team-wiki get /crowi/release/<YYYY>/<MM>/<DD>/<slug>   # 詳細ページ
   crowi -p crowi-team-wiki get /crowi/release/ | grep '<tag>'            # index の行
   ```

   index は 1 枚 (`/crowi/release/`) のまま、系列ごとの節 (`## v2.0.x`、`## v2.1.0-rc`、既存の `## v2.0.0-rc (2026-12-)`) に分かれ、行は該当する節の表の先頭に入る。節が無ければ作られる。

   日付はタグの作成日(`git log -1 --format=%ci <tag>`)を**ローカル時刻で**使う。UTC で
   採ると日付が 1 日ずれることがある。書式は既存ページに合わせる(詳細ページは「前の
   リリースからの変更点」+ 立場ごとの対応要否の表から始める。index は 1 行要約)。

   **index の 1 行 (変更点の列) は 200 文字以内**に収める。表は「自分に関係あるか」を判断して詳細ページへ入るための目次で、説明は詳細ページの仕事である。読者の行動が変わるもの (破壊的変更・再サインイン・セキュリティ) を先に、何が変わるかだけを書き、残りは語を並べる程度に留める。**手順・理由・括弧の補足は書かない** (「古いレプリカを止めてから起動」「Crowi は未使用」などは詳細ページに置く)。依存更新は主なものを 1 つ挙げて「ほか」でまとめる。

   index の行は手で挿入せず、必ず次の script で足す。200 文字を超えると何も書かずに exit 1 になるので、そのときは要約を削ってからやり直す (上限を書いておくだけでは、詳細ページの内容を持ち込んで毎リリース伸びた):

   ```bash
   crowi -p crowi-team-wiki get /crowi/release/ > <scratch>/index.md
   node .claude/skills/crowi-release/scripts/add-release-index-row.mjs \
     --in <scratch>/index.md --out <scratch>/index.new.md \
     --version <tag> --page /crowi/release/<YYYY>/<MM>/<DD>/<slug> \
     --date <YYYY-MM-DD> --summary "<変更点>" \
     --section "$(node .claude/skills/crowi-release/scripts/add-release-index-row.mjs --print-section <tag>)"
   diff <scratch>/index.md <scratch>/index.new.md          # 追加 1 行だけであること (節を作ったときは節の見出し・表の見出し・その 1 行)
   crowi -p crowi-team-wiki update /crowi/release/ --file <scratch>/index.new.md
   ```

   依存パッケージの脆弱性対応を書くときは主語を取り違えない(`crowi-changesets` の
   「依存パッケージの脆弱性対応の書き方」が正本)。詳細ページと index の 1 行の両方に
   効く。

   書くときは CLAUDE.md の wiki 書き込み規約に従う — **本文はファイルに書き、`crowi ...
   --file` で渡し、`crowi get | diff` で一致を確認する**(末尾改行 1 行だけの差は一致と
   みなす)。index への追記は取得 → プログラムで 1 行挿入 → 元との diff が「追加 1 行のみ」
   を確認 → 書き戻し、の順で行い、本文を手で組み直さない。

   この項目がある理由: alpha.17 で index への追記が漏れた。npm / Docker / GitHub Release
   だけを見る verify は、成果物が全部揃っていても記録の欠落を検出できない。
6. 結果を表で報告。**失敗があっても修正・再 publish はしない**(報告 + 対応案の提示まで。
   image の再ビルドは `docker.yml` の workflow_dispatch — 実行は人間の判断)。
   ただし **wiki の記録だけは verify が書いてよい**(read-only の例外)。成果物ではなく
   記録なので、再 publish のような不可逆な操作を伴わないため。
7. **Discord の一言コメントを作る。** 成果物がすべて揃っていたら、報告の最後に `/crowi-release-discord-nits <tag>` を実行し、生成したテキストを報告に添える。CI の告知のスレッドに人が貼るための文面なので、投稿はしない。揃っていない成果物があるときは作らない (告知の前提が崩れているため)。
8. **X への投稿文を作る。** 7 と同じ条件で、英語の本投稿と、そこへ返信 (add post) でつなぐ日本語の投稿の 2 つを作り、報告に添える。投稿はしない (公開の投稿は人が行う)。
   - 英語: 1 行目に `Crowi <tag> is out.`、続けてカテゴリ別の箇条書き (7 と同じ CHANGELOG 由来の事実だけ)、GitHub Release の URL、最後に `#crowi`。
   - 日本語: 1 行目に `Crowi <tag> をリリースしました。`、英語と同じ中身を日本語で書き、最後に `#crowi`。URL は本投稿にあるので付けない。
   - どちらも X の上限 (280。URL は 23、日本語などの全角文字は 2 と数える) に収める。目で数えず、それぞれをファイルに書いて `node .claude/skills/crowi-release/scripts/count-x-chars.mjs <英語> <日本語>` で数え、exit 0 (両方 280 以下) を確かめてから出す。超えたら補足から削って数え直す。報告には数えた値を添える。
   - セキュリティ修正は、何が直ったかと更新の推奨だけを書き、攻撃の手順は書かない。

## 予行 (release-rehearsal.mjs)

2.0.0 を出す前 (S0) と次の minor の stable を出す前 (S) に、必ず通す。今のリリースの状態から段階を判定し、使い捨ての clone の中で次に出すものを通しで流して、各場面の manifest を表で出す。npm は読むだけで、remote を持たず push の先も無いので、何も出ない。

```bash
node scripts/release-rehearsal.mjs --line dev-2.1
```

- 移行の段階 (main が pre mode で `RC_LINE` が空): `stable` (2.0.0) → `patch` → `rc` → `minor` (2.1.0)。定常の段階 (`RC_LINE` が空でなく pre.json が無い): `patch` → `rc` → `minor`。どちらでもなければ exit 2。
- 各場面で、版が今の状態から計算した期待値と一致し、dist-tag・配布の git tag・GitHub Release の印・Docker の tag が表のとおりかを見る (stable と minor は `latest`、rc は `rc` で Release は prerelease・Latest にしない)。
- 後継の線が `KNOWN_LINES` に無いと `minor` で exit 2。先に `.claude/scripts/release-line.sh` の `KNOWN_LINES` に足す。
- 結果は manager からユーザーに見せ、GO を得てから本番に進む。

## 2.0.0 を出す (S0、main で 1 回だけ)

1. 予行 (移行の段階) が全場面で通ることを確かめる。
2. main で `pnpm changeset pre exit` を実行し、**同じ commit で** `release-line.sh` の `RC_LINE` を `dev-2.1` にし、`release.yml` の `on.push.branches` に `dev-2.1` を足す (trigger は `main` と `RC_LINE` だけ。`check-release-line-state.mjs` の G-T が検査する)。同じ commit で、`release.yml` の `Point latest at the published versions` の手順と、`scripts/npm-dist-tags.mjs` の `apply` とそのテスト、`scripts/release-workflows.test.mjs` のその手順のテストを消し、`develop/release-runbook.mdx` (ja / en) の「pre mode の間、`latest` は CI が付け替えます」の Callout を外す (pre mode の外では main が自分で `latest` に出す。`docker.yml` の `npm-dist-tags` job は残す)。stable のリリースノートは、prerelease の間の changeset をそのまま集めると GitHub の Release の本文の上限 (125,000 字) を超え、npm に出た後で run が落ちる (2.0.0 では `@crowi/api` だけで 22 万字だった)。pre mode を抜ける commit で `.changeset/pre/` をすべて消し、利用者に向けた changeset を 1 つ書いて置き換える (出る版は変わらない。個々の変更は CHANGELOG の prerelease の節に残る)。使い捨ての clone で `changeset version` と `aggregate-release-notes.mjs` を流し、版が変わらないことと、パッケージごとの節と集約のノートが上限に収まることを確かめる。push は指示を待つ。
3. release の gate は `mode: exit` を通し、manifest が `2.0.0-rc.N` → `2.0.0` (prerelease の package はすべて stable) を通して Version PR を作る。job summary で `fixed` の組の 6 つ (api・web・api-contract・plugin-api・cli・admin-cli) が `2.0.0` であることを確かめる。
4. Version PR の merge (GO) で publish。npm は `latest`、配布版は `v2.0.0`、GitHub Release は `--latest`、Docker は `2.0.0` と `latest`。
5. verify。wiki は `## v2.0.x` の節を作って行を足す。
6. Docker の image が出たのを確かめてから、site の `:rc` の参照 (`apps/crowi-site/public/compose.yaml`、`install-docker.mdx`・`aws-lightsail.mdx`・`realtime-collab.mdx` の ja / en) をすべて `latest` に替える 1 commit を作り (README の冒頭の RC の注意書きを消し、`SECURITY.md` の Supported versions を stable の案内に書き直す)、`install-docker.mdx` に「`rc` は次の minor の最初の RC が出るまで、最後に出た 2.0 の RC を指す」と書く (`scripts/release-tags.mjs` は stable の公開で `latest` だけを動かす)。image より先にこの commit を push しない (site は main の push で deploy される)。`node scripts/check-site-image-tags.mjs` が通るまで 2.0.0 のリリースを終わったと扱わない。
   同じ 1 commit で、次も確認する。
   - [ ] 辞書 (`apps/crowi-site/src/dictionaries/{ja,en}.json`) の `release.announce` と、`roadmap` の 2.0 の `statusLabel` を stable の文言に替える。
   - [ ] `operations/install-docker.mdx` (ja / en) の冒頭の Callout から RC の告知の文だけを外す。同じ Callout にある更新前のバックアップの案内と、更新手順への導線は残す。23 行目のタグの説明は、`latest` と固定の版のタグ (例は `2.0.0`) の説明に書き直し、本番では版を固定する案内は残す。
   - [ ] `operations/self-hosting.mdx` (ja / en) の `package.json` の例を、公式の `2.0.0` の image の `org.crowi.bundle` ラベルの組み合わせ (すべて stable) に替え、直後の Callout から RC と `npm view … dist-tags` の `rc` の案内を外す。
   - [ ] `develop/release-runbook.mdx` (ja / en) の「compose のタグをその版に固定する」案内を、この手順と同じ `latest` に替える。
   - [ ] 替えた後に、次の grep が何も出さないことを確かめる。

     ```bash
     grep -rnE 'リリース候補|RC 公開中|RC の段階|release candidate|Release candidate|compose は .rc. を使|compose file below uses .rc.|dist-tags|-(rc|alpha|beta)\.[0-9]' apps/crowi-site/src/dictionaries apps/crowi-site/content/docs/ja/operations apps/crowi-site/content/docs/en/operations
     ```
   - [ ] push して Pages のデプロイが終わった後、crowi.wiki の ja / en の LP と install-docker・self-hosting のページを開き、RC の文言が消えていることを確かめる。消えていなければ (Pages のビルドの失敗など)、2.0.0 のリリースは終わっていないと扱う。

## RC の線を有効にする (A、S0 か S の後に 1 回)

その線の checkout で: (1) `git merge origin/main` (pre.json の削除と `fixed` の組のパッケージの stable の版が入る。衝突したら `node scripts/release-line-merge.mjs`。有効化のときだけ pre.json の削除を手で採る) → (2) `pnpm changeset pre enter rc` を実行して commit → (3) `node scripts/check-release-line-state.mjs --branch <線> --rc-line-from origin/main` が通ることを確かめる → (4) push。(1) の後 (2) の前に push すると pre.json が無く G-L1 で、S0-2 の後 (1) の前に push すると版が `2.0.0-rc.N` で G-L2 で止まる (どちらも何も出ない)。

## 線に main を取り込む (C、取り込みのたび)

main に push があるたび、すぐ取り込む。RC の線の Version PR が開いていても待たない (push すると作り直される)。

線の checkout で `git fetch origin` してから `git merge origin/main` (rebase しない)。衝突したら `node scripts/release-line-merge.mjs` で解く (pre.json・消費済みの changeset・package.json の `version`・CHANGELOG だけを決まった規則で解き、残りは `unresolved` として一覧にする。推測では解かない)。`node scripts/check-release-line-state.mjs --branch <線> --rc-line-from origin/main` が通ってから commit する。RC の線でない線 (`dev-2.2` が `dev-2.1` を取り込むなど) は `changeset version` を走らせないので、リリースの状態は衝突しない。

## 次の minor を出す (S、2.1.0 を例に)

1. 後継の線 (`dev-2.2`) が `KNOWN_LINES` にあることと、予行 (定常の段階) が通ることを確かめる。
2. `dev-2.1` で C を行って push し、CI が通るのを待つ。最後の RC を出すなら、その後で作り直された Version PR を merge する。出さないなら閉じる (push のたびに作り直されるので、最後の push の後に閉じる)。
3. main の checkout で `git merge-base --is-ancestor origin/main origin/dev-2.1` が真であることを確かめ (偽なら main が動いたので 2 に戻る)、`git merge --no-ff origin/dev-2.1`。
4. 続けて `pnpm changeset pre exit` を実行し、`RC_LINE` を `dev-2.2` に、`release.yml` の trigger の `dev-2.1` を `dev-2.2` に替えて、すべてを 1 つの commit にする。S0-2 と同じく `.changeset/pre/` を利用者に向けた changeset 1 つに置き換える (理由と確かめ方は S0-2)。push は指示を待つ。
5. manifest が `2.1.0-rc.N` → `2.1.0` を通して Version PR を作り、merge (GO) で `latest` に出る (配布版 `v2.1.0`、Docker は `2.1.0` と `latest`)。リリースノートの前回は最新の `v2.0.x`、節は `## 2.1.0` だけ。
6. 2.0.x はここで終わる (最新の minor だけを支える。保守ブランチは持たない)。`dev-2.2` で A を行う。

## 失敗したときの戻し方

外に出たものは場面で違う。**戻す操作はすべて外向きなので、ユーザーの指示を待つ。**

| どこまで進んだか | 外に出たもの | 戻し方 |
|---|---|---|
| gate か manifest が落ちた | 何も出ていない | 違反の規則 id に従って状態を直し (pre.json・版・changeset の bump)、push し直す |
| Version PR の版が想定と違う | Version PR だけ | merge しない。changeset を直して push すると作り直される。不要なら閉じる |
| Version PR を merge したが manifest が落ちた | merge の commit だけ (npm には何も出ていない) | 状態を直す commit を足して push し直す。手元で `release-manifest.mjs --kind ... --rc-line-from origin/main` を通す |
| npm の publish が途中で落ちた | 成功した package の npm の版・dist-tag・git tag・GitHub Release。配布の tag・集約の Release・Docker は出ていない | workflow を再実行する (出た版を除いて残りが出て、後続も走る)。出た package の git tag `<name>@<version>` が origin にあるか `git ls-remote --tags origin` で確かめ、無ければ API で作る。**先の試行で出た package の dist-tag は手で確かめる** (再実行の record と Docker の `npm-dist-tags` job は再実行で出た package しか見ないので、先に出た package の `latest` が古いままでも緑になる)。`npm view <name> dist-tags --json` でverify の手順 2 に書いた種類ごとの期待と照らし、違えば `npm dist-tag add` で直す |
| dist-tag が想定と違う (`latest` が RC を指した) | npm の dist-tag | `npm dist-tag add <name>@<正しい版> latest` (と `rc`) で付け直す。権限が無ければ権限のある人が行う |
| npm は全部通ったが GitHub Release の作成で run が落ちた | npm の版と dist-tag、package の git tag。配布の tag・集約の Release・Docker は出ていない | 再実行しても publish-plan が空で後続は走らない。手で続ける: (1) `node scripts/compute-dist-version.mjs` の配布版で配布の git tag を API で作る (2) `node scripts/aggregate-release-notes.mjs --dist-version <版>` でノートを作り `gh release create` (prerelease は `--prerelease --latest=false`) (3) `docker.yml` を `workflow_dispatch` (`version=v<配布版>`) で実行 (4) 欠けた package の git tag と GitHub Release (5) dist-tag を手で確かめる。`dist-version` の artifact が出ていないので Docker の `npm-dist-tags` job も走っていない。今回出た各 package を `npm view <name> dist-tags --json` でverify の手順 2 に書いた種類ごとの期待と照らし、違えば `npm dist-tag add` で直す |
| 出してはいけない版が出た (major の RC、線からの stable など) | npm の版 | 同じ番号は二度と使えない。`npm deprecate <name>@<版> "<理由>"` を付け、dist-tag を正しい版に戻す。次の版はその番号を飛ばして進める |
| git tag が誤り | git tag | 外の利用者が見る前なら `git push origin :refs/tags/<tag>` で消す。見られた後は消さず、GitHub Release の本文に誤りを書く |
| GitHub Release の印が誤り | GitHub Release | `gh release edit <tag> --prerelease --latest=false` (または `--latest`) |
| Docker の移動 tag が誤った image を指した | `latest`・`rc` | `docker.yml` を `workflow_dispatch` で、その種類で最新の配布版について実行する (最新でない版の建て直しは移動 tag を動かさない)。手元から建て直すなら先に main を pull する。固定の版の tag は消さない |
| Discord に誤った告知が出た | 投稿 | 訂正を手で投稿する |

## 鉄則

- **merge / tag / push / publish はすべてユーザーの明示承認後**(pre-flight は提示で止まる)
- **stable は main からだけ出す。** RC の線は `RC_LINE` の 1 本だけ (pre tag は `rc` 固定)。線から `latest` は出ない
- **S0 と S の前に予行 (`release-rehearsal.mjs`) を通す。**
- **Release の手動実行 (`workflow_dispatch`) は main と RC の線だけ。** 古い `release.yml` を持つブランチで手で走らせると gate も manifest も無い手順で publish が走りうる
- verify は**成果物に対して** read-only(docker pull/run はローカルのみ・`--rm` 付き)。
  例外は wiki の記録(手順 5)だけ — 成果物ではなく記録で、不可逆な操作を伴わないため
  verify が書いてよい
- 失敗成果物の修正・再 publish を自動でしない
- レビュー的な指摘が出たら fix or drop(退避先は存在しない — 全 skill 共通方針)
- **prod build スモーク(`/crowi-qa main --prod-build`)は既定で実行**。省略するのは
  人間が明示的にスキップを指示した場合のみで、その旨を Go/No-Go 材料に記録する
  (黙って省略しない)

## 手動フォールバック(CI が壊れて手動 publish に戻るとき)

通常運用では CI が publish → tag → image → 告知まで行う(冒頭の境界表)。この節は CI が
使えないときだけの経路。**運用の正本は
`apps/crowi-site/content/docs/{ja,en}/develop/release-runbook.mdx`** で、外部設定・
dist-tag・channel 切替はそちらが持つ。

手順は CI がやっていることを手で行う:

1. `pnpm changeset version`(pre mode 中ならそのまま)で version bump + CHANGELOG を
   最終 commit として積む
2. リリースブランチを push → main への PR を 1 本作って merge。**tag は出荷された
   コードが乗る main のコミットを指すべき**で、かつ main への直 push は避けるため、
   この順序を崩さない
3. merge 後の main に `git tag v<dist-version>` → push。`<dist-version>` は
   `node scripts/compute-dist-version.mjs` の算出値(npm のパッケージ版とは別カウンタ)
4. `pnpm changeset publish` で npm へ
5. Docker image を `scripts/release-tags.mjs` の tag 規則どおり multi-arch で build + push

**手動に落ちた瞬間、CI が吸収していた罠が戻ってくる**(CI 経路では解消済みに見えるが、
解消しているのは「CI がやっている間」だけ):

- **npm の OIDC Trusted Publishing は CI でしか効かない。** 手動 publish には token か
  2FA の対話が要る
- **macOS の buildx は default builder のままだと multi-arch を push できない。**
  `docker buildx create --use` で builder を作ってから push する
- **新規パッケージの初回だけは Trusted Publisher を設定できない**(npm 上に存在しない
  名前には登録不可)。1 回手で publish してから登録する — 詳細は runbook が正本
