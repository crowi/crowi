# @crowi/plugin-slack

## 0.1.3-rc.0

### Patch Changes

- Updated dependencies [669321c]
  - @crowi/plugin-api@2.1.0-rc.0

## 0.1.2

### Patch Changes

- 7361018: Update the `hono` dependency to 4.13.28, which contains fixes for reported vulnerabilities in hono. Requests whose `Content-Type` names more than one media type are now rejected with `400` instead of being handled as if the body were empty.
- e069507: Update `@slack/web-api` to 8, which no longer depends on axios. Link previews work as before. A bot token with a line break inside it is refused before anything is sent.
- Updated dependencies [7361018]
  - @crowi/plugin-api@2.0.2

## 0.1.1

### Patch Changes

- cac5b89: Update the HTML parser dependency `parse5` to 8.1.1, which fixes a reported denial of service (GHSA-wp8c-jm64-5g84: two consecutive low surrogates make the parser throw). Crowi feeds it HTML that comes from page content — HTML documents published as pages, the HTML sanitizer, and Slack link previews — so the parser is reachable from what users write. `hast-util-raw` moves to 9.2.2 so the sanitizer and the editor preview use the fixed parser too. The copy that the mail-template CSS inliner (`juice` through `cheerio`) uses stays on 7.x, because `cheerio` has no release on the fixed major yet; it only parses Crowi's own mail templates.
- @crowi/plugin-api@2.0.1

## 0.1.0

### Patch Changes

- @crowi/plugin-api@2.0.0

## 0.1.0-rc.12

### Patch Changes

- ee5ab27: Depends on the 2.x `@crowi/plugin-api` (the range follows the version published with this release), which now shares Crowi's version, so a runner installs a single copy of the plugin SDK.
- Updated dependencies [e0d7c0b]
  - @crowi/plugin-api@2.0.0-rc.43

## 0.1.0-rc.11

### Patch Changes

- 797d849: Slack link previews now show how many pages in a folder every signed-in user can read, up to 10, and use neutral wording when no preview is available.

## 0.1.0-rc.10

### Patch Changes

- 11a182d: Links to pages that not every signed-in user can read, and links to pages that do not exist, now get the same "This page is restricted or does not exist." card in Slack.
  
  Links that write a space in the page path as `+`, as copied from the browser, now resolve to their page.
- Updated dependencies [1a1213b]
- Updated dependencies [8425d17]
  - @crowi/plugin-api@1.0.0-rc.13

## 0.1.0-alpha.9

### Patch Changes

- 2b90b6c: Search follows the new page permissions, and administrators use the same search authorization as everyone else. Breaking SDK change: `SearchQueryViewer.isAdmin` is removed, the API passes the resolved authorization as `SearchQuery.authorization` (`SearchAuthorizationFilter` is exported), and a driver must declare `supportsAuthorizationFilter: true` or `GET /search` answers 503 and `/app/info` drops `search`. The Mongo, Elasticsearch and OpenSearch drivers drop their administrator bypass, filter by each page's effective policy and link claims, and report exact totals. The Elasticsearch and OpenSearch drivers index each page's effective policy, treat indexing as a no-op until the first rebuild creates the alias, refuse to write when a concrete index holds the alias name, and refuse to switch the alias after a rebuild unless every document was acknowledged.
  
  Plugins see `ctx.model('Page')` as a view that refuses generic writes, and `ctx.pageAccess.isReadableByEveryone` tells whether every signed-in user may read a page. Slack unfurls show a page's excerpt only when everyone may read it.
- Updated dependencies [2b90b6c]
  - @crowi/plugin-api@1.0.0-alpha.12

## 0.1.0-alpha.8

### Patch Changes

- e1a5c87: Slack link previews of HTML pages now show the page's `<title>` and its meta description or the start of its visible text, instead of raw HTML and CSS.

## 0.1.0-alpha.7

### Patch Changes

- 6941413: Update `follow-redirects`, which the Slack client's HTTP layer uses, to 1.16.1. Vulnerabilities had been reported in the 1.16.0 release where credentials could survive a redirect to another origin.

## 0.1.0-alpha.6

### Patch Changes

- 35aa704: Close 20 security advisories, including a critical one. Next.js moves to 16.3.3, which fixes unauthenticated remote code execution through the image optimization API when it handles AVIF files, and a second unauthenticated path that only affects Windows-hosted servers. Hono moves to 4.13.5 or later, nodemailer to 9.1.1, sharp to 0.35.4, and js-yaml to 4.3.2 on the 4.x line and 3.15.2 on the 3.x one. Three dependencies Crowi does not declare itself — svgo, baseline-browser-mapping and the 3.x js-yaml — are pinned to their patched versions, because no parent of theirs offers a version that already resolves there.
- Updated dependencies [35aa704]
  - @crowi/plugin-api@1.0.0-alpha.11

## 0.1.0-alpha.5

### Patch Changes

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

- Updated dependencies [ba38a7e]
- Updated dependencies [a334308]
  - @crowi/plugin-api@1.0.0-alpha.9

## 0.1.0-alpha.4

### Patch Changes

- 21044fc: Fix plugins disappearing from the admin sidebar. A plugin whose `adminPlacement.section` named a section the sidebar has no heading for — `auth` or `notification`, both of which the plugin contract allows — was dropped instead of placed, leaving its settings page reachable only by typing the URL. Auth-provider plugins hit this by default, since the section is inferred from `registerAuth`. Such entries now fall back to the general settings group. Google and Slack also get their real logos in the sidebar and, for Google, on the sign-in button, replacing the generic key and share glyphs.
- Updated dependencies [9a06104]
  - @crowi/plugin-api@1.0.0-alpha.7

## 0.1.0-alpha.3

### Minor Changes

- af906f7: The inbound Slack webhook URL this plugin's "Generate Slack App manifest" button generates (and that you may already have pasted into Slack's Event Subscriptions "Request URL" field) moves from `/api/v2/plugins/@crowi/plugin-slack/events` to `/api/plugins/@crowi/plugin-slack/events`, following the api-wide `/api/v2` → `/api` prefix cutover. Unlike the renderer stylesheet manifest path, this URL is not validated/normalized by the receiving API — it is purely a string an operator copies into Slack's own configuration. After upgrading `@crowi/api` past the cutover (coordinated fleet drain/restart, see the "api prefix cutover" section in the self-hosting docs), regenerate the manifest from the admin UI or manually update the Request URL in your Slack App's Event Subscriptions settings, or inbound events will 404.

### Patch Changes

- Updated dependencies [7a7394f]
- Updated dependencies [7688188]
  - @crowi/plugin-api@1.0.0-alpha.5

## 0.1.0-alpha.2

### Patch Changes

- b0e2c76: Bump dependencies to clear Dependabot security advisories (alerts #622/#623/#626-#637).

  - `sharp` 0.34.5 → 0.35.3, direct in `@crowi/api` (GHSA sharp <0.35.0). Also
    overridden repo-wide (`sharp@<0.35.3` → `0.35.3`) since Next.js pins an
    optional `sharp: ^0.34.5` dependency of its own that a Next.js version bump
    can't escape.
  - `@hono/node-server` 2.0.3 → 2.0.11, direct in `@crowi/api` (GHSA-frvp-7c67-39w9
    path traversal / GHSA-9mqv-5hh9-4cgg WS handshake DoS). Also overridden
    (`@hono/node-server@<2.0.11` → `2.0.11`) for the transitive 1.19.14
    resolution pulled in by `@modelcontextprotocol/sdk`'s own `dependencies` —
    verified crowi never imports the SDK module that requires it
    (`@hono/mcp`'s `StreamableHTTPTransport` mounts into our own existing Hono
    app/server instead), so this resolution was unreachable dead code, but the
    override closes the alert cleanly regardless.
  - `hono` bumped to 4.12.31 (within the existing `^4.12.25` range) across
    `@crowi/api` / `@crowi/api-contract` / `@crowi/plugin-api` / `@crowi/plugin-slack`.
  - `js-yaml` overridden to `3.15.0` / `4.3.0` per major line
    (`js-yaml@>=3.0.0 <3.15.0` / `js-yaml@>=4.0.0 <4.3.0`) — covers every
    transitive consumer (jest/istanbul's 3.x chain, eslint 8/9, changesets,
    the mjml/htmlnano chain, fumadocs, `@redocly/openapi-core`) plus
    `@crowi/api-contract`'s own direct `js-yaml` dependency, bumped to `^4.3.0`.
  - `svgo` and `fast-uri` overridden to `4.0.2` / `3.1.4` — their parents
    (`htmlnano`, `ajv`) already declare wide-enough ranges to permit the
    patched versions but pnpm won't re-resolve a pure-transitive package
    within an already-satisfied range without a forcing mechanism.

  The sharp 0.35 bump changed its TypeScript declarations from the old
  namespace-merged `sharp.Sharp`/`sharp.Metadata`/`sharp.OutputInfo` pattern to
  named exports; `image-display-derivative.ts` updated its type imports
  accordingly (no behavior change). It also surfaced a latent bug in this
  package's own test fixture (an ancillary PNG chunk type `padA` with a
  lowercase reserved-bit byte, which is not PNG-spec-conformant — sharp 0.34's
  bundled `spng` PNG decoder tolerated it, 0.35's `libpng`-backed decoder
  correctly rejects it); the fixture was corrected to `paDA`, no production
  code changed.

- Updated dependencies [df1ce77]
- Updated dependencies [05648c0]
- Updated dependencies [d680c0c]
- Updated dependencies [a32204f]
- Updated dependencies [b0e2c76]
  - @crowi/plugin-api@1.0.0-alpha.4

## 0.1.0-alpha.1

### Patch Changes

- 8ff0e64: Narrow the plugin SDK's trust boundary: remove `ctx.crypto` and gate `ctx.model()` behind a declared allow-list.

  BREAKING (`@crowi/plugin-api`): `PluginContext.crypto` (and the `PluginCrypto` type) is removed. It exposed the same global `CROWI_ENCRYPTION_KEY`-derived encrypt/decrypt used for core's sensitive Config and every other plugin's `@sensitive` fields, so any installed plugin could decrypt any other plugin's or core's secrets. No first-party plugin used it — the legitimate way to read a plugin's own `@sensitive` config values is unchanged: `ctx.config<T>()` already returns them transparently decrypted.

  `ctx.model(name)` now requires the plugin to declare the model in a new `CrowiPlugin.modelAccess?: string[]` field (same shape as `requires`). Calling `ctx.model()` for an undeclared model throws `Plugin '<name>' called model('<requested>') but did not declare it in 'modelAccess'.` A model listed in `modelAccess` still gets full (unrestricted) read/write access — there is no read-only mode yet. `PluginManager.activate()` validates every declared model name against the registered core models at boot and fails loudly (isolating just that plugin, same as a bad `configSchema`) on an unknown name.

  `GET /admin/plugins` now includes each plugin's declared `modelAccess` in `PluginInfo`, so an admin can audit which plugins touch which core collections.

  The four first-party plugins that call `ctx.model()` (`@crowi/plugin-search-elasticsearch`, `@crowi/plugin-search-mongo`, `@crowi/plugin-search-opensearch`, `@crowi/plugin-slack`) now declare their actual (read-only) usage: `['Page', 'Bookmark', 'User']` for the ES/OpenSearch drivers, `['Page', 'Revision']` for the Mongo driver, `['Page']` for Slack.

- b20ff59: Plugin SDK: `PluginRouteOptions.public?: boolean` is replaced by `auth?: 'public' | 'user' | 'admin'` (default `'user'`). `makePluginRouterScope` now installs `createJwtAdminRequired` — the same middleware every core `/admin/*` handler uses — for `auth: 'admin'` routes, so plugins finally have a real admin-only tier instead of only "no auth" / "any authenticated user".

  BREAKING (pre-1.0 SDK): plugins passing `{ public: true }` must switch to `{ auth: 'public' }`; the `public` field no longer exists on `PluginRouteOptions`.

  Fixes a real gap in `@crowi/plugin-slack`: its `POST /manifest` `@action` target (which returns the Slack App manifest, including the wiki's base URL and name) was documented as admin-only but was actually reachable by any authenticated non-admin user. It is now mounted with `auth: 'admin'` and returns `403 ADMIN_REQUIRED` for non-admin users. The Events API webhook keeps `auth: 'public'` (Slack's own request-signature check is its authentication).

  Also narrows `@action` annotation parsing (`schema-markers.ts`) to the two verbs a plugin route can actually be mounted on (`GET` / `POST` — `PluginRouteMethod`), so a plugin declaring `@action "..." PUT ...` / `DELETE` no longer produces a silently-dead admin-form button: `getActionAnnotation` still returns `null` for it, and `PluginManager` now logs a boot-time warning identifying the offending plugin and config field.

- Updated dependencies [336eec1]
- Updated dependencies [8ff0e64]
- Updated dependencies [b20ff59]
- Updated dependencies [d611836]
- Updated dependencies [5e857f6]
  - @crowi/plugin-api@1.0.0-alpha.3

## 0.1.0-alpha.0

### Minor Changes

- 2f70464: New `@crowi/plugin-slack`: rich link unfurling of public Crowi pages in Slack.
  Generates a Slack App manifest from admin, verifies inbound Slack request
  signatures, handles the Events API `url_verification` handshake, and unfurls
  `link_shared` for public pages (title / breadcrumb / excerpt / updated-at);
  non-public pages render a locked placeholder with no body.

### Patch Changes

- Updated dependencies [66f1de2]
- Updated dependencies [e9aad03]
  - @crowi/plugin-api@0.1.0-alpha.2
