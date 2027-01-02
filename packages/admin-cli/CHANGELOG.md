# @crowi/admin-cli

## 2.1.0-rc.7

### Patch Changes

- 75ded56: Includes everything released in 2.0.15. Editing together on deployments with several servers is more reliable: a page's old text no longer mixes into a new one, unsaved edits survive when one server goes down, and a save goes through after someone on another server has saved. The editor opens with the page's text while Redis is unreachable. Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused, Mermaid diagrams keep their styles, and pages no longer stay hidden after an upgrade when the search server briefly refused the index mapping.
- Updated dependencies [0c45018]
- Updated dependencies [75ded56]
- Updated dependencies [87370d7]
  - @crowi/api@2.1.0-rc.7

## 2.1.0-rc.6

### Patch Changes

- 87c07dc: Includes everything released in 2.0.12. Moving pages together with their sub-pages is much faster, and a move interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending. Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes. The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` shows how many active users can read the page under each target and whether it is readable through a link share, and names the policy of the page itself when it is too broken to be offered.
- ebc3a42: Includes everything released in 2.0.13. A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds. When the server was killed while a page move or a permission change was updating the search index, the recovery listing and `crowi-admin rebuild search-work --repair` now find the pages left unreadable, so the change can be finished. On narrow screens, a folder's header shows its name in a smaller size without overlapping the buttons.
- 4b78658: Includes everything released in 2.0.14. Edits made together in the editor are no longer lost: an edit made just before closing the tab, just before a restart, or recovered after the server was killed now stays in the stored draft, and a page's text no longer appears twice. The server keeps running when Redis is unreachable or the database fails to record an edit while someone is typing. An editor that is open during the upgrade can still show the text twice once, so ask people to close the editor before you upgrade. Closing a dialog with the keyboard returns the focus to the button that opened it, a page's visibility can be changed with the Enter key again, and a user page creation that could never finish no longer stays in the admin recovery listing.
- Updated dependencies [87c07dc]
- Updated dependencies [ebc3a42]
- Updated dependencies [4b78658]
  - @crowi/api@2.1.0-rc.6

## 2.1.0-rc.5

### Patch Changes

- 1cb1144: Includes everything released in 2.0.10. You can now always manage your own user page and every page below it, even when the wiki-wide default permissions are narrowed; after upgrading, the server updates existing user pages in the background. A single page with broken permission information no longer stops page creation, moves and permission changes across the whole wiki, and `crowi-admin access-repair` now starts on a wiki with a page that lost its access policy. The user page of an account activated during a large permission change is now finished by the server, running a CLI command again with the `--idempotency-key` it printed no longer fails now and then, and `ws` is updated to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it. Update if your server can be reached by people you do not trust.
- aa905e9: Includes everything released in 2.0.11. A permission change that took longer than the browser waits no longer shows as failed while it is still running: the permission panel and the change review screen show its progress (pages done out of all), it keeps going if you close the screen, and it continues automatically after a server restart. Saving, moving or deleting a page no longer reads every backlink in the wiki; the server adds the index it needs when it starts. `crowi-admin access-repair` no longer quietly moves a page onto wider permissions: `repoint-page` and `adopt-marker` can point a page at its own policy, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. `adopt-marker` no longer fails on ordinary pages while blocking page creation and permission changes across the wiki; a repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- Updated dependencies [1cb1144]
- Updated dependencies [aa905e9]
  - @crowi/api@2.1.0-rc.5

## 2.1.0-rc.4

### Patch Changes

- Updated dependencies [9025b77]
- Updated dependencies [cc64cb2]
- Updated dependencies [9025b77]
- Updated dependencies [ad92936]
- Updated dependencies [0f34d06]
- Updated dependencies [8971f22]
  - @crowi/api@2.1.0-rc.4

## 2.1.0-rc.3

### Patch Changes

- Updated dependencies [65365c4]
- Updated dependencies [d6721ad]
  - @crowi/api@2.1.0-rc.3

## 2.1.0-rc.2

### Patch Changes

- Updated dependencies [bd0d05d]
- Updated dependencies [b391f24]
  - @crowi/api@2.1.0-rc.2

## 2.1.0-rc.1

### Patch Changes

- Updated dependencies [0496c77]
  - @crowi/api@2.1.0-rc.1

## 2.1.0-rc.0

### Minor Changes

- 6412782: `crowi` and `crowi-admin` now exit with an error when given more arguments than a command accepts, instead of silently ignoring the extra ones (for example, `crowi search foo bar` used to search for `foo` only). Quote arguments that contain spaces, and check scripts that pass extra arguments. The `crowi` CLI now requires Node.js 20 or later.

### Patch Changes

- Updated dependencies [73f3f28]
- Updated dependencies [6d770cc]
- Updated dependencies [669321c]
- Updated dependencies [45322fe]
- Updated dependencies [b7a4707]
- Updated dependencies [eb294f6]
- Updated dependencies [c97bbd4]
- Updated dependencies [29ec2ba]
- Updated dependencies [a74b606]
  - @crowi/api@2.1.0-rc.0

## 2.0.15

### Patch Changes

- Updated dependencies [fce418a]
- Updated dependencies [b822690]
- Updated dependencies [52652ca]
- Updated dependencies [52652ca]
- Updated dependencies [d29861e]
- Updated dependencies [424cd25]
- Updated dependencies [1a8e8a4]
- Updated dependencies [ab4955a]
- Updated dependencies [ccc882f]
- Updated dependencies [ccc882f]
- Updated dependencies [44bf69c]
- Updated dependencies [79990f9]
- Updated dependencies [f293180]
- Updated dependencies [7f9dbf7]
- Updated dependencies [80e2d5f]
  - @crowi/api@2.0.15

## 2.0.14

### Patch Changes

- Updated dependencies [2bb6fb1]
- Updated dependencies [bfb2e57]
- Updated dependencies [94206fd]
- Updated dependencies [8a3b986]
- Updated dependencies [80e01e3]
- Updated dependencies [0af5942]
- Updated dependencies [f2ee53d]
  - @crowi/api@2.0.14

## 2.0.13

### Patch Changes

- Updated dependencies [ea8c7c5]
- Updated dependencies [5cfaed6]
  - @crowi/api@2.0.13

## 2.0.12

### Patch Changes

- Updated dependencies [56aa1f8]
- Updated dependencies [563314e]
- Updated dependencies [fbb0bda]
  - @crowi/api@2.0.12

## 2.0.11

### Patch Changes

- e4d0d08: `crowi-admin access-repair` no longer quietly moves a page onto wider permissions. `repoint-page` and `adopt-marker` can now point a page at its own policy as well as the one above it, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. The preview lists the targets it compared and the evidence for choosing between them.
  
  Fix `adopt-marker` failing on ordinary pages while keeping the wiki-wide permission gate, which blocked page creation and permission changes until it was released. A repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- Updated dependencies [8798e12]
- Updated dependencies [ca3a980]
- Updated dependencies [e4d0d08]
  - @crowi/api@2.0.11

## 2.0.10

### Patch Changes

- 9c7a563: Fixed: on a wiki installed with 2.0 or later, one page that had lost its access policy kept both the server and `crowi-admin access-repair` from starting, so it could not be repaired. `crowi-admin access-repair` now starts in that state, and the startup error names the pages and says how to repair them. A proposed permission change that fails because of such a page now says so as well. The repair no longer connects such a page to the permissions above it when the page still has permissions of its own, which could have made a private page visible.
- Updated dependencies [9c7a563]
- Updated dependencies [3bb2d88]
- Updated dependencies [cc64cb2]
- Updated dependencies [cb67568]
- Updated dependencies [4b7279a]
  - @crowi/api@2.0.10

## 2.0.9

### Patch Changes

- Updated dependencies [2eb4ca9]
- Updated dependencies [6c21036]
- Updated dependencies [52feb60]
- Updated dependencies [b89a6a1]
  - @crowi/api@2.0.9

## 2.0.8

### Patch Changes

- Updated dependencies [b18d4ab]
- Updated dependencies [c564f4a]
- Updated dependencies [c564f4a]
- Updated dependencies [5ad90ba]
- Updated dependencies [565f063]
- Updated dependencies [eef6f44]
- Updated dependencies [8e5d68a]
- Updated dependencies [f66c8e6]
- Updated dependencies [5b85d52]
- Updated dependencies [c586149]
- Updated dependencies [28b7f36]
- Updated dependencies [5db5ca5]
- Updated dependencies [5db5ca5]
- Updated dependencies [495ef49]
- Updated dependencies [8ac4841]
- Updated dependencies [a5de440]
  - @crowi/api@2.0.8

## 2.0.7

### Patch Changes

- Updated dependencies [65365c4]
  - @crowi/api@2.0.7

## 2.0.6

### Patch Changes

- Updated dependencies [efc5b56]
  - @crowi/api@2.0.6

## 2.0.5

### Patch Changes

- Updated dependencies [75e0e52]
  - @crowi/api@2.0.5

## 2.0.4

### Patch Changes

- Updated dependencies [5da0186]
- Updated dependencies [49034f6]
- Updated dependencies [4712959]
  - @crowi/api@2.0.4

## 2.0.3

### Patch Changes

- Updated dependencies [66aa575]
- Updated dependencies [284b1e7]
- Updated dependencies [0304e47]
- Updated dependencies [a990761]
- Updated dependencies [f0645c4]
- Updated dependencies [284b1e7]
- Updated dependencies [5dd2f9c]
- Updated dependencies [284b1e7]
- Updated dependencies [fb01b83]
- Updated dependencies [a316de1]
- Updated dependencies [892cab7]
  - @crowi/api@2.0.3

## 2.0.2

### Patch Changes

- Updated dependencies [5bd71aa]
- Updated dependencies [a89614a]
- Updated dependencies [7361018]
- Updated dependencies [8a2d461]
- Updated dependencies [8fa238c]
- Updated dependencies [c0150b9]
- Updated dependencies [9a56da7]
- Updated dependencies [b6e3bfa]
- Updated dependencies [ce3af64]
- Updated dependencies [52487ba]
- Updated dependencies [671ff66]
  - @crowi/api@2.0.2

## 2.0.1

### Patch Changes

- Updated dependencies [cac5b89]
  - @crowi/api@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [e21e836]
  - @crowi/api@2.0.0

## 0.1.0-alpha.9

### Minor Changes

- 2b90b6c: Pages now have role-based permissions with hierarchical inheritance (RFC-0026). There are four levels, read, comment, edit and manage, given to Roles and users on a page's access policy; a user entry overrides that user's Roles, including with "none", and anyone with the link can be given read, comment or edit. A page without its own policy follows the nearest page above it that has one, and otherwise the wiki-wide default, which always includes everyone and is edited on the admin Access page; the top page `/` always follows that default. A wiki installed on an empty database starts under these permissions with everyone at manage, so it stays as open as before. Administrators get no implicit access to page content.
  
  Every page and portal has an Access panel, opened from the page header or the editor's settings drawer. Anyone who can read the page sees their own level, where the settings come from and who has which level; a manager adds Role and user entries chosen by name, gives link access, and goes back to inheriting, and a save that would leave nobody, or no longer the person saving, able to manage the page asks for confirmation first. On a portal the panel lists the pages below that follow it. Readers and commenters no longer see Edit, and Rename, Make this a portal and Delete are greyed out without manage, and opening the editor of a page you cannot edit returns to the page view with a notice. A page's history shows each access change with the levels before and after, including changes caused elsewhere by a parent's policy, a move, trash, restore or a repair. The page header chip changes the legacy visibility on a wiki that has not switched yet.
  
  Every place that shows a page decides who may read it the same way: the page view, lists and counts, the sidebar tree, autocomplete, backlinks, bookmarks, recently viewed pages, history, attachments, presence and search. Opening a page you cannot read answers 403 `PAGE_NOT_GRANTED` and the web app says so. Notifications go only to people who can read the page, for watchers and mentions alike, so nothing reaches notifier plugins on behalf of anyone else. Realtime editing re-checks open connections on every permission or lifecycle change and every 15 seconds, closes a connection that loses access, and keeps the unsaved text for the user to copy, download or discard. Moves, trash and restore can be previewed and ask which policy a page should follow when it crosses into a different scope. Page bodies are rendered through a closed HTML policy inside an isolated box, so someone who can edit a page cannot run code, submit forms or imitate the page's controls through its content. Raw HTML forms, buttons, inputs, scripts, `<style>` blocks, iframes and other active embeds no longer render, positioning, z-index, transforms, `url()` and custom properties are dropped from inline styles, and inline SVG is shown as an image, so links inside SVG or PlantUML diagrams are no longer clickable; stored Markdown is not changed.
  
  Administrators manage Roles and their members on the new Roles page, and on the Access page edit the wiki-wide default, read the audit trail, and see what is broken or stuck in the permission state, including pending page creations. An existing wiki keeps its legacy visibility until its operator switches it: `crowi-admin migrate apply --id <id>` enables three protection stages and runs the cutover migrations while every API replica is stopped, `crowi-admin access` finishes, cancels or rolls back the cutover, and `crowi-admin access-repair` repairs broken permission state. Search index writes are queued per page and a failed write is held rather than retried; `crowi-admin rebuild search-work` lists held work and retries or repairs it.
  
  Upgrading: stop every API and web server, start them on the same release, and ask users to reload open tabs (a tab on the previous web build is not protected, and collaborative editing tokens from earlier versions are refused). To roll back, do it before enabling the new permissions, and never roll back only the web app after enabling them. Before the cutover, make `/` public (the migrations stop with `top-page-not-public:<page id>` otherwise) and rebuild search, since the cutover records a reconciliation taken after a full rebuild. On a fresh install, restore any legacy data before the first start: a deployment started on an empty database refuses to start with `cutover-unmigrated-data` once it finds a page without a policy. Startup now stops with a controlled error when an index Crowi declares already exists with different options (see the operations guide "Repairing the authorization indexes"). Permission changes reach other replicas over the Redis channel `crowi:authorization:invalidate:v1`; when `REDIS_URL` is set but Redis is not ready at boot, the API still starts and answers permission changes with 202 `AUTHORIZATION_INVALIDATION_PENDING` until Redis is restored and the API restarted.

### Patch Changes

- Updated dependencies [2b90b6c]
- Updated dependencies [2b90b6c]
- Updated dependencies [dc181c3]
  - @crowi/api@2.0.0-alpha.33

## 0.1.0-alpha.8

### Patch Changes

- b5ab1b1: Fix page history tracking being undone by a content save, which could give two revisions of the same page the same sequence number, and fix pages with an explicit null history counter never starting to record history.

  A save made from a stale copy of a page that another request had just promoted wrote the default tracking state back, so the page fell back to untracked and the next save sequenced a second revision as number 1. The two history fields no longer have schema defaults, so a stale save leaves them alone, and a content save no longer promotes a page that already holds sequenced history. `crowi-admin page-history repair --scan` now finds pages that fell back this way, puts them back to tracked when their sequence numbers are free of duplicates (reported as restored), and reports the rest as blocked without changing them. After upgrading, run `crowi-admin page-history repair --outbox --scan` once.

- Updated dependencies [1636111]
- Updated dependencies [24e3fcf]
- Updated dependencies [8e845a1]
- Updated dependencies [885d09f]
- Updated dependencies [0978619]
- Updated dependencies [b5ab1b1]
- Updated dependencies [9b81e1d]
  - @crowi/api@2.0.0-alpha.24

## 0.1.0-alpha.7

### Patch Changes

- ba38a7e: Upgrade `jest` / `@types/jest` / `jest-environment-node` from the 29.x series to 30.5.0 / 30.0.0 / 30.5.0 across the 16 workspaces that share these versions through the pnpm catalog. `ts-jest` stays on 29.4.12 (already accepts `jest@^30`) and `packages/web`'s vitest stack is untouched — this is a test-tooling-only change with no observable behavior difference for users of any of these packages.

  `@crowi/api`'s three custom Jest extension points (the `CrowiEnvironment` test environment's `handleTestEvent`, the `FailureTaxonomyReporter`'s `onTestResult`/`onRunComplete`, and `globalSetup`'s MongoDB connection resolution) were individually verified against jest 30 and continue to work unchanged, as does the `--no-sparkplug` Node 24 V8 workaround the api's test script depends on.

- Updated dependencies [e0dd589]
- Updated dependencies [ca28907]
- Updated dependencies [ba38a7e]
- Updated dependencies [d1fc876]
- Updated dependencies [af4d198]
- Updated dependencies [3dad335]
- Updated dependencies [a334308]
  - @crowi/api@2.0.0-alpha.18

## 0.1.0-alpha.6

### Minor Changes

- A page's history now shows what happened to the page itself, not just its content. Renames, visibility changes, moves to the trash, restores and draft publishes appear as their own rows — who did it and when — interleaved with the content revisions in the order they happened, on one timeline (RFC-0021). Each row carries the concrete detail behind it: a rename names the old and new paths and whether a redirect was left behind, a visibility change names both sharing levels, and trash and restore rows name the path the page left or returned to. Comparing revisions works as before — only content rows are selectable, and the default comparison still opens on the most recent change. A new `GET /pages/{pageId}/history` endpoint backs the screen, paginated by an opaque cursor and readable by anyone who can read the page. Pages whose history predates this release keep showing their revisions, simply without a position in the metadata ordering, and users who have since been deleted or suspended appear as an unknown user rather than by name.

  **Clients other than the built-in UI must be updated before upgrading.** `POST /pages/rename`, `POST /pages/rename-subtree`, the soft-delete branch of `DELETE /pages`, and `POST /pages/revert` now require an `Idempotency-Key` header. Each of those runs as a durable operation: a repeated delivery of the same request returns the current page with `Idempotency-Replayed: true` instead of moving anything twice, and the same key sent with a different destination is refused with 409 `IDEMPOTENCY_KEY_CONFLICT`. Hard delete and internal callers such as user-page activation are unchanged and record nothing.

  **Replace every api replica at once when upgrading to this version rather than rolling them.** While a page is between the two writes of a move it is briefly excluded from reads, listings and search rather than being served under an ambiguous path, and a replica running an older version does not recognise that state — it can start a second move on top of one already underway, leaving both unfinished. A single-instance deployment satisfies this automatically. A move interrupted by a crash leaves the page in that recoverable state, and `crowi-admin page-history repair --transitions` settles it or reports it with the operation, page and path so an operator can act; it never rewrites a page whose state it cannot classify.

  Hard-deleting a page or cancelling a draft purges that page's history events, so a deleted page's history never outlives it. Page creation and draft cancellation deliberately record nothing. Page content, search indexing, backlinks, notifications and live-collaboration updates are unaffected.

### Patch Changes

- Updated dependencies [c3329f5]
- Updated dependencies [0bfad27]
- Updated dependencies [a113cf2]
- Updated dependencies [5270087]
- Updated dependencies [0d205c7]
- Updated dependencies [33cb08f]
- Updated dependencies
- Updated dependencies [139776e]
- Updated dependencies [c810729]
- Updated dependencies [d55357e]
- Updated dependencies [0ee7c5b]
- Updated dependencies [21a7a19]
- Updated dependencies [efec24f]
  - @crowi/api@2.0.0-alpha.17

## 0.1.0-alpha.5

### Minor Changes

- 80c29e3: Add the durable data model, page-local ordering, and repair machinery for page history (RFC-0021), Phase 1 of the rollout. This adds new `PageHistoryEvent` and `PageHistoryOperation` collections, additive `historySequence` / `historyTracking` / `pendingHistoryEntry` fields on `Page`, and additive `historySequence` / `historyOperationId` fields on `Revision`, plus an idempotent materializer and repair job for the new outbox. No writer produces a `PageHistoryEvent` yet and no HTTP route changes — every existing page keeps recording history exactly as it does today; only newly created pages are marked ready for the writers that later phases will add. Comment creation now re-validates the owning page immediately after insert and removes the comment if the page was trashed or renamed in the meantime, closing a narrow authorize-then-insert race. Adds `crowi-admin page-history repair` (`--outbox` / `--scan`), the operator entry point for draining a crashed writer's leftover outbox entry and, on request, assigning sequences to unsequenced Revisions on already-ready Pages.

### Patch Changes

- Updated dependencies [3545265]
- Updated dependencies [9a06104]
- Updated dependencies [f855266]
- Updated dependencies [0b2656a]
- Updated dependencies [0b62bc0]
- Updated dependencies [80c29e3]
  - @crowi/api@2.0.0-alpha.13

## 0.1.0-alpha.4

### Minor Changes

- 7a7394f: Make `renderedAst` a client-agnostic typed contract (RFC-0023). Renderer producers (shiki, KaTeX, Mermaid, PlantUML, link cards, placeholders) now stamp typed sidecar data onto the byte-identical `html` nodes they already emit, and clients that declare `X-Crowi-Ast-Version: 1` receive a validated `{astVersion, root}` envelope in which those nodes are projected into typed nodes (`code` with themed tokens, `math`/`inlineMath` with TeX source, `crowiDiagram` with intrinsic dimensions, `crowiLinkCard`, `crowiPlaceholder`) — the foundation for native (non-HTML) rendering such as the iOS app. Requests without the header — including the web, permanently — keep receiving the stored bare mdast Root verbatim, so existing clients and open tabs are unaffected. Responses now also carry `renderedAstArtifactKey`, which fixes a web bug where a pending diagram that finished rendering (or a freshness-mismatch recompute) was not re-drawn on refetch because the render memo only keyed on the revision id. Operators: this release bumps the renderer pipeline to 1.0.0 and removes the missing-version freshness special case — run the new `crowi-admin rebuild rendered-ast` (real writes) immediately after deploying, and use `--dry-run` only before that; see the admin guide's "rebuild rendered-ast" section for the rollout and completion procedure.

### Patch Changes

- Updated dependencies [ce69b4a]
- Updated dependencies [8ca7a9b]
- Updated dependencies [c2d0e9c]
- Updated dependencies [4736e06]
- Updated dependencies [7a7394f]
- Updated dependencies [7688188]
  - @crowi/api@2.0.0-alpha.11

## 0.1.0-alpha.3

### Patch Changes

- 0467a05: Clean up `crowi-admin`'s output (affects `migrate` / `rebuild` / `replace` / `watcher-backfill`, and the `pnpm migrate` wrapper). The `[crowi] Loaded N plugin(s)` boot line no longer prints to stdout: in development it moves to stderr (so `crowi-admin migrate plan --json | jq` keeps working), and in production (`NODE_ENV=production`) it is suppressed entirely. Node's own `DeprecationWarning`s (e.g. `DEP0169` from a transitive dependency's `url.parse()` call) are now suppressed on every `crowi-admin` invocation, dev and prod alike. Server boot output (`pnpm dev` / the production server) is unaffected.
- Updated dependencies [abe7ca5]
- Updated dependencies [04cbd85]
- Updated dependencies [a899fdd]
- Updated dependencies [df1ce77]
- Updated dependencies [9122c85]
- Updated dependencies [708c0d5]
- Updated dependencies [05648c0]
- Updated dependencies [d680c0c]
- Updated dependencies [0d21b52]
- Updated dependencies [09d7b9c]
- Updated dependencies [fee9c9a]
- Updated dependencies [4ec60a6]
- Updated dependencies [a32204f]
- Updated dependencies [7e1c54e]
- Updated dependencies [cb3d16c]
- Updated dependencies [b0e2c76]
- Updated dependencies [3b27a67]
  - @crowi/api@2.0.0-alpha.8

## 0.1.0-alpha.2

### Minor Changes

- 89aa2b7: Split the boot-time preflight migration probe by a new per-migration `severity` (`cosmetic` | `blocking`). A `cosmetic` migration (the display-only ones — the body-rewriting `wikilink-format` / `files-url-to-attachments` / `wikilink-html-recover` and the path-relocating `relocate-reserved-api-paths`) that is still pending now only logs a warning and lets the api boot — even under the default `block` policy — while the data-integrity `user-unique-prepare` migration stays `blocking` and still refuses boot under `block` (downgradeable with `MIGRATION_PREFLIGHT_UNAPPLIED_POLICY=warn`). This fixes the deadlock where a newly written page in old wikilink syntax kept a cosmetic migration's corpus-scan probe pending forever and permanently refused the whole cluster's boot. `crowi-admin migrate list` / `migrate plan` now tag each preflight migration `[blocking]` / `[cosmetic]` so operators can judge boot-block risk (boot-layer rows, which are never boot-probed, show `—`).

### Patch Changes

- Updated dependencies [6bbbecd]
- Updated dependencies [89aa2b7]
- Updated dependencies [eb0fca1]
- Updated dependencies [06aeff5]
  - @crowi/api@2.0.0-alpha.3

## 0.1.0-alpha.1

### Minor Changes

- bcfc175: Add `crowi-admin replace url --from <url> --to <url>` for swapping a literal
  URL/host string in every page body — the fix for a v1→v2 migration that changed
  the public domain and left absolute URLs (image embeds / links) pinned to the
  old host. Page / file ids are carried over unchanged, so this is a literal host
  swap, not an id remap.

  Each match is rewritten as a new revision (auditable + revertable) while the
  page's `updatedAt` / `lastUpdateUser` / `grant` are left untouched and no
  `pageEvent` is emitted — so a bulk cleanup does not reorder "recently updated",
  notify every watcher, or auto-watch the operator onto every page. The Yjs
  snapshot is invalidated so collaborative editors rebuild from the new body.
  Supports `--dry-run`, an interactive preview/confirmation (`--yes` to skip),
  `--include-trash`, `--user <email>` (new-revision author; defaults to the oldest
  admin), and a footgun guard that refuses an empty / too-short / scheme-less
  `--from` (a bare host can corrupt longer hosts that start with it) unless
  `--force` is given. After a run, rebuild the search index with
  `crowi-admin rebuild search`; page rendering is already up to date.

### Patch Changes

- Updated dependencies [54f7df3]
- Updated dependencies [c0ca5c2]
- Updated dependencies [9a22d3c]
- Updated dependencies [bcfc175]
- Updated dependencies [82a1ed5]
- Updated dependencies [fa5733c]
  - @crowi/api@2.0.0-alpha.1

## 0.1.0-alpha.0

### Minor Changes

- a52d03f: Initial publish preparation: monorepo restructure complete (RFC-0002 →
  feature-monorepo-packages-restructure). All packages now use
  workspace: protocol internally, peerDependencies for plugin boundaries,
  shared @crowi/tsconfig presets, and a publish-ready layout under
  packages/\*.
- 6eff03b: Introduce a unified migration framework (RFC-0008) that consolidates the
  previously scattered admin operations (`migrate-wikilink`, search rebuild,
  storage copy) and the boot-time page-status backfill behind a single shared
  runner, registry, and audit log.

  What's new:

  - **Two command namespaces on one shared runner.** `crowi-admin migrate`
    (plan / apply / status / list) drives schema/data migrations, while
    `crowi-admin rebuild` (search / storage copy / renderer / backlink) drives
    idempotent rebuild tasks. Both share dry-run, progress reporting, bounded
    concurrency, SIGINT-safe interruption, and structured logging.
  - **Two-layer boot vs. preflight model.** `boot` migrations run automatically
    on startup; `preflight` migrations must be applied by an operator before
    boot. Unapplied preflight migrations are handled by
    `preflightUnappliedPolicy` (`block` = all replicas fail-fast, the default;
    `warn` = log and continue), overridable via
    `MIGRATION_PREFLIGHT_UNAPPLIED_POLICY`.
  - **page-status-default (boot)** ports the RFC-0004 page status backfill into
    the framework.
  - **wikilink-format (preflight)** ports the legacy wikilink syntax conversion
    and fixes a bug where the old `migrate-wikilink` command bypassed the
    `updatePage` path and left stale Yjs state on rewritten pages. Body rewrites
    now go through the canonical path that nulls `yjsState` / `yjsCheckpointAt`
    so collaborative editors reload the new body.
  - **User identity uniqueness enforcement.** `users.username` / `users.email`
    now carry case-insensitive (`collation {locale:'en',strength:2}`) plain
    unique indexes. Account deletion writes a per-id tombstone identity so
    deleted users no longer collide. The `user-unique-prepare` preflight
    migration deduplicates pre-existing duplicate accounts (merging references
    across all collections) so the unique index can be built safely, and E11000
    duplicate-key errors on every write path (registration, invitation accept,
    email change, `/me`, admin user edit) are now mapped to
    `USERNAME_TAKEN` / `EMAIL_TAKEN` instead of surfacing as a 500.
  - **migrationApplications audit log** records each applied migration
    (append-only, self-bootstrapping); inspection (`isPending`) remains the
    source of truth and the log is reconciled against it.

  BREAKING (CLI): the legacy command forms are removed with no compatibility
  aliases. Update operator scripts:

  - `crowi-admin migrate --only=wikilink` → `crowi-admin migrate apply --id wikilink-format`
  - `crowi-admin search rebuild` → `crowi-admin rebuild search`
  - `crowi-admin storage copy` → `crowi-admin rebuild storage copy`

- 3f937ae: Add `crowi-admin watcher backfill` for pages created before auto-watch.

  Auto-watch only materialises WATCH rows for participation going forward
  (create / edit / comment), and the notification fan-out is now watcher-only, so
  pages that predate the feature have no watcher rows and their past participants
  stop being notified. The command walks every non-redirect page and creates a
  WATCH row for its implicit notification set (creator + comment authors +
  revision authors), respecting existing IGNORE opt-outs and leaving existing
  WATCH rows untouched. Idempotent; supports `--dry-run`.

### Patch Changes

- Updated dependencies [5a775a3]
- Updated dependencies [60a3cda]
- Updated dependencies [dba0f0d]
- Updated dependencies [20e6395]
- Updated dependencies [8851242]
- Updated dependencies [097a24b]
- Updated dependencies [7fa76b5]
- Updated dependencies [ce294dd]
- Updated dependencies [a804e1c]
- Updated dependencies [f0d69c2]
- Updated dependencies [ad0cc9b]
- Updated dependencies [32f5965]
- Updated dependencies [9c55f6c]
- Updated dependencies [8bfb1fd]
- Updated dependencies [548e0c8]
- Updated dependencies [a52d03f]
- Updated dependencies [a0f4ada]
- Updated dependencies [966d133]
- Updated dependencies [6eff03b]
- Updated dependencies [f04c524]
- Updated dependencies [e7296c0]
- Updated dependencies [f568734]
- Updated dependencies [ec00876]
- Updated dependencies [1fa5a4c]
- Updated dependencies [8f12462]
- Updated dependencies [7f77407]
- Updated dependencies [d293151]
- Updated dependencies [deb6a26]
- Updated dependencies [ea2b7db]
- Updated dependencies [580a3f9]
- Updated dependencies [ee935ad]
- Updated dependencies [b8c067b]
- Updated dependencies [ab063fe]
- Updated dependencies [87f35d4]
- Updated dependencies [be5fcee]
- Updated dependencies [088f922]
- Updated dependencies [dbc4b0a]
- Updated dependencies [8e3d4bf]
- Updated dependencies [10ac192]
- Updated dependencies [56babec]
- Updated dependencies [9899d5f]
- Updated dependencies [a469da3]
- Updated dependencies [4594ad2]
- Updated dependencies [3f937ae]
  - @crowi/api@2.0.0-alpha.0
