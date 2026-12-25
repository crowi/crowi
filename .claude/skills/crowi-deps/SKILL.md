---
name: crowi-deps
description: |
  Crowi の security 依存(GitHub Dependabot alerts)を本質的に対応する skill。
  新しい Dependabot alert が出たら crowi-orchestrate の D 系統が確認を挟まずに起動する。
  Dependabot の PR (GitHub Actions の更新など) が届いたときも同じで、merge せずに main で同じ更新をして PR を閉じる。
  「最近 dependency 見てないな」というとき単発 (`/crowi-deps`) で手起動してもよい。
  alert 取得 → direct/transitive 分類 → 根本対応(direct は version bump、
  transitive は親 bump、親が上げられないときだけ per-major override、major upgrade
  待ちは報告のみ)→ pnpm install + lint/type-check/test で検証 → commit → push
  (セッションが main の push を任されているとき)。判断が要る alert は直さずに報告する。
  キーワード: dependency, dependabot, security, vulnerability, CVE, GHSA, bump,
  override, undici, nodemailer, npm audit, 脆弱性, 依存更新, セキュリティ
---

# Crowi Deps (security 依存の本質的対応)

GitHub Dependabot の open security alert を **根本原因で潰す** skill。crowi-orchestrate
の D 系統が「新規 advisory の検知 + 報告」だけを担うのに対し、この skill は **実際に
直す**(version bump / parent bump / override / major 待ちの報告)+ **検証** + **commit** まで。

起動の経路は 2 つ: crowi-orchestrate の D 系統が新しい alert か Dependabot の PR を見つけたときに確認を挟まずに起動する (sotarok の決定)。「最近 dependency 見てないな」というとき user が `/crowi-deps` を打ってもよい。どちらの経路でも、下の「自動で進めず判断を仰ぐもの」に当たる alert だけは直さずに止まる。

## 自動で進めず判断を仰ぐもの

次のどれかに当たる alert は、直さずに報告して user の判断を待つ。報告は 1 件ごとに、何を決めるか・今どうなっているか・推奨とその理由を 1 行ずつ書く。同じ実行の中のほかの alert は止めずに直す。

1. **major の更新が要る**: patched 版に届くのに、宣言している依存か、その alert を引き込んでいる親の major を上げる必要がある (Next.js・React・mongoose・eslint・jest など)。major の更新は API の変更への追随を伴う設計の判断で、着手が決まったら spec を切る。
2. **patched 版が無い** (`first_patched` が none): 依存を替えるか、影響が無いとして dismiss するかの判断が要る。
3. **製品のコードの変更が要る**: bump の後にゲート (lint・type-check・test) を通すのに、`package.json`・`pnpm-lock.yaml`・`pnpm.overrides`・changeset の外 (`packages/*/src` などのコード) を直す必要がある。テストの直し方が自明でない場合も含む。
4. **alert を dismiss する**: 実際には影響しないと判断して閉じるのは GitHub に残る外向きの操作なので、理由を添えて user に頼む。
5. **Node 本体・Docker のベース image・CI の runner の更新が要る**: npm の依存の外で、配布物の実行環境が変わる。

当たらないもの (patch・minor の範囲での bump、lockfile だけの更新、per-major の override の追加と棚卸し、公開パッケージの patch の changeset) は、確認を挟まずに最後まで進める。

## 鉄則

- **bump を最優先・override は最終手段**。direct dep は宣言版を上げる。transitive は
  親を上げて patched 版を引けるなら親を bump(= version up)。**親が上げられない
  genuinely transitive のときだけ** `pnpm.overrides` で patched に固定する(override は
  ad-hoc ではなく「直接 bump 経路が無い transitive」専用の正規手段。理由を残す)。
- **場当たり的でなく本質的**に。advisory / changelog を読み、なぜその版で直るかを
  確認してから上げる。
- **「自動で進めず判断を仰ぐもの」に当たるものは強行しない**。major upgrade を要するものは**報告に残すだけ**にして、
  着手が決まったら `.feature-state/specs/` に spec を切る(退避先のファイルは無い —
  残件は `pnpm outdated` と Dependabot がいつでも再導出する)。high/critical が
  major 待ちで滞留するなら ping。
- **push はセッションの main の push の扱いに従う**。CLAUDE.md の main-direct の規則どおり、そのセッションで main の push を任されていれば、ゲートを通した commit を `git push origin HEAD:main` で送り、CI を見張る。任されていなければ commit までにして、push の依頼を 1 回だけ書く。
- **検証して通してから commit**(lint errors=0 / type-check / 影響パッケージの test)。

## Dependabot の PR

Dependabot の PR (GitHub Actions の更新が毎週届く) は **merge しない**。バージョンの指定だけを変える PR なので、入力の名前や前提の変更に追随できず、workflow が壊れることがある。同じ更新を main で行って push し、PR は閉じる (sotarok の決定。1 件ごとに確かめない)。

1. `gh pr list --author app/dependabot --state open` で open の PR をすべて挙げる (前に見送ったものもここで拾う。通知は 1 件につき 1 回だけ)。`gh pr view <n>` と `gh pr diff <n>` で、何をどのバージョンへ上げるかを読む。PR のブランチは checkout しない。
2. 更新先を上流で確かめる。commit で固定している action は、その SHA が上流のリリースの tag の指す commit と一致することを見る (`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`)。
3. 今のバージョンからの差分を読む (`gh api repos/<owner>/<repo>/compare/<old>...<new>` とリリースノート。`behind_by` が 0 でなければ、逆向きの比較も読む)。見るのは、`action.yml` の入力と出力、必要な権限、前提とするツールのバージョン、使っている機能の挙動。workflow のその action の近くに「動かす前に読むもの」がコメントで書いてあれば、それも読む。
4. main で更新し、必要な追随を同じ commit に入れる (入力の名前、対になる npm パッケージ、固定した SHA を引用しているコメントとテスト)。PR の diff にあるファイルに加えて、同じ action を使う箇所を `git grep -n "uses: <action>"` で探して全部そろえる。
5. `pnpm test:scripts` と lint を通す。レビューと commit は CLAUDE.md の「main-direct commit strategy」に従う (リリースと Docker の workflow は、出荷物に関わる変更として扱う)。commit message に PR の番号を書く。
6. push し、CI を見張る。CI で動かない workflow (publish のときだけ通る手順など) を変えたときは、次のリリースまで確かめられないことを報告に書く。
7. CI が通ったら、入れた commit を書いて PR を閉じる: `gh pr close <n> --comment "Applied on main in <sha>."`。CI が落ちたら PR は開けたまま、main を直すか戻す。Dependabot が先に自分で閉じていれば何もしない。

次に当たるときだけ、更新せずに報告して user の判断を待つ (PR は開けたまま): secret・GitHub App・リポジトリの設定の変更が要る、公開されるもの (版・dist-tag・image の中身・対応する Node) が変わる、上流の tag と SHA が一致しない。major の更新でも、workflow の追随だけで済むなら進める。

npm の PR が届いたときは、PR の diff にある依存・更新先・パッケージをそのまま対象にし (security alert が無い更新もある)、下の手順 2〜5 で直して、上の 6〜7 で閉じる。

## 手順

### 0. 既存 override の棚卸し(bump で不要になった override を剥がす)

`pnpm.overrides` は追加され続ける一方で、後から親パッケージ自身が自然に patched 版を
引くようになっても自動では外れない(override が残り続けると、なぜ入れたか分からない
エントリが積み重なる)。**新規 alert の処理を始める前に**、root `package.json` の
`pnpm.overrides` に列挙された各エントリ(`"<pkg>@<range>": "<version>"`)が今も
必要か、1 件ずつ機械的に確認する:

**判定基準は 1 つだけ**: そのエントリを外したとき、**キーの範囲 (`<pkg>@<range>` の `<range>`) を満たす版が実際に解決されるか**。キーの範囲は advisory の脆弱範囲そのものなので、この問いがそのまま「この override はまだ効いているか」と一致する。

```bash
# 各エントリについて 1 件ずつ:
# 1. そのエントリだけ一時的に削除(他のエントリは触らない)
# 2. pnpm install
# 3. lockfile の解決版を読み、キーの範囲を満たす版が現れたか semver で判定
#    — 現れた   → STILL-NEEDED (この override が押さえている。元に戻す)
#    — 現れない → REMOVABLE 候補(ただし下記の限界を読むこと)
```

**「pin 以上か」で判定しない。** major スコープの override (`brace-expansion@2` など) は自分の major しか支配しないので、pin との単純な大小比較は無関係な major を巻き込んで誤判定する。必ずキーの範囲に対する semver 判定にする。

#### 実装上の落とし穴 3 つ(いずれも実際に踏んだ)

1. **lockfile の `overrides:` セクションを解決版として拾わない。** `brace-expansion@1: 1.1.18` のような行も `<pkg>@<x>:` の形にマッチするため、`1` をバージョンとして誤読する。**`packages:` セクション以降だけ**を対象にする。
2. **`pnpm why` の出力をテキストで解析しない。** 先頭行が `<pkg>@<version>` で、階層は罫線で表現される。書式に依存した正規表現は壊れやすい。lockfile を直接読むほうが安定する。
3. **pnpm のキーには peer 情報が付く。** `@hono/node-server@2.0.11(hono@4.13.0)` のような形になるので、`(...)` を落としてから semver に渡す。

#### `REMOVABLE` の限界(機械的に削除しない)

`REMOVABLE` が示すのは「**脆弱範囲を要求する利用者が居ない**」ことだけで、「override 無しでも patched 版に解決され*続ける*」ことは保証しない。lockfile が既に patched 版を記録していると、override を外しても慣性でその版が残るためである。

したがって **同じ実行の中で自分が追加した override は、必ず `REMOVABLE` に見える**。それは「不要」ではなく「その override が版を動かした当事者」である証拠なので、消してはならない。判定を鵜呑みにせず、**その override がいつ・なぜ入ったか**と突き合わせる:

- **外してよい**: 後から別経路で解決版が上がって用済みになったもの(例: catalog の bump で `typescript-eslint` が override 無しでも patched に到達した)
- **外してはいけない**: 今まさにその override が版を押さえているもの(`pnpm update -r` で動かなかった transitive がこれに当たる)

- **1 エントリずつ確認する**(まとめて全部外して確認すると、どれが不要でどれが必須か
  切り分けられない)。
- 不要と確定したものは削除し、commit メッセージに「override `<pkg>` を削除(理由)」と
  1 行残す。削除後は **lint / type-check / 影響パッケージの test** まで通す
  (override の削除は依存ツリーを動かすため、追加と同じ検証が要る)。
- 全件確認しても不要なものが無ければ「棚卸し: 変更なし(全 override 継続要)」と
  報告するだけでよい(commit 不要)。
- この棚卸しは新規 alert が 0 件のときも独立して価値がある(`/crowi-deps` を alert
  無しで単発起動しても棚卸しだけは走らせてよい)。
- 判定が信用できないときは **1 件も削除しない**。誤った根拠で override を外すと脆弱性を
  静かに戻すので、「cruft が残る」より「誤って外す」ほうが悪い。

### 1. 取得

```bash
gh api repos/crowi/crowi/dependabot/alerts --paginate -X GET -f state=open \
  --jq '.[] | "\(.number)\t\(.security_advisory.severity)\t\(.dependency.package.name)\t\(.dependency.scope)\tpatched:\(.security_vulnerability.first_patched_version.identifier // "none")"' \
  | sort -t$'\t' -k3,3 -k2,2
```

`gh` が無い / 未認証なら skip(「gh 未認証で skip」とだけ報告)。

### 2. 分類(package ごと)

- **direct か transitive か**: `grep -rlE '"<pkg>"' packages/*/package.json apps/*/package.json package.json`(見つかれば direct、その package と dep/devDep の別も見る)。
- **transitive の親 + 引いている版**: `pnpm why -r <pkg>`。
- **patched 版**: alert の `first_patched_version`。
- severity / scope(runtime / development)。

### 3. 対応の選択(本質的な順)

| ケース | 対応 |
| --- | --- |
| **direct dep + patch あり** | 宣言している package.json の版を patched 以上へ bump |
| **transitive・親を上げれば patched を引ける** | **親 dep を bump**(version up) |
| **transitive・親が上げられない** | `pnpm.overrides` で **per-major** に patched 固定。理由を commit に残す |
| **patched が major upgrade を要する**(例: eslint 8→9 chain の js-yaml、mongoose 8→9 chain の ip-address) | **報告に残すだけ**(強行しない)。着手するなら spec を切る |

> **override の書き方**: root `package.json` の `pnpm.overrides`(または
> `pnpm-workspace.yaml`)に、既存パターン(例 `"postcss@<8.5.13": "8.5.15"`)へ合わせ
> **per-major** で書く。素の `"undici": ...` は別 major の利用者を壊すので避け、
> `"undici@6": "^6.27.0"` / `"undici@7": "^7.28.0"` のように major ごとに固定する。

### 4. 検証

`pnpm install`(lockfile 更新)後:

- `pnpm lint`(errors=0 必須)
- 影響パッケージの `pnpm --filter <pkg> type-check`
- 影響パッケージに **test があれば** その test(`pnpm --filter <pkg> test`、api は flaky 回避で単独実行)。**無ければ** build + type-check で API 互換を確認し、可能なら最小 test を足して以後の bump を守る(特に **major bump** は実 runtime を 1 経路通すと安心。例: nodemailer なら `createTransport({ jsonTransport: true })` + `sendMail`)。
- 公開パッケージの bump は changeset を追加(patch/minor/major は内容で判断)。文面の主語は `crowi-changesets` の「依存パッケージの脆弱性対応の書き方」に従う — 依存の脆弱性を Crowi の脆弱性として書かない。

### 5. commit と push

- `fix(deps): bump <pkg> to <ver> (#<alert> / GHSA-xxxx)` など。本文に「なぜこの版で
  直るか」「override にした理由」を残す。
- major upgrade 待ちの未対応分は報告に 1 行残すだけにする (退避先は無い —
  `pnpm outdated` がいつでも再導出する)。
- push は鉄則の「push はセッションの main の push の扱いに従う」のとおり。lockfile の変更は crowi-orchestrate の G 系統の `MAIN_INFRA_CHANGED` を出すが、セキュリティの bump だけなら worktree の role への連絡は要らない (次に main を取り込むときに入る)。dev-2.1 は dev-2-1 に、次の取り込みで入れるよう agmsg で 1 行伝える。

## 出力

直した alert(番号 + package + 版)/ override にしたもの(+理由)/ major 待ち(+ブロッカー)
/ 残件を、簡潔に表で。全件対応済み or 全件 major 待ちならその旨一言。

## crowi-orchestrate との関係

- **D 系統 = watcher**: 新規 alert の検知 + `knownDependabotAlerts` のメンテ + この skill の起動。
- **この skill = fixer**: 実際に直す。D が「新規あり」を出したら、確認を挟まずにこの skill を実行する (判断を仰ぐものだけ止まる)。**fix のロジックはこの skill に一本化**する。
