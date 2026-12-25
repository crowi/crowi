# @crowi/plugin-renderer-katex

## 1.0.2-rc.0

### Patch Changes

- Updated dependencies [669321c]
  - @crowi/plugin-api@2.1.0-rc.0

## 1.0.1

### Patch Changes

- 7361018: Update the `hono` dependency to 4.13.28, which contains fixes for reported vulnerabilities in hono. Requests whose `Content-Type` names more than one media type are now rejected with `400` instead of being handled as if the body were empty.
- Updated dependencies [7361018]
  - @crowi/plugin-api@2.0.2

## 1.0.0

### Patch Changes

- @crowi/plugin-api@2.0.0

## 1.0.0-rc.6

### Patch Changes

- ee5ab27: Depends on the 2.x `@crowi/plugin-api` (the range follows the version published with this release), which now shares Crowi's version, so a runner installs a single copy of the plugin SDK.
- Updated dependencies [e0d7c0b]
  - @crowi/plugin-api@2.0.0-rc.43

## 1.0.0-alpha.5

### Patch Changes

- ae06895: Updated dependencies that had reported vulnerabilities: `@hono/node-server` to 2.1.5 (static-file middleware bypass; Crowi does not use its `serveStatic`), `katex` to 0.18.11 (prototype pollution bypassing trust restrictions), and the transitive `qs` to 6.17.1 (DoS in `stringify` with `arrayFormat: 'comma'`, which Crowi does not call).

## 1.0.0-alpha.4

### Patch Changes

- 35aa704: Close 20 security advisories, including a critical one. Next.js moves to 16.3.3, which fixes unauthenticated remote code execution through the image optimization API when it handles AVIF files, and a second unauthenticated path that only affects Windows-hosted servers. Hono moves to 4.13.5 or later, nodemailer to 9.1.1, sharp to 0.35.4, and js-yaml to 4.3.2 on the 4.x line and 3.15.2 on the 3.x one. Three dependencies Crowi does not declare itself — svgo, baseline-browser-mapping and the 3.x js-yaml — are pinned to their patched versions, because no parent of theirs offers a version that already resolves there.
- Updated dependencies [35aa704]
  - @crowi/plugin-api@1.0.0-alpha.11

## 1.0.0-alpha.3

### Patch Changes

- ba38a7e: Upgrade `jest` / `@types/jest` / `jest-environment-node` from the 29.x series to 30.5.0 / 30.0.0 / 30.5.0 across the 16 workspaces that share these versions through the pnpm catalog. `ts-jest` stays on 29.4.12 (already accepts `jest@^30`) and `packages/web`'s vitest stack is untouched — this is a test-tooling-only change with no observable behavior difference for users of any of these packages.

  `@crowi/api`'s three custom Jest extension points (the `CrowiEnvironment` test environment's `handleTestEvent`, the `FailureTaxonomyReporter`'s `onTestResult`/`onRunComplete`, and `globalSetup`'s MongoDB connection resolution) were individually verified against jest 30 and continue to work unchanged, as does the `--no-sparkplug` Node 24 V8 workaround the api's test script depends on.

- Updated dependencies [ba38a7e]
- Updated dependencies [a334308]
  - @crowi/plugin-api@1.0.0-alpha.9

## 1.0.0-alpha.2

### Major Changes

- af906f7: BREAKING: the KaTeX stylesheet manifest path (`STYLESHEET_MANIFEST_PATH`, what `registry.addStylesheet(...)` advertises and what `RendererStylesheets` renders into a `<link href>`) moves from `/api/v2/plugins/@crowi/plugin-renderer-katex/katex.min.css` to `/api/plugins/@crowi/plugin-renderer-katex/katex.min.css`, following the api-wide `/api/v2` → `/api` prefix cutover. Bumping this package alone is not required before the cutover — `@crowi/api`'s `renderer/registry.ts` validator dual-accepts both prefixes for a transitional period and normalizes a legacy-prefixed path to canonical before publishing it, so an unbumped install keeps rendering KaTeX correctly. Bump to pick up the canonical prefix once your runner has also upgraded `@crowi/api` past the cutover.

### Minor Changes

- 7a7394f: Make `renderedAst` a client-agnostic typed contract (RFC-0023). Renderer producers (shiki, KaTeX, Mermaid, PlantUML, link cards, placeholders) now stamp typed sidecar data onto the byte-identical `html` nodes they already emit, and clients that declare `X-Crowi-Ast-Version: 1` receive a validated `{astVersion, root}` envelope in which those nodes are projected into typed nodes (`code` with themed tokens, `math`/`inlineMath` with TeX source, `crowiDiagram` with intrinsic dimensions, `crowiLinkCard`, `crowiPlaceholder`) — the foundation for native (non-HTML) rendering such as the iOS app. Requests without the header — including the web, permanently — keep receiving the stored bare mdast Root verbatim, so existing clients and open tabs are unaffected. Responses now also carry `renderedAstArtifactKey`, which fixes a web bug where a pending diagram that finished rendering (or a freshness-mismatch recompute) was not re-drawn on refetch because the render memo only keyed on the revision id. Operators: this release bumps the renderer pipeline to 1.0.0 and removes the missing-version freshness special case — run the new `crowi-admin rebuild rendered-ast` (real writes) immediately after deploying, and use `--dry-run` only before that; see the admin guide's "rebuild rendered-ast" section for the rollout and completion procedure.

### Patch Changes

- Updated dependencies [7a7394f]
- Updated dependencies [7688188]
  - @crowi/plugin-api@1.0.0-alpha.5

## 0.1.0-alpha.1

### Patch Changes

- Updated dependencies [336eec1]
- Updated dependencies [8ff0e64]
- Updated dependencies [b20ff59]
- Updated dependencies [d611836]
- Updated dependencies [5e857f6]
  - @crowi/plugin-api@1.0.0-alpha.3

## 0.1.0-alpha.0

### Minor Changes

- a52d03f: Initial publish preparation: monorepo restructure complete (RFC-0002 →
  feature-monorepo-packages-restructure). All packages now use
  workspace: protocol internally, peerDependencies for plugin boundaries,
  shared @crowi/tsconfig presets, and a publish-ready layout under
  packages/\*.

### Patch Changes

- Updated dependencies [a52d03f]
- Updated dependencies [966d133]
- Updated dependencies [7f77407]
  - @crowi/plugin-api@0.1.0-alpha.0
