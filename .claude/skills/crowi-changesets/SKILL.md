---
name: crowi-changesets
description: >-
  changeset を追加するかどうかの判断基準・bump level (patch/minor/major) の選び方・
  対象パッケージの選び方・コマンド。feature や fix を commit する直前、
  「これ changeset いる?」と迷ったとき、リリースノートに載る文面を書くときに読む。
  キーワード: changeset, リリースノート, changelog, bump, patch, minor, major,
  pnpm changeset add, リリース準備
---

# Crowi changesets (release notes accumulation)

`@changesets/cli` is set up (Phase 9). Throughout v2 development, accumulate a `.changeset/*.md` per release-worthy change with `pnpm changeset add`, so the release notes for 2.0.0-alpha1 / stable are generated automatically from the past changes.

Write changeset bodies in English too (like commit messages, they go straight into the release notes), even when the working conversation is in Japanese.

When to add — one changeset per "unit of user value":
- ✅ Feature / bug fix / breaking change → one changeset.
- ✅ One feature split across several commits is still one changeset if it's a single thing from the user's point of view (do not add a changeset per small in-progress commit).
- ❌ Internal refactor / cleanup / lint fix / format / build infra / tests only → no changeset (no user-visible change).
- ❌ CLAUDE.md / `.claude/` updates → no changeset.
- ❌ Per-phase commits of `feature-monorepo-packages-restructure` → covered as a whole by one changeset (`.changeset/initial-release.md`).

Rule of thumb: "is it worth writing in the next changelog?" Add when `feat:` / `fix:` changes user behavior; skip when it is only `refactor:` / `chore:` / `test:` / `docs:`.

Choosing the bump level:
- `patch` — bug fix, an internal optimization that becomes observable, dependency bump (semver-safe).
- `minor` — new feature, new endpoint, backward-compatible config addition.
- `major` — breaking change (API removal, endpoint contract change, newly-required config).

From 2.0.0 stable on, the product version (`@crowi/api` / `@crowi/web` / `@crowi/api-contract` / `@crowi/plugin-api` / `@crowi/cli` / `@crowi/admin-cli`, bumped together by the `fixed` group, so the plugin SDK and both commands always carry Crowi's version) follows the published roadmap instead of the rule above:
- `minor` is reserved for the one big feature a roadmap minor is named after (2.1 = MCP over OAuth, 2.2 = Discord sign-in and role sync, 2.3 = iOS app, 2.4 = TOTP and passkeys, 2.5 = customized feeds; the list grows with the roadmap). Only the changeset that completes that feature uses `minor`.
- Every other change to these six packages uses `patch`, including small new features, new endpoints and new extension points in `@crowi/plugin-api` that ship between roadmap minors. A `minor` here would bump the product to the next roadmap number before its feature exists.
- Packages outside the `fixed` group (the plugins other than `@crowi/plugin-api`, `@crowi/runner`, `@crowi/collab`) keep plain semver.
- **Where a changeset is written decides what it can say.** On `main` after 2.0.0 every release is a patch release of the 2.0.x line, so a changeset whose bump is not `patch` (a `minor` for the `fixed` group, say) stops the release before it opens a Version PR (`scripts/release-manifest.mjs`, rule M-V2). A feature is written on the RC line (`RC_LINE` in `.claude/scripts/release-line.sh`, `dev-2.1` first) as `minor` for the `fixed` group: the first Version PR of the line plans `2.1.0-rc.0` from it, and a lone `patch` on a freshly activated line would plan `2.0.1-rc.0` and be stopped (M-V1).
- **Never write `major` for the `fixed` group on an RC line.** It would plan `3.0.0-rc.0`; the guard stops it (G-L3, in `scripts/check-release-line-state.mjs`). A plugin may use `major` by plain semver.
- **A changeset written on the line stays on the line** and ships at the next minor's stable release, which is released from main after the line is merged in. Fixes still go to main first and reach the line by merging main in.
- A stable release is tagged with the product version (`v2.0.1`, same tag on the GitHub Release and the Docker images), and every release that publishes anything needs a new one. So once out of pre mode, a changeset that bumps any published package or any package bundled in the image (`@crowi/plugin-*` other than `@crowi/plugin-api`, `@crowi/runner`, `@crowi/collab`) also lists `'@crowi/api': patch`; the `fixed` group bumps the rest of the group with it. Those packages still pick their own bump level by plain semver. `scripts/check-changeset-product-bump.mjs` enforces this in the pre-commit and pre-push hooks, in CI on pull requests and in the release workflow. In pre mode (`.changeset/pre.json` with `mode: "pre"`) the package alone is enough.

Choosing the target package:
- Changed API behavior → `@crowi/api`.
- Changed Web UI → `@crowi/web` (private, so it is never published, but a CHANGELOG.md is still generated).
- Changed an API contract → `@crowi/api-contract` (linked group, so api / web bump together).
- Extended the plugin SDK → `@crowi/plugin-api` + the affected individual plugins.
- Updated a single plugin → that plugin (plus `@crowi/api: patch` once stable, see above).

Commands:
```bash
pnpm changeset add        # interactively pick package + bump level + summary
pnpm changeset status     # list accumulated, unreleased changesets
```

Add one file just before merging to main (or within the PR). The initial `.changeset/initial-release.md` is a sentinel covering the whole restructure, placed when `feature-monorepo-packages-restructure` completed — do not delete it.

なお changeset の summary は hard-wrap しない (1 段落 1 行)。GitHub Release / Version PR が GFM でレンダリングするため、改行が `<br>` になって読みにくくなる。commit message は従来どおり折る。

## 依存パッケージの脆弱性対応の書き方

主語を取り違えない。**Crowi に脆弱性があったのか、依存パッケージにあったのか**を書き分ける。「脆弱性 N 件を解消」と書くと Crowi 自体に N 件あったように読める。

- 依存の更新なら: 「脆弱性が報告されていた依存パッケージを更新」
- そのうち Crowi が実際に通る経路にあるものは、そう書く: 「Next.js の未認証 RCE は画像最適化 API 経由で Crowi が通る経路にあり、16.3.3 で解消」

「Crowi の脆弱性ではない」と言い切るのも同じくらい不正確で、依存の脆弱性が到達可能なら Crowi の脆弱性として効く。到達可能かどうかを書く。分からなければ断定せず、更新した事実だけを書く。

**弁明を足して長くしない。**正しい主語で 1 文書けば足りる。この規則は changeset だけでなく、そこから流れる先 (CHANGELOG / GitHub Release / team wiki のリリースページ / Discord 告知) すべてに効く。
