# @crowi/cli

## 2.1.0-rc.7

### Patch Changes

- 75ded56: Includes everything released in 2.0.15. Editing together on deployments with several servers is more reliable: a page's old text no longer mixes into a new one, unsaved edits survive when one server goes down, and a save goes through after someone on another server has saved. The editor opens with the page's text while Redis is unreachable. Attaching a WAV file from Firefox or Safari, or a zip file from Windows, is no longer refused, Mermaid diagrams keep their styles, and pages no longer stay hidden after an upgrade when the search server briefly refused the index mapping.
- Updated dependencies [0c45018]
  - @crowi/api-contract@2.1.0-rc.7

## 2.1.0-rc.6

### Patch Changes

- 87c07dc: Includes everything released in 2.0.12. Moving pages together with their sub-pages is much faster, and a move interrupted partway, for example by a restart, now finishes when it is sent again instead of staying pending. Moving a page tree while keeping the page's current permissions now warns about the individual permissions of sub-pages that the move removes. The preview of `crowi-admin access-repair`'s `repoint-page` and `adopt-marker` shows how many active users can read the page under each target and whether it is readable through a link share, and names the policy of the page itself when it is too broken to be offered.
- ebc3a42: Includes everything released in 2.0.13. A move or rename that takes more than a couple of seconds no longer shows as failed: the dialog shows how many pages are done, the move continues if you close it or reload, and a move, trash, restore or permanent delete that the server stopped part-way is resumed automatically within about 90 seconds. When the server was killed while a page move or a permission change was updating the search index, the recovery listing and `crowi-admin rebuild search-work --repair` now find the pages left unreadable, so the change can be finished. On narrow screens, a folder's header shows its name in a smaller size without overlapping the buttons.
- 4b78658: Includes everything released in 2.0.14. Edits made together in the editor are no longer lost: an edit made just before closing the tab, just before a restart, or recovered after the server was killed now stays in the stored draft, and a page's text no longer appears twice. The server keeps running when Redis is unreachable or the database fails to record an edit while someone is typing. An editor that is open during the upgrade can still show the text twice once, so ask people to close the editor before you upgrade. Closing a dialog with the keyboard returns the focus to the button that opened it, a page's visibility can be changed with the Enter key again, and a user page creation that could never finish no longer stays in the admin recovery listing.
- @crowi/api-contract@2.1.0-rc.6

## 2.1.0-rc.5

### Patch Changes

- 1cb1144: Includes everything released in 2.0.10. You can now always manage your own user page and every page below it, even when the wiki-wide default permissions are narrowed; after upgrading, the server updates existing user pages in the background. A single page with broken permission information no longer stops page creation, moves and permission changes across the whole wiki, and `crowi-admin access-repair` now starts on a wiki with a page that lost its access policy. The user page of an account activated during a large permission change is now finished by the server, running a CLI command again with the `--idempotency-key` it printed no longer fails now and then, and `ws` is updated to 8.23.4, which fixes several denial-of-service vulnerabilities reported in it. Update if your server can be reached by people you do not trust.
- aa905e9: Includes everything released in 2.0.11. A permission change that took longer than the browser waits no longer shows as failed while it is still running: the permission panel and the change review screen show its progress (pages done out of all), it keeps going if you close the screen, and it continues automatically after a server restart. Saving, moving or deleting a page no longer reads every backlink in the wiki; the server adds the index it needs when it starts. `crowi-admin access-repair` no longer quietly moves a page onto wider permissions: `repoint-page` and `adopt-marker` can point a page at its own policy, and a target that may let more people read the page needs `acknowledgeWiden` in the apply request. `adopt-marker` no longer fails on ordinary pages while blocking page creation and permission changes across the wiki; a repair stopped this way by 2.0.10 is finished by `resume`, or by applying the same request with the same idempotency key.
- @crowi/api-contract@2.1.0-rc.5

## 2.1.0-rc.4

### Patch Changes

- Updated dependencies [9025b77]
  - @crowi/api-contract@2.1.0-rc.4

## 2.1.0-rc.3

### Patch Changes

- Updated dependencies [d6721ad]
  - @crowi/api-contract@2.1.0-rc.3

## 2.1.0-rc.2

### Patch Changes

- Updated dependencies [b391f24]
  - @crowi/api-contract@2.1.0-rc.2

## 2.1.0-rc.1

### Patch Changes

- @crowi/api-contract@2.1.0-rc.1

## 2.1.0-rc.0

### Minor Changes

- 6412782: `crowi` and `crowi-admin` now exit with an error when given more arguments than a command accepts, instead of silently ignoring the extra ones (for example, `crowi search foo bar` used to search for `foo` only). Quote arguments that contain spaces, and check scripts that pass extra arguments. The `crowi` CLI now requires Node.js 20 or later.
- 45322fe: HTML artifacts can now be embedded in the text of a Markdown page. Store the HTML with `crowi attach add --artifact` or the MCP tool `crowi_embed_html`, which takes the HTML directly so that AI services without other access to the wiki can use it, put the returned line in the body as its own paragraph, and it runs there in an isolated sandbox, with buttons to open it full screen and to reload it. The HTML is validated at upload by the artifact rules, is limited to 256 KiB, and needs artifact delivery to be configured on the server.
- c4ee9ae: Administrators can now set the wiki's page-organization guidelines (where and under what names pages are created) from the new "Page guidelines" admin screen. AI assistants connected through MCP receive them when they connect and can re-read them with the new `crowi_get_wiki_guidelines` tool, and `crowi guidelines` prints them in the CLI. A wiki that has not set any keeps the built-in default.
- 29ec2ba: AI agents and scripts can read a long markdown page one section at a time. `crowi toc <path-or-id>` lists the page's headings with their anchorIds and `crowi section <path-or-id> <anchor>` prints just that section, and the MCP tools `crowi_get_toc` and `crowi_get_section` do the same, backed by the new `GET /pages/section` route. Both refuse artifact (HTML) pages with the new `PAGE_CONTENT_TYPE_UNSUPPORTED` error, and a missing anchor answers `PAGE_SECTION_NOT_FOUND`.

### Patch Changes

- 73f3f28: Writing to a page someone is editing no longer reloads their editor. When an AI agent (MCP), the CLI or the API updates such a page, only that change is merged into the document being edited, unsaved typing stays, and the result is saved as one revision. A change that overlaps unsaved edits is refused with the new 409 `PAGE_LIVE_EDIT_CONFLICT` (`crowi update --force` does not override it); since reading the page again does not show those edits, the error names the lines being edited and the revision they are numbered in (also in `details`), so the change can be sent again around them, and a change that was applied but could not be saved answers the new 503 `PAGE_LIVE_WRITE_NOT_SAVED`, which is safe to send again. The editor shows such a write as it lands: the changed text is coloured in the writer's colour for 10 seconds with a name tag such as "alice's Claude Code", a notice says how many places changed and offers to show them, and the AI appears among the people on the page for 3 minutes. When an AI reads a page over MCP while its own user has that page open in the editor, only that user sees it among the people on the page.
- Updated dependencies [73f3f28]
- Updated dependencies [6d770cc]
- Updated dependencies [45322fe]
- Updated dependencies [b7a4707]
- Updated dependencies [eb294f6]
- Updated dependencies [c4ee9ae]
- Updated dependencies [29ec2ba]
  - @crowi/api-contract@2.1.0-rc.0

## 2.0.15

### Patch Changes

- Updated dependencies [79990f9]
- Updated dependencies [7f9dbf7]
  - @crowi/api-contract@2.0.15

## 2.0.14

### Patch Changes

- @crowi/api-contract@2.0.14

## 2.0.13

### Patch Changes

- Updated dependencies [ea8c7c5]
  - @crowi/api-contract@2.0.13

## 2.0.12

### Patch Changes

- Updated dependencies [fbb0bda]
  - @crowi/api-contract@2.0.12

## 2.0.11

### Patch Changes

- Updated dependencies [ca3a980]
- Updated dependencies [e4d0d08]
  - @crowi/api-contract@2.0.11

## 2.0.10

### Patch Changes

- 18867fa: Running a command again with the `--idempotency-key` it printed no longer fails with "argument missing" now and then. The generated key could start with `-`, which the command line read as another option.
- Updated dependencies [3bb2d88]
  - @crowi/api-contract@2.0.10

## 2.0.9

### Patch Changes

- Updated dependencies [2eb4ca9]
  - @crowi/api-contract@2.0.9

## 2.0.8

### Patch Changes

- 5ad90ba: Listing your bookmarks (`GET /api/bookmarks/me`), adding one (`POST /api/bookmarks`) and rendering a preview (`POST /api/pages/preview`) now need the `pages:read` scope, the first two in addition to their bookmark scope. A token that holds only `bookmarks:read` or `bookmarks:write` is refused there with `INSUFFICIENT_SCOPE`. Browser sessions are unaffected, and the `crowi bookmark` commands now name both scopes when they ask you to log in again.
- Updated dependencies [8e5d68a]
  - @crowi/api-contract@2.0.8

## 2.0.7

### Patch Changes

- @crowi/api-contract@2.0.7

## 2.0.6

### Patch Changes

- @crowi/api-contract@2.0.6

## 2.0.5

### Patch Changes

- @crowi/api-contract@2.0.5

## 2.0.4

### Patch Changes

- @crowi/api-contract@2.0.4

## 2.0.3

### Patch Changes

- 685302b: `crowi rm` and `crowi mv` now say to run the command with `--preview` first when the wiki requires a review and no `--preview-token` was given, instead of reporting that the preview is stale.
- Updated dependencies [a316de1]
- Updated dependencies [4d230f5]
  - @crowi/api-contract@2.0.3

## 2.0.2

### Patch Changes

- e9e09b6: `crowi mv` now says the page was not found when the page to move does not exist, instead of suggesting that the Crowi instance is too old.
- Updated dependencies [7361018]
  - @crowi/api-contract@2.0.2

## 2.0.1

### Patch Changes

- Updated dependencies [cac5b89]
  - @crowi/api-contract@2.0.1

## 2.0.0

### Patch Changes

- @crowi/api-contract@2.0.0

## 1.0.0-rc.13

### Patch Changes

- 5d4733e: Suspended users' past contributions now show their usual name and avatar in page history and everywhere else, and deleted users' contributions show as "Deleted user" with a neutral avatar and no name, email, image or profile link outside the admin screens.
- Updated dependencies [5d4733e]
  - @crowi/api-contract@2.0.0-rc.42

## 1.0.0-rc.12

### Patch Changes

- ed12407: Token scopes now also apply to attachment delivery, bookmarks, user pages, recently viewed pages and your own Role list (which now requires `pages:read`), so a token limited to other scopes can receive `403 INSUFFICIENT_SCOPE` there; adding a bookmark returns the page as a list row. A token without `profile:read` no longer receives your email address from the signed-in user endpoint.
- Updated dependencies [cea7bcf]
- Updated dependencies [1a1213b]
- Updated dependencies [ed12407]
  - @crowi/api-contract@2.0.0-rc.34

## 1.0.0-alpha.11

### Major Changes

- 2b90b6c: API, CLI and MCP clients can see and work with the new page permissions. New routes under `/pages/{pageId}/access/*`, `/admin/roles`, `/admin/access/*`, `/me/roles` and `/access/me` serve the page Access panel, Role administration and your own Roles, and `GET /app/info` reports `authorityMode`. Page reads (`GET /pages`, `GET /pages/list`, `GET /pages/children`, `GET /search`) carry `access` for each page with your account's level, the level your credential's scopes reach and six operations (read, comment, edit, revert, attachments, policy change), or `null` when it is unknown; the MCP read tools and `crowi get --json` carry the same field. `GET /access/me`, `crowi access me` and the `crowi_get_my_access` MCP tool list your Roles, your level at the wiki default and the readable pages whose own policy names you, and `crowi whoami` and the `crowi_whoami` MCP tool report the credential the server saw.
  
  Updating a page or restoring a revision you can read but not edit answers `403 PAGE_NOT_GRANTED` with `details.requiredLevel: "edit"`, a missing scope answers `403 INSUFFICIENT_SCOPE`, and the CLI and MCP tools show the required level. AI agents change permissions by proposal: `crowi access plan|apply|status|restore-plan`, `crowi roles plan` and matching MCP tools store a change that a person approves on the Web, using the new explicit scopes `page-access:propose`, `roles:read` and `roles:propose`, which existing tokens and the `read` / `write` umbrellas do not include, so log in again with every scope you need (MCP needs a new personal access token).
  
  Moves, trash, restore and permanent delete gain preview routes (`/pages/move-preview`, `/pages/trash-preview`, `/pages/restore-preview`), optional `previewToken`, `strategy` and confirmation fields, `Idempotency-Key`, a `202 pending` answer and new 409 codes; `crowi mv` / `crowi rm` and the MCP tools take the same options. Page creation may answer `202 pending` and is resumed or cancelled by id (`crowi create --resume` / `--cancel`).
  
  Breaking: `PUT /pages` no longer accepts `grant`, and create and update bodies reject unknown fields; `crowi update` / `crowi edit` and the MCP update tool send the body only. A token can no longer change a page policy, set a password or change an email. Under the new permissions `PUT /pages/grant` and a creation with a non-public grant answer `409 AUTHORIZATION_FROZEN`. Stop every API replica and start them on the same build when upgrading.

### Patch Changes

- Updated dependencies [2b90b6c]
- Updated dependencies [2b90b6c]
  - @crowi/api-contract@2.0.0-alpha.33

## 1.0.0-alpha.10

### Minor Changes

- 7341776: Added `crowi diff <path-or-id> --file <file>`, which compares a page's latest body with a local file (ignoring the number of trailing newlines) and exits 1 with a unified diff when they differ; `crowi get` no longer adds an extra blank line after a body that already ends with a newline.

### Patch Changes

- @crowi/api-contract@2.0.0-alpha.28

## 1.0.0-alpha.9

### Patch Changes

- f8fc038: Page list rows (page lists, bookmarks, profile pages, search results and recently viewed pages) no longer load or return the latest revision's body, rendered AST and metadata, which makes long lists lighter and faster. The revision object is still present on each row with its id, path, author and content type; fetch the page itself to read its body. The portal page shown above a list is unchanged, and `crowi recent --json` and `{{revision.body}}` templates no longer include the body.
- Updated dependencies [2f353d3]
- Updated dependencies [52a2d23]
- Updated dependencies [f8fc038]
  - @crowi/api-contract@2.0.0-alpha.25

## 1.0.0-alpha.8

### Minor Changes

- 24e3fcf: Artifact authors now get the link rules before they write and a fixed correction message when a save is refused. The MCP write tools describe the allowed link forms, the query and reserved-route bans, and the `%25` spelling for a literal percent sign, and a rejection carries an optional `diagnosticCode` that REST, MCP and the CLI show the same way. An absolute link to a reserved route is now refused at save time, which also applies when restoring an older revision that contains one; the web "restore this revision" action now shows the rejection reason together with how to fix the body through MCP or the CLI and save it with the current revision ID.
- 885d09f: Add `crowi recent` to list the pages you can read in order of last update, newest first, without a search query or a search plugin. `--prefix <path>` narrows the list to pages whose path literally starts with the given text (case-sensitive, no regular expressions), and `--limit` / `--offset` page through it. The list endpoint `GET /api/pages/list` gains the matching `path_prefix` query and an `appliedPathPrefix` response field; the CLI refuses to print a prefix result the server did not confirm, so an older server fails clearly instead of returning an unfiltered list.

### Patch Changes

- Updated dependencies [24e3fcf]
- Updated dependencies [8e845a1]
- Updated dependencies [885d09f]
- Updated dependencies [0978619]
- Updated dependencies [9b81e1d]
  - @crowi/api-contract@2.0.0-alpha.24

## 1.0.0-alpha.7

### Minor Changes

- 970a8d0: MCP tools and the `crowi` CLI can now write and read HTML artifact pages (RFC-0020). `crowi_create_page` / `crowi_update_page` accept an optional `content_type: 'markdown' | 'artifact'` field, and their results — along with `crowi_get_page` / `crowi_get_revision` — report a page or revision's `content_type`. `crowi create` / `crowi update` gained a matching `--type <markdown|artifact>` flag (never inferred from a file extension or body content), `crowi get --json` reports `contentType`, and `crowi edit` opens an `.html` temp file for an artifact page while preserving its kind on save. A rejected artifact write is now shown with the server's rule identifier, reason, and (when applicable) offending target — via the CLI's exit code 6 and an enriched message, and via MCP's `isError` result text and `structuredContent`. All of this is additive: an existing MCP or CLI caller that never passes `content_type` / `--type` keeps behaving exactly as before.

### Patch Changes

- 35d7ed2: Fix `crowi mv` and `crowi rm` (without `--completely`), which always failed with a missing-Idempotency-Key error since the server started requiring that header on rename and soft-delete requests. Both commands now generate a key automatically and attach it to the request, and `rm --force` reuses the same key across its revision-conflict retry. `rm --completely` was never affected by this bug (the hard-delete path never reads the header); it now also sends a key for consistency, though the hard-delete path still does not act on it.
- Updated dependencies [0a8bff6]
- Updated dependencies [0fef93e]
- Updated dependencies [bee7d66]
  - @crowi/api-contract@2.0.0-alpha.21

## 1.0.0-alpha.6

### Patch Changes

- e0dd589: Migrate the last 4 eslintrc-based configs (the repo root, `@crowi/api`, `@crowi/collab`, `@crowi/plugin-search-mongo`) to flat config (`eslint.config.mjs`), so every workspace in the repo now lints through the same config format that `@crowi/web` and `@crowi/site` already used. `eslint` itself moves into the pnpm catalog at `^9.39.5`, so all 7 linted workspaces share one version instead of the previous 8.57.1/9 split.

  This is dev tooling only — no runtime behavior, public type, or API shape changes. Every workspace's lint output was diffed line-by-line against the pre-migration baseline and came back identical (0 errors, same warnings, same files, same line numbers), including `@crowi/api`'s guard rules that block ad hoc test-file DB connections and direct Redis `.duplicate()` calls outside the one helper that installs an error listener first — those guards were restructured from 3 eslintrc override blocks down to 2 flat-config entries (flat config turned out to share eslintrc's "later config replaces, not merges, a repeated rule key" behavior, so the restructuring is a smaller version of the same workaround, not a different one) and their existing regression test (`packages/api/src/test/eslint-db-guard.test.ts`) still passes unmodified assertion-for-assertion, now driving the real flat config via ESLint's Node API with `cwd`-only discovery instead of the removed `useEslintrc` option.

  `eslint` stays on the 9.x series rather than moving to 10: `eslint-config-next` (used by `@crowi/web` and `@crowi/site`) pins `eslint-plugin-react`, whose latest release (7.37.5) calls two APIs ESLint 10 removed outright, so linting a `.tsx` file crashes rather than warns. There is currently no published `eslint-config-next` release that resolves this. Flat config is unaffected by that gap — ESLint 9 already reads it natively — so this migration removes eslintrc from the repo entirely without waiting on the upstream fix; bumping to ESLint 10 later is a single catalog version change once `eslint-plugin-react` supports it.

- ba38a7e: Upgrade `jest` / `@types/jest` / `jest-environment-node` from the 29.x series to 30.5.0 / 30.0.0 / 30.5.0 across the 16 workspaces that share these versions through the pnpm catalog. `ts-jest` stays on 29.4.12 (already accepts `jest@^30`) and `packages/web`'s vitest stack is untouched — this is a test-tooling-only change with no observable behavior difference for users of any of these packages.

  `@crowi/api`'s three custom Jest extension points (the `CrowiEnvironment` test environment's `handleTestEvent`, the `FailureTaxonomyReporter`'s `onTestResult`/`onRunComplete`, and `globalSetup`'s MongoDB connection resolution) were individually verified against jest 30 and continue to work unchanged, as does the `--no-sparkplug` Node 24 V8 workaround the api's test script depends on.

- a334308: Upgrade TypeScript 5.8 → 6.0 across the whole workspace catalog, plus the two tools whose own peer ranges gated it: `ts-jest` 29.3 → 29.4 (the current version still excluded TS 6) and `@typescript-eslint` 6.21 → 8.68 (moved into the catalog so all five workspaces that declare it directly stay in lockstep). `eslint` itself is untouched, jest stays on the same major, and TypeScript 7 (a native/Go rewrite still landing ecosystem-wide support) is out of scope — this bump is the sanctioned bridge release for that eventual move.

  Runtime behavior and every public type/API shape are unchanged; the generated `.d.ts` output was diffed against the pre-upgrade build across all 316 declaration files and the only differences found were union-member reordering (an internal declaration-emitter artifact, byte-identical content once sorted) with zero content changes.

  Two compiler-level fallouts were absorbed without weakening `strict` or any other type-safety setting:

  - TS 6 hard-errors on two now-deprecated `tsconfig` options that will disappear in TS 7 (`moduleResolution: "node"` and any `baseUrl`, the latter also implicitly injected by `tsup`'s own declaration bundler on every workspace that ships a `.d.ts`). The shared `tsconfig/base.json` now sets `ignoreDeprecations: "6.0"`, which is TypeScript's own documented bridge flag for this exact transitional release; actually migrating off these options is real resolution-strategy work that belongs with the eventual TS 7 move, not this version bump.
  - TS 6 stopped auto-including `@types/*` packages for workspaces using `moduleResolution: "bundler"` unless a tsconfig's `types` array names them explicitly. Several `library.json`-based packages picked up this newly-required `types: ["node"]` / `types: ["jest", "node"]`, matching the explicit-`types` convention several sibling packages (`svg-sanitize`, `admin-cli`, the search plugins, etc.) already used for the same reason.

  `@typescript-eslint` 8's `recommended` preset also added `no-require-imports` (superseding the deprecated `no-var-requires` most call sites already had a justified `eslint-disable` comment for) and tightened `no-empty-object-type` against empty `interface X extends Y {}` declarations. Every new diagnostic was resolved individually: existing suppression comments were extended to cover the new rule name, a handful of genuinely dead/redundant `require()` calls were deleted, two `require()` calls were converted to static imports, and three `Pick<...>`-only marker interfaces became plain type aliases (a mechanical, meaning-preserving rewrite, not a design change).

  `@crowi/web` and `@crowi/site` lint through `eslint-config-next`, which bundles its own `typescript-eslint` dependency rather than reading the workspace catalog. That bundled copy (8.53.0) declared `typescript: >=4.8.4 <6.0.0`, a TS6-excluding range. A `pnpm.overrides` entry (`"typescript-eslint@<8.68.0": "8.68.0"`) forces it to the same 8.68.0 already used directly by the five workspaces above, whose peer range (`>=4.8.4 <6.1.0`) accepts TS 6. No new lint errors surfaced in either workspace after the bump.

  One TS6-excluding tool remains in the graph with no available fix: `openapi-typescript` 7.13.0 (used only by `@crowi/api-contract`'s dev-time OpenAPI-types codegen script, `scripts/generate-openapi-types.ts`) declares `typescript: ^5.x`, and 7.13.0 is still the latest release. This surfaces only as a non-fatal `pnpm install` peer-dependency warning — pnpm does not fail installs on unmet peers by default, and the tool isn't part of `type-check` / `build` / `test` / `lint`. It was verified functionally: `pnpm --filter @crowi/api-contract generate` runs clean under TS 6, and `pnpm check:openapi` confirms the regenerated artifacts are byte-identical to the committed ones. Revisit once openapi-typescript ships a TS6-compatible release.

- Updated dependencies [a334308]
  - @crowi/api-contract@2.0.0-alpha.18

## 1.0.0-alpha.5

### Patch Changes

- ee76fb4: Two or more processes refreshing the same OAuth refresh token at nearly the same time no longer forces a re-login. The server now suppresses rotation-reuse-chain revocation for a short grace window (default 60s, tunable via `OAUTH_REFRESH_REUSE_GRACE_MS`, `0` restores the previous immediate-revocation behavior) after a token is rotated away, while still returning the exact same `400 invalid_grant` response and never issuing a token on the suppressed path — reuse outside the window, and explicit `POST /oauth/revoke` calls, still revoke the whole chain exactly as before. The CLI (`crowi`) now recovers automatically on the losing side of such a race: when a refresh fails, it re-reads the locally stored profile and retries once with the refresh token a concurrent `crowi` process already rotated to, instead of surfacing a spurious session-expired error.
- Updated dependencies [c1cb3d5]
  - @crowi/api-contract@2.0.0-alpha.15

## 1.0.0-alpha.4

### Minor Changes

- 8e881d0: The server now publishes its upload policy at `GET /attachments/upload-policy` (allowed MIME types, extension-to-MIME hints, and per-route size limits), so clients no longer have to guess what an instance accepts. `@crowi/cli`'s `attach add` fetches (and caches per profile) this policy before uploading and rejects an oversized file or a disallowed type locally, instead of waiting for a 413/415 round trip; against an older server that lacks the endpoint (404), it falls back to its built-in extension table exactly as before, so nothing regresses. Profile picture uploads (`POST /me/picture`) now resolve the effective MIME type from the filename when the client doesn't declare a `Content-Type` (the same fallback already used by attachment uploads), so CLI, curl, and MCP clients can finally set a profile picture without declaring one. Profile picture acceptance also moves from an unbounded `image/*` pattern to the same finite image-type allow-list attachments use, plus a 5MB size cap matching the web client's existing crop-dialog guard; a declared `image/*` type outside that list (e.g. `image/tiff`) or a file over 5MB is now rejected, which it previously was not.

### Patch Changes

- 5096980: Attachment uploads now share a single 50 MB size limit across the "Attach file" button, editor paste, and drag-and-drop — previously these disagreed (100 MB / 10 MB / 50 MB respectively), and the paste limit in particular did nothing to bound memory usage since the request body was already fully buffered before it was checked. Operators can lower the limit with the new `CROWI_UPLOAD_MAX_BYTES` environment variable (a value above 50 MB is clamped to 50 MB, since the limit is also the per-upload memory budget); see the environment variables table in the configuration docs. `GET /attachments/upload-policy` now reports this single limit as `maxBytes.attachment` (the separate `paste`/`dnd` figures are gone), and the editor upload request no longer sends an `intent` field — the web drag-and-drop handler now reads its size ceiling from this policy response instead of a hard-coded constant. If a reverse proxy sits in front of crowi and rejects an upload with its own (smaller) body-size limit before the request reaches the api, the web editor and the `crowi attach add` CLI command now recognize that the rejection didn't come from crowi itself and tell the user to check the proxy configuration instead of reporting crowi's own limit; the deployment docs gained a section on setting the proxy's body-size limit (nginx defaults to 1 MB) to a margin above crowi's own limit, since an exact match can still reject a request crowi would have accepted.
- Updated dependencies [cb0608a]
- Updated dependencies [8e881d0]
- Updated dependencies [5096980]
  - @crowi/api-contract@2.0.0-alpha.14

## 1.0.0-alpha.3

### Patch Changes

- f855266: `crowi attach download <id>` downloads one attachment — to a file with `-o`, or to stdout so it can be piped. `crowi attach list` now prints the attachment id at the start of each row, which is what the new command takes. It is served by a new `GET /api/attachments/{id}/download`, a strict counterpart to the delivery routes an embedded `<img>` uses: those answer a missing attachment with the placeholder image and a `200`, which a client extracting bytes cannot tell apart from the real file, whereas this route returns `404` for both a missing record (`ATTACHMENT_NOT_FOUND`) and a missing stored object (`FILE_MISSING`). The CLI also validates the response before writing anything, and removes a partial file if the transfer is cut short, so a saved file is always the whole attachment.
- 070844f: `crowi --version` now reports the version you actually have installed. It printed a hardcoded `0.1.0-dev` — the string the package was scaffolded with — for every release since, so the one command you run to answer "what version are you on?" could not answer it.
- Updated dependencies [9a06104]
- Updated dependencies [0b2656a]
- Updated dependencies [0b62bc0]
  - @crowi/api-contract@2.0.0-alpha.13

## 1.0.0-alpha.2

### Minor Changes

- 52b3556: The global flags (`-p, --profile <alias>`, `--url`, `--token`, `--json`, `-q`) now appear in every subcommand's `--help` under a "Global Options" heading, so `crowi login --help` finally tells you `--profile` exists. The flags themselves are unchanged: they have always been accepted either before or after the command name (`crowi login <url> --profile work` and `crowi --profile work login <url>` both work), with the later occurrence winning when given on both sides. Added `crowi profiles use <alias>` to switch the current/default profile — an unknown alias leaves the config untouched and exits with code `4`. `crowi profiles` now also prints a stderr-only hint on how to switch the current profile; the `--json` output shape is unchanged.

### Patch Changes

- Updated dependencies [d4342cd]
- Updated dependencies [c5f243a]
- Updated dependencies [8b42663]
- Updated dependencies [f6a3ffe]
  - @crowi/api-contract@2.0.0-alpha.12

## 1.0.0-alpha.1

### Major Changes

- ce69b4a: BREAKING: the public API namespace moves from `/api/v2` to `/api`. `v2` never
  carried real version-negotiation meaning (contracts are root-relative, the
  segment was stripped verbatim at the listener boundary), and Crowi 2.0 has no
  production deployments and no parallel API generations left to protect — see
  `docs/rfcs/0006-hono-integration.md` for the framework migration that made the
  old `/api/v2/*` HTTP shape a fixed point in the first place. There is no
  server-side alias or redirect for `/api/v2/*`: after upgrading, every request
  to the old prefix returns a plain 404.

  **MCP clients** (Claude Desktop, Codex CLI, or any other client with a Crowi
  MCP server URL configured directly — including anyone who followed the
  "MCP setup" card on the user settings page before this release) must update
  the endpoint from `<host>/api/v2/mcp` to `<host>/api/mcp`. Existing PAT /
  OAuth credentials are unaffected — only the connection URL changes.

  **`@crowi/cli` users** must upgrade to this release (or later) in the same
  deploy as the api. An un-upgraded CLI will 404 against the new listener; on
  `crowi logout`, the CLI now also warns (rather than silently succeeding) when
  the cached OAuth revoke endpoint returns a non-2xx status, since local
  credentials are removed regardless — re-run `crowi login` or ask an
  administrator to revoke the stale token server-side.

  **Operators running multiple api replicas** must treat this as a coordinated
  fleet cutover, not a normal one-at-a-time rolling restart: the old and new
  listeners cannot interpret each other's prefix, so any deploy topology that
  lets old and new api replicas serve traffic at the same time causes 404s for
  whichever client hits the "wrong" generation. Stop all api replicas and start
  them back up together on the new version (or cut a blue/green fleet over as a
  single step), and use the preflight check (`GET /api/openapi.json` returns
  200, `GET /api/v2/openapi.json` returns 404 on every replica before accepting
  traffic) documented in the new "api prefix cutover" section of
  `operations/self-hosting`. Single-instance deployments (including local dev)
  are unaffected by this requirement — there is only one replica, so old/new
  never coexist.

  Everything else about the HTTP surface is unchanged: route paths, request/
  response shapes, auth, and scopes are identical under the new prefix. Browser
  users see no visible change (the web app talks in same-origin relative paths
  and picks up the new base URL on next build), except that a tab left open
  since before the cutover will 404 on API calls until reloaded. Attachment /
  avatar URLs already embedded in page bodies keep resolving via permanent
  canonicalization on both the server (attachment lookup) and the web client
  (display-time URL rewrite) — no database migration is required or performed.

### Patch Changes

- e2c5eed: `crowi attach add` now declares the file's media type when uploading, so an uploaded image is stored as an image instead of `application/octet-stream`. Previously the multipart part carried no type, and since attachment delivery only serves an allow-listed type inline, a PNG uploaded through the CLI came back as a download. Attachments already uploaded keep their recorded `application/octet-stream` type — re-upload them to correct it.
- Updated dependencies [ce69b4a]
- Updated dependencies [4736e06]
- Updated dependencies [7a7394f]
  - @crowi/api-contract@2.0.0-alpha.11

## 0.1.0-alpha.0

### Minor Changes

- 6a78e18: Add `@crowi/cli`, the end-user command-line interface for Crowi (RFC-0012). The
  `crowi` binary talks to a Crowi server over HTTP and is distinct from
  `@crowi/admin-cli`, which connects directly to MongoDB for operators.

  Authentication uses the first-party public OAuth client (RFC-0010) with PKCE —
  no client secret. Three login flows are supported: browser authorization-code
  over an ephemeral loopback redirect (default), the device-authorization grant
  for headless / SSH sessions (`--device`), and storing a pre-issued personal
  access token directly. Tokens are persisted as plain JSON at
  `~/.config/crowi/contexts.json` (honouring `$XDG_CONFIG_HOME`) with file mode
  `0600`, and a 401 transparently triggers a single coalesced refresh + retry.
  Multiple servers / accounts are managed as named profiles.

  Commands cover reading (`search`, `get`/`cat`, `ls`), writing (`create`,
  `edit`, `update`, `mv`, `rm` — with optimistic-lock conflict handling that
  aborts by default and only overwrites with `--force`), and, behind their own
  OAuth scopes, `comment`, `attach`, `bookmark`, `watch`, and `open`. Outgoing
  arguments are validated against the shared request contracts before any call
  leaves the machine, while responses are parsed leniently so the CLI tolerates
  version drift across self-hosted instances; it reads the `GET /api/v2/app/info`
  version / capability signal to warn (never refuse) on skew and to pre-empt
  disabled features. `--json` and `--template` output make commands scriptable,
  `crowi completion <bash|zsh|fish>` emits shell completions, and
  `pnpm --filter @crowi/cli build:binary` produces a standalone single-file
  executable.

### Patch Changes

- Updated dependencies [0e9a07c]
  - @crowi/api-contract@2.0.0-alpha.1
