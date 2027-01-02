# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Crowi is a Markdown-based Wiki application for team knowledge sharing. The
codebase is mid-migration from a legacy Express + Swig + jQuery monolith to a
modern Hono API plus a Next.js 16 (App Router) frontend.

**Current Status (Crowi 2.0)**: Turborepo monorepo with two apps and one
shared contract package. Most core wiki features (page CRUD / list / portal /
revisions / bookmarks / likes / seen-by / comments / watch / trash / backlinks
/ notifications / user pages / page history) have been migrated to the new
stack. Admin section is in progress (foundations + crypto migration UI +
security settings landed). In-flight work is whatever sits in
`.feature-state/specs/`; what has landed is in the git history.

## Monorepo Structure

`ls packages/` and `tree -L 2 packages/api/src` give the layout. Highlights
worth knowing without reading code:

- `packages/api/src/hono/` — the Hono app: `handlers/` (endpoint handlers; `handlers/admin/` for admin), `middleware/`, `app.ts`
- `packages/api/src/crowi/index.ts` — boot sequence (encryption → DB → config → plugins → server)
- Plugin resolution: `@crowi/runner` reads `crowi.config.json` + uses
  `createRequire(<projectDir>/package.json)` to load plugin npm packages from
  the runner's `node_modules/`. Operators add a plugin by declaring it in
  their runner's deps + listing in `crowi.config.json:plugins`; the api never
  needs to be rebuilt. Dev path: `projectDir` = `apps/crowi-runner` (the
  monorepo's reference runner project `@crowi/runner-app`, which owns
  `@crowi/api` + the full plugin set + `crowi.config.json`); the api `dev`
  script `cd`s there before `tsx watch`, so dev resolves plugins exactly the
  way prod does. The full Docker image (`packages/api/Dockerfile`) is built by
  `pnpm deploy --filter=@crowi/runner-app`. `@crowi/api` itself is plugin-free
  (SDK `@crowi/plugin-api` + core only). `.npmrc` still hoists `@crowi/plugin-*`
  to the repo root for now.

## Development Commands

Scripts live in root + per-package `package.json`. `pnpm <script>` filters with
`turbo` automatically. Non-obvious points:

- **Dev**: `docker compose up -d` for infra (mongo/redis/es/mailpit) →
  `pnpm dev` for api+web+plugins. `pnpm dev:api` / `pnpm dev:web` for one side.
  `pnpm dev` builds every workspace lib/plugin **once** up front (turbo-cached),
  then keeps only `@crowi/api` (tsx), `@crowi/web` (next) and `@crowi/api-contract`
  under a persistent watch — the latter JS-only, since its `.d.ts` rollup worker
  alone holds several GiB resident. Editing a lib/plugin? Add it back to the live
  watch with `pnpm dev --watch <pkg>` (repeatable; `plugin-slack` or
  `@crowi/plugin-slack`). `pnpm dev --watch @crowi/api-contract` also restores
  live `.d.ts` regeneration for contract edits.
- **Test infra**: `docker compose up -d` also starts `crowi-test-mongodb` (port
  27018, tmpfs data dir), a MongoDB dedicated to `@crowi/api`'s jest suite and
  kept independent from the always-on dev `mongodb` (27017) — a full parallel
  run's per-file create-db/autoIndex/dropDatabase churn no longer competes
  with dev data for the same disk path. tmpfs means it is fully disposable:
  a restart or `docker compose down` loses all data with no consequence
  (tests only ever write per-file scratch databases their own teardown
  already drops). `packages/api/src/test/global-setup.js` probes 27018 first
  (with a load-tolerant timeout and one retry), then falls back to the dev
  `mongodb` (27017). When neither is reachable it throws, naming the probed
  candidates and the ways out: start the test MongoDB on 27018, point
  `TEST_MONGO_URI` / `MONGO_URI` at a reachable server, or set
  `CROWI_TEST_ALLOW_MEMORY_MONGO=1` to opt in to a per-file
  `mongodb-memory-server` (spawns a local `mongod` per test file, so it is
  never adopted implicitly). `@crowi/collab` and `@crowi/plugin-search-mongo`
  use the same rule.
- **e2e runs one at a time per machine**: every worktree's e2e uses the same
  ports (4290 / 4291) and database (`crowi_e2e`), and Playwright reuses a
  server already listening there, so two runs at once test against each
  other. `pnpm e2e` (and `e2e:model` / `:headed` / `:debug` / `:prod`) waits
  for a machine-wide lock (`packages/e2e/scripts/with-e2e-lock.sh`); a lock
  whose process is gone is removed automatically. CI skips the lock.
- **Targeted run**: `pnpm --filter @crowi/api <script>` to run a script in
  one package only.
- **Lint must be errors=0** (warnings tolerated). pre-push lefthook enforces.
- **Format**: Biome auto-runs on staged files (lefthook pre-commit). `pnpm
  format` only when bypassing hooks.
- **Why `next dev` no longer writes `AGENTS.md` + `CLAUDE.md`**: it writes them
  into the Next app's directory whenever it detects an AI coding agent in the
  environment, and re-creates them every start, so they kept reappearing as
  untracked files in main and in every worktree. The detector only ever answers
  "yes". `packages/web/next.config.ts` turns the writing off at the source with
  Next's `agentRules: false`. `apps/crowi-site` sets no such option, so its
  `dev` script still starts with `env -u …` to unset the variables the detector
  reads — do not drop that prefix, the files come straight back.
  `packages/e2e`'s `start:web` carries the same prefix, now redundant since it
  starts the web app, which the config option already covers. A second writer,
  `experimental.agentUpgrade` (upgrade reminders in `AGENTS.md`), runs whether or
  not an agent is detected, so both `next.config.ts` files set it to `false`.
- **Why `packages/e2e`'s `start:web` sets `WATCHPACK_POLLING=true`**: macOS
  shares one small FSEvents stream pool (~320) across the whole machine, and
  when it is exhausted libuv reports `EMFILE: too many open files, watch` to
  every `fs.watch` in the loop — even to a process holding a handful of
  descriptors, so raising `ulimit` does nothing. Next watches its `distDir`
  through Watchpack, reads that error as "the directory was deleted", and
  restarts itself, forever: the e2e run then dies on Playwright's 120s
  `webServer` timeout instead of on anything to do with the tests. Polling
  sidesteps the pool. Measured with fault injection: 63 restarts and no
  response without it, one clean `Ready` and HTTP 200 with it.
- **api-contract**: edit contracts/schemas → `pnpm --filter @crowi/api-contract
  build` to regenerate dts before api/web consumers pick them up (turbo `^build`
  handles this in `dev` / `build` / `test`).
- **OpenAPI artifacts (run before committing any API change)**: after editing contracts/schemas or routes, run `pnpm check:openapi`. It regenerates `packages/api-contract/openapi.{json,yaml}` and `src/generated/openapi.ts` from the contracts and fails if the committed copies drifted, leaving the regenerated files in the working tree — `git add` them into the same commit. The pre-push hook runs this too (scoped to `packages/api-contract/**`), so a stale spec blocks the push.
- **Realtime collab dev**: `pnpm dev` is enough — `@crowi/collab` is attached
  as a library inside the api process (RFC-0003 §"Implementation notes"), so
  there is no separate collab process / port to manage. To smoke-test collab
  locally, run `/crowi-qa <target> --charters 2` (the 2-window collab charter —
  see `.claude/skills/crowi-qa/SKILL.md` §2 for the charter table and §11 for
  the 2-window isolation constraint) instead of driving the browser by hand.

## Architecture Overview

### API server (`packages/api`)
- **Routing** (all Hono, mounted under `/api`):
  - Public routes (no auth)
  - Authenticated routes under `createJwtAuth(crowi)` (most page / user / comment / etc. endpoints)
  - Admin routes under `createJwtAdminRequired(crowi)` (= JWT + `user.admin === true`)
- **Auth**: JWT (access + refresh tokens). `req.user` is augmented to `UserDocument` via `packages/api/src/types/express.ts`.
- **Sensitive Config encryption**: `packages/api/src/util/crypto.ts` provides AES-256-GCM `encrypt` / `decrypt` / `isEncrypted`. Sensitive keys are registered in `models/config-sensitive.ts`: a static set for the few that remain in core config (OAuth secrets, Slack token) plus a runtime set that each plugin's `@sensitive` config fields (storage / mail credentials etc.) register at boot. They are auto-encrypted by `Config.updateByParams` / decrypted by `Config.loadAllConfig` when `CROWI_ENCRYPTION_KEY` is set. Legacy plaintext rows pass through; admin can re-encrypt them via `/admin/crypto/reencrypt`.
- **Realtime collab (RFC-0003)**: Hocuspocus is attached to the api process as a library via `packages/api/src/collab/attach.ts`, using the api's `http.Server` in `ws noServer` mode for `/collab/*` upgrades. When `crowi.redis !== null` (i.e. `REDIS_URL` is set), `@hocuspocus/extension-redis` is auto-attached so multi-instance deployments work without sticky sessions. See `docs/rfcs/0003-realtime-collaborative-editing.md` for the design and `apps/crowi-site/content/docs/{ja,en}/operations/realtime-collab.mdx` for operator instructions.

### Web frontend (`packages/web`)
- **Data fetching**: `@tanstack/react-query` everywhere. `apiClientV2` (a `CrowiApiClient`, built by `createClient(...)`) is the typed Hono RPC client for the whole route surface. Hooks live in `src/lib/use-*.ts`. Convention: `xxxKeys = { all, detail(id) }` query-key factories; mutations invalidate or `setQueryData` on success.

### API Contracts (`packages/api-contract`)
- Contracts are `@hono/zod-openapi` `createRoute(...)` route definitions, grouped per namespace (`page`, `user`, `bookmark`, `notification`, `admin`, `adminCrypto`, ...). `client.ts` composes them into `CrowiApiClient`, the intersection of several `OpenAPIHono` chains (split to avoid TS2589 — see the note there); `createClient(...)` is the sole way to obtain one.
- Common error schemas in `schemas/common.ts`: `AuthenticationRequiredError`, `AdminRequiredError`, `UserStatusError`, etc. Middlewares return these as JSON instead of redirecting.

## Key Environment Variables

See `.env.example` at the repo root. In dev the api `dev` script loads this
repo-root `.env` explicitly (`tsx ... --env-file-if-exists=../../.env`) because
it runs with cwd = `apps/crowi-runner` (the projectDir). In prod / for external
operators the api's `dotenv.config()` reads the `.env` in the process cwd (the
runner project dir); the Docker image gets these from the container env instead.
Required / commonly-set:
- `MONGO_URI` — MongoDB connection
- `SECRET_TOKEN` — **required**, boot aborts if it is unset, empty,
  whitespace-only, or a known placeholder value. The single signing secret
  for every JWT/HMAC the api issues: Web session access/refresh tokens,
  OAuth access tokens, OAuth sign-in state, and the realtime collab /
  presence / notifications / mail tokens (`util/signed-token-factory.ts#resolveSignedTokenSecret`
  is the sole runtime resolver — nothing reads it from the DB `Config`
  collection). Must be at least 32 characters (shorter only warns outside
  production). Generate with `openssl rand -base64 32`. **Must be identical
  across every api replica** in a deployment — a token minted on replica A
  must verify on replica B. `WS_TOKEN_SECRET` is accepted as a legacy alias
  (checked first, so an existing deployment that only ever set that name
  keeps working); setting both to different values only warns once, naming
  which one wins, never the values. Rotating this value invalidates every
  outstanding Web session, OAuth access token, and OAuth sign-in state —
  roll out with a drain-first sequence (stop old replicas, then start new
  ones with the new value), never a live mixed-fleet rotation.
- `REDIS_URL` — session / socket.io adapter + realtime-collab pub/sub
  (`@hocuspocus/extension-redis`) + per-page editor cap counter. **Required
  for multi-instance api deployments**; optional in single-instance dev.
- `PASSWORD_SEED` — legacy password hashing seed (still used for fallback verification)
- `CLIENT_URL` — used for CORS in production (defaults allow localhost in dev)
- `CROWI_ENCRYPTION_KEY` — base64-encoded 32-byte AES-256 key for sensitive Config
  encryption. Generate with `openssl rand -base64 32` or
  `pnpm --filter @crowi/api crypto:gen-key`. Optional but strongly recommended;
  when missing, sensitive values are stored as plaintext (legacy mode) and a
  warning is logged on boot.
- `COLLAB_MAX_EDITORS_PER_PAGE` — per-page simultaneous-editor cap (default
  `20`). The 21st editor and beyond receive read-only realtime updates.
- `NEXT_PUBLIC_COLLAB_URL` — optional. The WebSocket URL the browser dials.
  When unset, the web app derives it from `window.location.host` and
  `NEXT_PUBLIC_API_URL`, so leave it blank if `/collab/*` is reverse-proxied
  to the same host as the api.
- `LOG_LEVEL` — structured-log (RFC-0025) severity floor, default `info`
  (`debug` / `info` / `warn` / `error`). `DEBUG` does not move this floor —
  a `debug`-level record additionally needs its namespace selected via
  `DEBUG`, same as any other `debug`-package trace.

Search backend connection settings (Elasticsearch / OpenSearch URL, index
name, analyzer, etc.) live in the plugin Config namespace and are edited
from the admin UI (`/admin/plugins`). No env variable.

Storage backend selection moved from a `FILE_UPLOAD` env to the
runner's `crowi.config.json` (`storage.driver: 'local' | 's3' | …`)
plus the matching `@crowi/plugin-storage-*` package being installed
in the runner.

## TypeScript Guidelines

- No new `any`. When touching code that has `any`, replace incrementally with a proper type.
- Don't sweep unrelated code in the same change — keep the diff focused.
- Prefer `Pick<>` / `Omit<>` over re-typing fields.
- Mongoose document types: import `XxxDocument` from `models/xxx.ts`.

## Crowi 2.0 Migration Strategy

The migration is feature-by-feature: a legacy Express controller + Swig view
gets re-implemented as a Hono handler + Next.js page. The legacy Express /
ts-rest layers have since been fully removed (RFC-0006).

- Don't touch unrelated legacy code in a migration commit.
- New code goes under `hono/handlers/`, `(auth)/` / `(admin)/`, `lib/`,
  `components/`.

In-flight work is whatever sits in `.feature-state/specs/`.

## Operational Conventions

### main-direct commit strategy
- All work commits to **main directly**. No PR / no per-feature branch by default.
- **Push main in batches, without asking** (sotarok's decision). One push costs about 17 minutes of CI, so do not push commit by commit: push everything accumulated once its gates pass, when a stretch of work is done, when something needs the remote (a kickoff, a PR base, a release), or 3 hours after the first unpushed commit. Changes to the public site and docs go out with the rest. Use `git push origin HEAD:main`, never `--force`, then watch that commit's CI.
- Origin is on GitHub but pushes are intentional. Do not create branches /
  PRs unless asked.
- **Every change that affects the product and lands on main outside the feature pipeline and `/integrate-worktree` goes through `/crowi-fix` before it is committed**: code under `packages/` and `apps/`, deployment config and its documented examples (Caddyfile, nginx), CI config that changes what ships (Docker images, published packages, the release), and performance work (indexes, query changes, compression), including bugs reported from outside. A diff that mixes product and tooling changes follows this rule. Do not commit first and review afterwards. When a change has no behavior a test can reproduce (a config example, an index), replace Step 1's failing test with the check that proves the change works (for example, a JSON response comes back compressed through the local Caddy), and keep the gates, the Codex review and the changeset when `crowi-changesets` calls for one.
- **Run `/simplify` over the fix before committing it**, after the gates and before the Codex review. Skip it only when the diff is a few lines.
- **Tooling changes that only affect development (`.claude/` skills, scripts and hooks; CI config that does not change what ships) do not need `/crowi-fix`.** They need their own gates (lint, and the tests that cover them) and one Codex review pass before commit; no failing-test-first step and no changeset.

### Release lines: main is the released minor, `dev-2.x` is each minor to come
main holds the released minor (2.0.x today) and takes only security fixes, bug fixes and dependency updates. An improvement that is not a fix, however small, goes into the next minor's line (`dev-2.1` today). Every later minor has one integration branch, `dev-2.<minor>`, and all of them follow the same rules (sotarok's decision).
- **Which minor carries which feature is the public roadmap**, `roadmap.items` in `apps/crowi-site/src/dictionaries/ja.json` and `en.json` (shown on crowi.wiki). It lists minors that have no release line yet (a line is cut only when its work starts). Read it before choosing the target minor of an RFC or spec, and do not take this section's list of lines as the whole plan. When an RFC targets a minor, or the plan for a minor changes, update both dictionaries in the same commit (they ship to the public site on the next push). Work with no user-visible feature (storage format, refactors) stays off the roadmap; its target minor is written in its RFC or spec.
- **All work for a minor starts from its line and goes back into it.** Feature and fix worktrees are cut from `dev-2.x` (`release_line: dev-2.x` in the spec, `crowiLine` on the branch) and integrated into `dev-2.x`, never into main or another line.
- **Changes flow one way: main → `dev-2.1` → `dev-2.2` → `dev-2.3` → `dev-2.4` → …**, each line merging the one before it. Never rebase a line, never cherry-pick between lines, and never merge a line into main before its release. A bug that exists in an earlier line is fixed in the earliest one that has it (main for a released bug) and reaches the others by these merges.
- **The lines always keep up with main** (sotarok's decision). Every push to main, and every 2.0.x release, is merged into `dev-2.1` right away and passed on to each later line in order. An open Version PR on the RC line is not a reason to wait: merge, push, and let the PR be rebuilt. Never publish an RC while main has a commit the RC line lacks, so that an RC never misses a fix the released minor already has.
- **Changesets stay on the line they were written on** and are released with that minor.
- **Data import ships in 2.2 with Discord sign-in** (sotarok's decision). It was first built on `dev-2.6`; its code moves to `dev-2.2`, is pushed like the rest of that line, and further work on it starts from `dev-2.2`. **2.2 is not released until the import has been checked with the real data of people who use Notion or Confluence.** `dev-2.6` is kept as a local-only reference (the step-by-step history, and how the import fits with the 2.4 and 2.5 code): nothing more is merged into it, and the rules below about every line (push, draft PR, owner session, the manager standing in for an owner) do not apply to it.
- **Every line is on GitHub with a standing draft PR into the line before it** (`dev-2.1` into main), so its CI runs and its contents are visible: 2.1 is #953, 2.2 is #965, 2.3 is #954, 2.4 is #970 (into `dev-2.2` until 2.3 has the app), 2.5 is #971. Push a line after each integration and each merge into it, with `git push origin dev-2.x:refs/heads/dev-2.x` (never `--force`, no need to ask), and watch that CI like main's. Marking the PR ready and merging it wait for an instruction.
- **Every line has an owner session** in its checkout (`crowi-dev-2.x`), tmux window `dev-2.x`, agmsg role `dev-2-x`. The owner integrates the line's worktrees, merges the previous line into it, pushes it and kicks off its specs. The manager forwards anything about a line to its owner, keeps the implementation worktree limit across all lines, and does the owner's work only while a line has none. `dev-2.3` is the iOS app: the `ios-impl` session in `crowi-feature-ios-app` is its owner and works on `feature-ios-app/impl`, whose PR stands for the line until the app is integrated into `dev-2.3`.
- **Opening a line** happens when its work starts: cut `dev-2.x` from the line before it, add it to `KNOWN_LINES` in `.claude/scripts/release-line.sh` and to `ROLES` in `.claude/scripts/session-recovery.mjs`, make the checkout, push the branch, open the draft PR, and start the owner session.
- **Releasing a minor switches main to it.** While it is the next release, the line publishes `2.x.0-rc.N` from its own Version PR under a prerelease dist-tag and Docker tag, never touching `latest`. 2.x.0 ships by merging `dev-2.x` into main and releasing from main. From then on main is the 2.x.<patch> line, `dev-2.x` is finished, the draft PR of the next line is retargeted to main, and that line becomes the RC line.
- **Which line is the RC line is decided by `RC_LINE` in main's `.claude/scripts/release-line.sh`** (empty while main is still in pre mode), and release and CI read main's value, never the branch's own copy. An RC line is activated once, after merging main's stable release into it, with `pnpm changeset pre enter rc`. When merging main into the line leaves release-state conflicts, run `node scripts/release-line-merge.mjs`, and commit only after `node scripts/check-release-line-state.mjs --branch <line> --rc-line-from origin/main` passes. Before 2.0.0 and before each next minor's stable release, run `node scripts/release-rehearsal.mjs --line <line>` (it publishes nothing). The procedures are in the `crowi-release` skill.
- **Only the latest minor is supported.** Once 2.1.0 ships, no further 2.0.x is released; 2.0 users are told to move to 2.1. There is no long-lived maintenance branch for an old minor. The tooling for releasing from a line is spec `feature-release-from-line`.
- **The iOS app keeps connecting to servers on the previous minor for at least 3 months after the next server minor is released** (sotarok's decision). This is a promise about the app, not support for the old minor: no fix is released for that minor. A server bug is still fixed on main and flows forward as usual; the app adds a workaround only when the bug breaks something for people on the older server. In the other direction, an API the app uses is kept for at least 3 months after the release that ships its replacement, so an app that has not been updated keeps working against a newer server.

### Answering "where does X stand?"
Before answering whether something was merged, pushed, released, recorded on the wiki, or which specs are ready, run `bash .claude/scripts/status.sh` and answer from its tables (main's unpushed commits, each worktree's ahead/behind, task status and whether it is in main, every spec's status, the latest tag and its wiki record). Do not answer from memory of the conversation: those facts change under other sessions.

### main write lock (serializing concurrent sessions)

Multiple agent sessions may operate on this repo concurrently. **Any
operation that changes main's git state** (committing on main, merging,
`git reset` on main) must first acquire the advisory lock:

```bash
( set -o noclobber; printf '{ "owner": "<who>", "purpose": "<1 line>", "at": "%s" }\n' \
    "$(date -u +%FT%TZ)" > .feature-state/main-write.lock ) 2>/dev/null \
  || { cat .feature-state/main-write.lock; }   # busy: wait or report — do NOT steal
```

Remove the file when done (also on abort). If the lock looks stale
(>30 min old), surface it to the human instead of deleting it yourself.
Working-tree edits and commits on worktree branches do NOT need the lock.
Additionally, **never `git reset --hard` on main without first checking
`git log --oneline <target>..HEAD` for commits that are not yours**.

(Born from a real 2026-07-06 incident: two sessions interleaved a merge
and a commit on main — one commit consumed the other's MERGE_HEAD, and a
later reset --hard destroyed the first session's commit; recovered from
the reflog.)

### Parallel worktree workflow
- Long features run in a `gw start <name>` worktree at `crowi-<name>/`.
- **At most `DEV_MAX_PARALLEL` implementation worktrees run at once (2 when it is unset).** Crowi's test runs take a lot of CPU and memory, and too many at a time slow the machine down and make tests fail from load; how many a machine holds depends on the machine, so each machine sets the variable in its environment (sotarok's decision). `bash .claude/scripts/task-state.sh slots` is the one count. Parked worktrees (`crowiHold`) and ones waiting to be integrated do not count. Further specs wait in `.feature-state/kickoff-chain.json` and start as earlier ones are integrated (crowi-kickoff Step 3).
- When a worktree is done, run `/integrate-worktree <name>` from the main
  worktree. The skill: merges into main → resolves conflicts → runs
  `pnpm test / type-check / lint` → closes the worktree (`gw end`) →
  optionally closes the matching tmux window → invokes `simplify` to clean
  the merged diff.
- Never use `git worktree add/remove` directly — use the `gw` wrapper.

### Parallel worktree dev ports + dev portal + tailscale (mobile verification)
Each worktree gets a deterministic 4-port block; the proxy (`anchor+3`) — not
the raw web port — is the canonical dev entry point. Details (port allocation,
dev portal on `:4300`, tailscale serve, mongo DB isolation, the `4300-4999`
reserved band): see the `crowi-dev-ports` skill.

### simplify after merge
After merging a worktree, the integrate-worktree skill spawns review agents
(reuse / simplification / efficiency / altitude) over the merge diff. Every
finding is either **fixed on the spot** (a `refactor(merge): ...` commit) or
**dropped**. Fix discipline (integrate-worktree Step 7 is authoritative):
mechanical fixes (dead code, reuse an existing helper) may be applied
directly; behavioral fixes (writing new logic to answer a finding) default
to drop, and when fixed follow crowi-fix discipline (failing repro test
first). Any applied fixes must pass a codex 1-pass adversarial review
BEFORE the refactor(merge) commit — the merged worktree code went through
the feature pipeline's review, but simplify fixes are written ad hoc by the
integrating session and previously landed on main with no independent check.

### Review findings: fix or drop (applies everywhere)
Review / simplify / QA findings are NEVER parked. The only two outcomes are:
fix it now, or drop it (report the drop in one line). This applies to every
skill and agent (feature pipeline, crowi-review, integrate-worktree,
orchestrate C, crowi-fix, future skills).

**There is nowhere to defer them to.** The repository deliberately keeps no
backlog file, so "park it for later" is not an available answer — a finding
either becomes work now or stops existing. Work someone has committed to
starting becomes a spec in `.feature-state/specs/`; anything else is dropped.
Facts that can be recomputed (dependency drift, worktree state) are read from
the tool that computes them, not copied into a file that nothing re-checks.

**Ideas and feature backlog live on the team wiki, not in the repo.** Product ideas, design discussions held with sotarok, and feature candidates not yet committed to a spec go on the team wiki (`crowi -p crowi-team-wiki`) under `/crowi/backlog/YYYY/MM/DD/<name>`. This is for ideas only; review findings stay fix-or-drop and never go there.

**Every RFC under `docs/rfcs/` gets a Japanese translation on the team wiki as soon as a draft exists — before review, not at commit.** sotarok reviews RFCs on the wiki. When the draft file is first written, write the translation to `crowi -p crowi-team-wiki` at `/crowi/rfc/<number>-<slug>` in the same shape as the existing RFC pages: at the top, state that the English file is the source of truth and wins on any difference, and say whether it is a draft or which commit it was translated from; point links to other RFCs at their `/crowi/rfc/…` pages. Update the page in the same reply whenever the draft is revised and when it is committed. Verify with `crowi -p crowi-team-wiki diff` and give the page URL when asking for review.

**An RFC whose design has been implemented is a historical record; do not revise it.** When the implementation later departs from it, the implementation is the source of truth. A design decision about implemented behavior goes into a spec that changes the code, not into the RFC (sotarok's decision).

#### Severity calibration: crowi is a small-scale internal tool

The deployment crowi is designed for is a few to at most a few hundred people
inside one company or community — not a service taking many requests per
second. Findings must be judged against that, and `drop` is the expected
outcome for a whole class of them.

**Drop a finding that meets ALL of these:**

- it needs a rare race to trigger (a normal operation never hits it; it takes
  a specific concurrent timing)
- a maintenance window or an announcement to users would avoid it
- someone who does hit it recovers by asking an admin, who can fix it

**Do NOT drop these, regardless of scale:**

- data loss or corruption
- a defect reachable by an ordinary operation (no race required)
- a wrong result returned to a user who cannot tell it is wrong
- an authorization bypass or exposure of a secret

When it is close, do not weigh how likely the finding is — ask **whether the
person who hits it can get back to a good state, on their own or through an
admin**. If they can, drop it.

**Mixed replicas are an operating procedure, not a runtime mechanism.** A deployment runs one or a few api replicas. When a change is only safe if every replica runs the same build or sees the same switch (an authorization arm, a cutover, a data migration), the answer is the maintenance procedure: stop the replicas, run the migration if one is needed, start them again. Do not design heartbeats, fleet version or closure proofs, live-replica admission, or two-phase flip fences, and do not raise their absence as a finding. A spec states the procedure and the one window it leaves (an operator who skips it) for operators, and stops there.

### Flaky test / CI-infra root cause: delegate the investigation+design, don't reason it out inline
When a CI failure turns out to be flaky/nondeterministic or CI-infra-shaped
(turbo build/task-graph races, jest harness/worker behavior, GHA runner
timing, port/process reuse) rather than a straightforward deterministic
regression, **do not diagnose the root cause and design the fix by reasoning
inline in a Claude Sonnet session.** Stop, and hand the investigation +
countermeasure design to Codex at `--tier sol` (`.claude/scripts/codex-run.sh
--tier sol`, the strongest codex tier that is meant as a default, at high effort) or an Opus subagent (`Agent`
with `model: "opus"`, high effort). Escalate to Codex astra or a Fable subagent (`model: "fable"`) only when
the sol/Opus design has already failed — its root cause did not hold up under the repro, or a second sol/Opus
pass contradicts the first — and say so to the user in one line before running it. Claude's job is to execute/glue/gate the design that
comes back — write the repro, apply the fix, run the gates, commit — not to
originate the root-cause theory itself.

**Why**: Sonnet's fast single-pass diagnosis on parallel flake/CI-infra
symptoms has repeatedly produced plausible-but-wrong root causes (2026-07-15:
3 consecutive premise errors in one session, each caught only by an
independent spec review — see the flake/CI diagnosis review-gate feedback in
memory). These mechanisms (turbo cache/task-graph ordering, jest reporter/
worker-crash semantics, supertest's ephemeral local server, mongodb driver
pool behavior) don't yield to intuition; they need a harder, separately-
verified reasoning pass before code changes.

**How to apply**: mid-investigation, the moment a CI failure looks
flaky/infra-shaped instead of a deterministic repro-first bug (the normal
crowi-fix case), stop inline investigation. Route the diagnosis + design step
through Codex sol or an Opus subagent (Fable/astra only after those failed), then implement from that design under the normal
gates (repro → fix → type-check/test/lint → commit). Skipping this and just
committing an inline Sonnet-authored theory is the failure mode this rule
exists to prevent.

### CI time budget: make tests cheaper, never raise the limit
CI is held under 15 minutes by a budget in `.github/ci-budget.json`: every job's `timeout-minutes`, a warning and a failure line for each test step, and a per-file line for api jest files (with allowances for the files already known to be slow). The limits are deliberate. When CI warns or fails on one, the fix is in the tests, not in the budget — `node scripts/ci-budget.mjs guidance` lists what to do, and the job summary of each test job lists its time and the slowest api test files.

- Writing tests: wait for a condition instead of sleeping for a fixed time; build shared fixtures once per file (`beforeAll`) instead of per test; do not repeat a case another test already covers; keep api test files small enough to balance across the jest shards (a shard takes whole files).
- **Loosening the budget is the user's decision.** That covers raising a limit, adding or raising a file allowance, adding an approver, or raising a job's `timeout-minutes` past the budget. Do not do it to get CI green; stop and ask. The commit that does it needs a `CI-Budget-Approved-By: <approver>` line from the user, and the `CI time budget` job rejects it otherwise. Claude Code's hooks refuse an edit that loosens the file and the usual shell writes to it (`.claude/scripts/validate-ci-budget-write.js`, `validate-bash.js`); the CI job is what enforces it, the hooks only stop the attempt early.
- Tightening is free and welcome: when a slow file gets faster, lower or remove its allowance in the same commit.

### Hooks (lefthook)
- **pre-commit**: Biome format on staged files
- **pre-push**: `pnpm lint` (errors=0 required) + `pnpm check:openapi` (only when `packages/api-contract/**` changed — the OpenAPI artifacts must be regenerated and committed)
- Installed during `pnpm install`.
- A hook exports `GIT_DIR`, so a test that builds a throwaway repo without dropping it writes into the real repository's shared config (`.claude/scripts/git-test-env.sh` lists the variables; `git-test-env-isolation.test.sh` guards the suites). If main ever answers `must be run in a work tree`, recovering means checking all of `git config --local --list`, not only `core.bare`: also remove any `user.name` / `user.email` / `commit.gpgsign` a fixture wrote, and check `git worktree list` for fixture paths. Otherwise later commits go out under the fixture's identity, unsigned.

### Commit messages
- **Always write commit messages in English** (subject + body), even when
  the working conversation is in Japanese.
- Conventional Commits: `feat(api): ...`, `feat(web): ...`,
  `feat(api-contract): ...`, `fix(...)`, `refactor(...)`, `chore(...)`,
  `docs(...)`.
- Multi-paragraph body explaining WHY when the change isn't obvious.

### Changesets (release notes accumulation)

Accumulate a `.changeset/*.md` per unit of user value (`feat:` / `fix:` that
changes user behavior); skip pure `refactor:` / `chore:` / `test:` / `docs:`.
Bodies in English. For the full decision rules, bump levels, target-package
table, and commands: see the `crowi-changesets` skill.

### State directories
- `.reviews/` (gitignored): per-skill review notes; not committed.

### Design / spec drafts: never auto-commit, use `.feature-state/specs/`

Any agent working in this repo (Claude Code, Codex, or a third-party skill
pack such as "Superpowers") that produces a design/spec/plan document as
part of a feature or fix must:

- **Never `git add`/`git commit` the document automatically.** Write the
  file and present it; commit only after an explicit "commit it"
  instruction from the human. This matches crowi's own spec convention
  (`.feature-state/specs/` is a non-commit working draft — see
  `crowi-design`/`crowi-kickoff` above), which an external skill pack's own
  default workflow (e.g. a scripted "commit the spec to the working
  branch" step) does not know about and will otherwise silently override.
- **Place the file at `.feature-state/specs/<id>.md`**, not a
  skill-specific path like `docs/superpowers/specs/...` — this is the
  directory `/crowi-kickoff` and `/crowi-feature` actually read from, and
  it is gitignored (drafts never land in history unless explicitly
  promoted).

(Born from a 2026-07-20 incident: a Codex session running a "Superpowers"
skill pack auto-committed a design doc to `docs/superpowers/specs/` inside
a crowi worktree, following that skill's own scripted commit step instead
of this repo's convention.)

### Wiki page writes (mandatory two-step — no inline body)

**Never compose a `crowi_update_page` / `crowi_create_page` body inline as a
tool-call argument reasoned in the moment.** Always:

1. `Write` the full intended body to a scratch file first.
2. `Read` that file back — the content you pass to the MCP call must be what
   the Read tool just returned, not something recalled/retyped from memory.
3. If the exact body is not ready yet, do not call the tool at all — never
   pass a stand-in string ("-- see file --", "TBD", etc.) "to fix in the next
   call". There is no such thing as a placeholder wiki write; every call must
   carry the real content.
4. After the call returns, check the response body's length against the
   scratch file's length. If they diverge, immediately `crowi_get_page` to
   confirm the live page and redo the write before moving on to anything else.

(Born from a real 2026-07-08/09 incident: `crowi_update_page` was called
twice with a literal placeholder string as the body, overwriting the real
page content until the next call. Caught immediately both times only because
the next action happened to be reading the page back — this protocol removes
the dependency on noticing by chance. A memory note alone did not prevent the
second occurrence within the same session; this rule lives in CLAUDE.md
specifically because CLAUDE.md is always loaded into context, unlike memory
files, which are retrieved conditionally.)

## Slash Commands / Skills

User-invocable skills (see `.claude/skills/`):
- **`/integrate-worktree <name>`** — merges a `gw` worktree into main and
  runs simplify. See "Parallel worktree workflow" above.
- **`/simplify <description>`** — 3-agent reuse / quality / efficiency review
  over recent changes; applies low-risk fixes inline.
- **`/crowi-review [scope]`** — Codex adversarial review of a scope (worktree
  diff / main-direct range / area) → Claude neutral verification → report +
  low-risk inline fixes. No PR/merge (main-direct); falls back to Claude
  subagents when `codex exec` is unavailable.

## Crowi Theme

Tokens live in `packages/web/src/app/globals.css` (`--crowi-primary` /
`--crowi-header` / `--crowi-sidebar` etc.). Avatars use `--crowi-primary` as
initials-fallback background (`packages/web/src/components/user-avatar.tsx`).
