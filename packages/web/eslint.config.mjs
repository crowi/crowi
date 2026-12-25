import nextPlugin from "@next/eslint-plugin-next";
import eslintReact from "@eslint-react/eslint-plugin";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const SOURCE_FILES = ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"];

const RADIX_IMPORT_PATTERN = {
  group: ["@radix-ui/react-*"],
  message: "Import Radix primitives from the `radix-ui` meta package instead of a direct `@radix-ui/react-*` package.",
};

// RFC-0026: whether the viewer may take a page action is decided in one place. A component that shows, hides or greys
// out an action asks `usePageLevelGate` (src/lib/use-page-level-gate.ts) or renders `PageLevelGatedMenuItem`
// (src/components/page-access-gate/); it does not read the access summary and compare levels itself.
const PAGE_ACCESS_SUMMARY_PATTERN = {
  group: ["@/lib/use-page-access", "**/use-page-access"],
  importNames: ["usePageAccessSummary", "fetchPageAccessSummary", "usePageAccessCycle"],
  message:
    "Decide page actions through `usePageLevelGate` or `PageLevelGatedMenuItem`, not by reading the access summary directly.",
};

// The gate itself, and the screens whose job is to show or change the access (the level tooltip, the permission
// panel, the link-holder banner), read the summary as data. Tests mock it.
const PAGE_ACCESS_SUMMARY_READERS = [
  "src/lib/use-page-level-gate.ts",
  "src/components/editor/page-access-tooltip.tsx",
  "src/components/editor/page-permission-panel.tsx",
  "src/components/page-view/page-view.tsx",
  "**/*.test.{ts,tsx}",
];

// `import { m }` pulls every message of the app into each screen that imports it; a namespace import lets the bundler keep
// only the ones the screen uses. `no-restricted-imports` cannot express this: restricting the name `m` also reports
// `import * as`.
const MESSAGES_NAMED_IMPORT_RESTRICTION = {
  selector: "ImportDeclaration[source.value=/paraglide\\u002Fmessages(\\.js)?$/] > ImportSpecifier[imported.name='m']",
  message: "Use `import * as m from '@paraglide/messages.js'`, so a screen downloads only the messages it uses.",
};

const eslintConfig = defineConfig([
  {
    files: SOURCE_FILES,
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  nextPlugin.configs["core-web-vitals"],
  { ...reactHooks.configs.flat.recommended, files: SOURCE_FILES },
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/no-unused-expressions": [
        "warn",
        { allowShortCircuit: false, allowTernary: false, allowTaggedTemplates: false },
      ],
    },
  },
  {
    files: SOURCE_FILES,
    plugins: { "@eslint-react": eslintReact },
    rules: {
      "@eslint-react/no-missing-key": "error",
      "@eslint-react/jsx-no-children-prop": "error",
      "@eslint-react/dom-no-dangerously-set-innerhtml-with-children": "error",
      "@eslint-react/jsx-no-comment-textnodes": "error",
      "@eslint-react/no-missing-component-display-name": "error",
    },
  },
  {
    // feature-radix-upgrade-and-single-source: Radix primitives must be
    // imported from the `radix-ui` meta package only. A direct
    // `@radix-ui/react-*` import pulls a second, independently-versioned
    // copy of shared internals (eg. `@radix-ui/react-dismissable-layer`)
    // into the graph, which can split the module-local overlay body-lock
    // registry and leave `document.body.style.pointerEvents` stuck at
    // `none` after closing a dialog (see `dda4ba72`). `src/eslint-radix-
    // import-guard.test.ts` drives this real rule through the ESLint Node
    // API so a future edit that narrows or removes it fails a test.
    rules: {
      "no-restricted-imports": ["error", { patterns: [RADIX_IMPORT_PATTERN, PAGE_ACCESS_SUMMARY_PATTERN] }],
    },
  },
  {
    files: SOURCE_FILES,
    rules: {
      "no-restricted-syntax": ["error", MESSAGES_NAMED_IMPORT_RESTRICTION],
    },
  },
  {
    // A later entry replaces the rule's options for these files, so the Radix pattern is repeated here.
    files: PAGE_ACCESS_SUMMARY_READERS,
    rules: {
      "no-restricted-imports": ["error", { patterns: [RADIX_IMPORT_PATTERN] }],
    },
  },
  globalIgnores([
    // Next build output and generated typings:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // packages/e2e's dedicated dev-server distDir (NEXT_DIST_DIR, see
    // next.config.ts) — same generated Next.js build output as `.next/**`
    // above, just under a different directory name so it doesn't collide
    // with a concurrently running `pnpm dev`. Without this, linting this
    // package after running `pnpm --filter @crowi/e2e e2e` locally floods
    // the report with thousands of false positives from minified vendor
    // bundle chunks.
    ".next-e2e/**",
    ".next-e2e-prod/**",
    ".next-qa-*/**",
    // Paraglide JS generated output. Each emitted file starts with
    // `/* eslint-disable */`, but our config raises every rule it would
    // disable to "off" by default, leaving ~320 "Unused eslint-disable
    // directive" warnings that are pure noise. `**/paraglide/**` so the
    // ignore catches stray outputs (e.g. `src/paraglide/` from a typo'd
    // `--outdir` flag) too.
    "**/paraglide/**",
    // scripts/paraglide-compile.mjs's own bookkeeping dir — `staging/` holds
    // the same generated-output shape as `paraglide/` above (same noise),
    // and none of `.paraglide-meta/` is source anyway.
    "**/.paraglide-meta/**",
  ]),
]);

export default eslintConfig;
