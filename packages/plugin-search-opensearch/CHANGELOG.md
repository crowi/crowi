# @crowi/plugin-search-opensearch

## 0.1.2-rc.0

### Patch Changes

- Carry the changes released in 0.1.1-rc.0 over 0.1.1.
- @crowi/plugin-api@2.1.0-rc.7

## 0.1.1-rc.0

### Patch Changes

- Updated dependencies [669321c]
  - @crowi/plugin-api@2.1.0-rc.0

## 0.1.1

### Patch Changes

- f293180: Fixed pages staying hidden after an upgrade when Elasticsearch or OpenSearch briefly refused to update the index mapping. The server now tries again by itself, sends the mapping once instead of once per page, and logs the kind of failure.
- Updated dependencies [f293180]
  - @crowi/plugin-api@2.0.15

## 0.1.0

### Patch Changes

- @crowi/plugin-api@2.0.0

## 0.1.0-rc.10

### Patch Changes

- ee5ab27: Depends on the 2.x `@crowi/plugin-api` (the range follows the version published with this release), which now shares Crowi's version, so a runner installs a single copy of the plugin SDK.
- Updated dependencies [e0d7c0b]
  - @crowi/plugin-api@2.0.0-rc.43

## 0.1.0-rc.9

### Patch Changes

- 12b0f7c: Searching within a page tree on Elasticsearch or OpenSearch now matches the tree path literally. A tree path containing `*`, `?` or a backslash no longer returns pages from a different tree.
- Updated dependencies [d80a331]
  - @crowi/plugin-api@1.0.0-rc.14

## 0.1.0-rc.8

### Patch Changes

- c722382: Speed up searches on wikis with long pages: building the result excerpts no longer needs to re-analyze each matching page body, because the index now stores text offsets for bodies.
  
  To get the speed-up, rebuild the search index once after upgrading with `crowi-admin rebuild search`. Until then search keeps working as before, at the previous speed. The rebuilt index is larger than the old one, and both exist side by side while the rebuild runs.

## 0.1.0-rc.7

### Patch Changes

- 1a1213b: Link-share URLs now carry an unguessable key, and only the people who manage the share can see it, replace it, and remove participants. URLs handed out before this release no longer admit new people, and turning link sharing off removes those who joined. On wikis using the new page permissions, rebuilding the search index is recommended.
- Updated dependencies [1a1213b]
- Updated dependencies [8425d17]
  - @crowi/plugin-api@1.0.0-rc.13

## 0.1.0-alpha.6

### Minor Changes

- 2b90b6c: Search follows the new page permissions, and administrators use the same search authorization as everyone else. Breaking SDK change: `SearchQueryViewer.isAdmin` is removed, the API passes the resolved authorization as `SearchQuery.authorization` (`SearchAuthorizationFilter` is exported), and a driver must declare `supportsAuthorizationFilter: true` or `GET /search` answers 503 and `/app/info` drops `search`. The Mongo, Elasticsearch and OpenSearch drivers drop their administrator bypass, filter by each page's effective policy and link claims, and report exact totals. The Elasticsearch and OpenSearch drivers index each page's effective policy, treat indexing as a no-op until the first rebuild creates the alias, refuse to write when a concrete index holds the alias name, and refuse to switch the alias after a rebuild unless every document was acknowledged.
  
  Plugins see `ctx.model('Page')` as a view that refuses generic writes, and `ctx.pageAccess.isReadableByEveryone` tells whether every signed-in user may read a page. Slack unfurls show a page's excerpt only when everyone may read it.

### Patch Changes

- 70c8af0: The search plugins now use the configured index name when the connection URL does not name an index. Before, a URL without a path always used the index `crowi`, so two wikis sharing one cluster with different index names wrote into the same index. A deployment whose URL has no path and whose index name is set to something other than `crowi` was in fact using `crowi`: after upgrading, stop the api and run `crowi-admin rebuild search` to build the index under the configured name (the old `crowi-*` indices are left in place for you to remove), or add `/crowi` to the URL to keep using the old index.
- Updated dependencies [2b90b6c]
  - @crowi/plugin-api@1.0.0-alpha.12

## 0.1.0-alpha.5

### Patch Changes

- 0a8bff6: Viewing an HTML artifact page (RFC-0020) now reads and operates like the rest of Crowi instead of standing out as a special case. The whole page column — title, page actions, body, comments, backlinks, and attachments — widens to use the space the table-of-contents rail would otherwise occupy, and the app header widens to match. The page menu drops "Copy markdown" and "Make this a portal" (neither means anything for HTML) and replaces "Download markdown" with "Download HTML", which always saves the file as a browser download rather than opening it; history, rename, delete, like, watch, share, and comments all still work exactly as they do on a Markdown page. Page lists, the sidebar tree, and search suggestions mark an artifact page with a small icon next to its title (not a status pill, since being an artifact is a permanent trait of the page, not a temporary state).

  Search treats an artifact page's HTML body as non-text: it is excluded from the search index on every backend (the built-in MongoDB search, Elasticsearch, and OpenSearch), so a keyword that only appears inside the markup will not match it, and a result row for it only ever shows a snippet when its path is the match. The page itself is still fully findable by its path and title.

## 0.1.0-alpha.4

### Patch Changes

- ba38a7e: Upgrade `jest` / `@types/jest` / `jest-environment-node` from the 29.x series to 30.5.0 / 30.0.0 / 30.5.0 across the 16 workspaces that share these versions through the pnpm catalog. `ts-jest` stays on 29.4.12 (already accepts `jest@^30`) and `packages/web`'s vitest stack is untouched — this is a test-tooling-only change with no observable behavior difference for users of any of these packages.

  `@crowi/api`'s three custom Jest extension points (the `CrowiEnvironment` test environment's `handleTestEvent`, the `FailureTaxonomyReporter`'s `onTestResult`/`onRunComplete`, and `globalSetup`'s MongoDB connection resolution) were individually verified against jest 30 and continue to work unchanged, as does the `--no-sparkplug` Node 24 V8 workaround the api's test script depends on.

- Updated dependencies [ba38a7e]
- Updated dependencies [a334308]
  - @crowi/plugin-api@1.0.0-alpha.9

## 0.1.0-alpha.3

### Minor Changes

- c5f243a: Admins now see a non-blocking warning banner (on every wiki page and in `/admin/plugins`) when the currently selected storage or search driver is missing configuration it needs to actually work — such as the S3 bucket name, or the Elasticsearch/OpenSearch cluster URL — so misconfiguration is caught before it causes an upload or search failure instead of only surfacing as a 500 later.

  - New `CrowiPlugin.readiness` SDK declaration lets a plugin state which of its own config fields must be set once a specific driver is selected; `@crowi/plugin-storage-aws-s3` (`bucket`), `@crowi/plugin-search-elasticsearch`, and `@crowi/plugin-search-opensearch` (`url`) declare it.
  - New admin-only `GET /admin/plugins/readiness` endpoint reports only the plugin name, its admin placement, and the unset field names — never the actual config value, URL, or any secret.
  - The wiki header and the `/admin/plugins` list link straight to the affected plugin's config screen; saving the missing field clears the warning on the next refetch.
  - Non-admins never see the banner and never trigger the readiness request.

### Patch Changes

- Updated dependencies [c5f243a]
- Updated dependencies [8b42663]
  - @crowi/plugin-api@1.0.0-alpha.6

## 0.1.0-alpha.2

### Patch Changes

- 8ff0e64: Narrow the plugin SDK's trust boundary: remove `ctx.crypto` and gate `ctx.model()` behind a declared allow-list.

  BREAKING (`@crowi/plugin-api`): `PluginContext.crypto` (and the `PluginCrypto` type) is removed. It exposed the same global `CROWI_ENCRYPTION_KEY`-derived encrypt/decrypt used for core's sensitive Config and every other plugin's `@sensitive` fields, so any installed plugin could decrypt any other plugin's or core's secrets. No first-party plugin used it — the legitimate way to read a plugin's own `@sensitive` config values is unchanged: `ctx.config<T>()` already returns them transparently decrypted.

  `ctx.model(name)` now requires the plugin to declare the model in a new `CrowiPlugin.modelAccess?: string[]` field (same shape as `requires`). Calling `ctx.model()` for an undeclared model throws `Plugin '<name>' called model('<requested>') but did not declare it in 'modelAccess'.` A model listed in `modelAccess` still gets full (unrestricted) read/write access — there is no read-only mode yet. `PluginManager.activate()` validates every declared model name against the registered core models at boot and fails loudly (isolating just that plugin, same as a bad `configSchema`) on an unknown name.

  `GET /admin/plugins` now includes each plugin's declared `modelAccess` in `PluginInfo`, so an admin can audit which plugins touch which core collections.

  The four first-party plugins that call `ctx.model()` (`@crowi/plugin-search-elasticsearch`, `@crowi/plugin-search-mongo`, `@crowi/plugin-search-opensearch`, `@crowi/plugin-slack`) now declare their actual (read-only) usage: `['Page', 'Bookmark', 'User']` for the ES/OpenSearch drivers, `['Page', 'Revision']` for the Mongo driver, `['Page']` for Slack.

- fa5023f: `GRANT_RESTRICTED` ("Anyone with the link") pages now actually work like a link-share invite. Opening a restricted page's id URL (`/<page._id>`, and the revived legacy `/_r/<page._id>` short link) via `IdRedirector` adds the visitor to the page's `grantedUsers` on first visit, so a follow-up direct visit to the page's real path — or from the list/search — no longer 404s. Previously `GRANT_RESTRICTED` behaved like `GRANT_SPECIFIED` for anyone who hadn't already been added, silently breaking the promise made by the link-share popover. A permanent banner now appears at the top of a `GRANT_RESTRICTED` page (hidden for wip/deprecated/draft/stale-revision views, where the link wouldn't actually be claimable) that honestly states sharing the URL below invites the recipient as an editor, with a copy-to-clipboard control and no dismiss option.

  The grant-on-first-access write is confined to a new `POST /pages/link-access` endpoint called only by `IdRedirector`: it is web-session only (OAuth/PAT tokens are rejected before the per-user rate limiter counts them), rate-limited at 30 req/min/user, and atomic (a concurrent grant change or soft-delete can never be raced into an invite). `GET /pages?page_id=` and every other by-id caller (`/_edit`, `/_attachments`, comment/bookmark/watch helpers) are unchanged — visiting those does not grant access.

  Also fixes a search-index visibility gap surfaced while implementing this: search results could include stale hits for soft-deleted / redirect-stub pages, and the Elasticsearch/OpenSearch drivers now exclude `wip` / `deprecated` pages from the index (matching list visibility) instead of leaving them as permanent dead hits.

- Updated dependencies [336eec1]
- Updated dependencies [8ff0e64]
- Updated dependencies [b20ff59]
- Updated dependencies [d611836]
- Updated dependencies [5e857f6]
  - @crowi/plugin-api@1.0.0-alpha.3

## 0.1.0-alpha.1

### Patch Changes

- ff63cd1: Declare an explicit `zod` peer dependency range (`^4`) instead of `catalog:`. pnpm does not resolve the `catalog:` protocol inside `peerDependencies` during a workspace/source install, so building Crowi from source emitted a spurious `unmet peer zod@catalog:` warning for every plugin. Published packages were already correct (pnpm rewrites `catalog:` to a concrete range on publish), so npm consumers were unaffected — this only silences the noisy source/Docker-build install. Declaring `^4` also more honestly states that the plugins are compatible with any zod 4.x the host application provides.
- Updated dependencies [ff63cd1]
  - @crowi/plugin-api@0.1.0-alpha.1

## 0.1.0-alpha.0

### Minor Changes

- 72dd9c3: Added a new plugin `@crowi/plugin-search-opensearch` for using OpenSearch as the search backend. Adding the plugin name to `plugins[]` in `crowi.config.json` and setting `search.driver: 'opensearch'` lets you use an OpenSearch cluster as the search backend via `@opensearch-project/opensearch`. Behaviour matches `@crowi/plugin-search-elasticsearch`: hot-reload via state-ref + snapshot, atomic rebuild using a `<indexName>-current` alias, and the three `default` / `kuromoji` / `sudachi` analyzers. AWS SigV4 auth is not supported (Basic Auth-based url only). Because analysis-kuromoji is shipped as a separate distribution on OpenSearch, operators must install it separately with `bin/opensearch-plugin install analysis-kuromoji` (see the README).

  Also removed `@crowi/plugin-search-elasticsearch`'s `onInstall` (auto-migration from the `ELASTICSEARCH_URI` / `BONSAI_URL` env vars to the plugin config namespace `url`), unifying both plugins' configuration path onto the single admin UI. Since Crowi 2.0 is in alpha development and not yet in production, there is no backward-compat fallback; operators set the url in the admin UI, then build the initial index with `crowi-admin search rebuild`. Accordingly, the `ELASTICSEARCH_URI` references were removed from `.env.example` / `docker-compose.yml` / related docs.

### Patch Changes

- Updated dependencies [a52d03f]
- Updated dependencies [966d133]
- Updated dependencies [7f77407]
  - @crowi/plugin-api@0.1.0-alpha.0
