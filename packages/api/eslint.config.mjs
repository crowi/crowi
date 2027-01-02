import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import { readFileSync } from 'node:fs';
import { adapterImportBoundary } from './eslint-rules/adapter-import-boundary.mjs';

const ADAPTER_IMPORT_EXCEPTIONS = JSON.parse(readFileSync(new URL('./eslint-rules/adapter-import-exceptions.json', import.meta.url), 'utf8')).map((entry) => entry.file);

// feature-redis-subscriber-crash-fix: shared by every `no-restricted-syntax`
// config object below that needs to flag a direct `.duplicate()` call. Flat
// config was expected (feature-eslint-10-flat-config §3) to resolve the
// eslintrc-era problem this constant works around — ESLint REPLACES, not
// merges, a rule's config when two config objects with overlapping `files`
// both set the same ruleId — but that turned out to hold under flat config
// too (verified empirically: a 2-entry flat config array both setting
// `no-restricted-syntax` on overlapping `**/*.test.ts` files, the second
// entry's selector array fully won, the first was gone). So this selector
// still has to be spread into every `no-restricted-syntax` array whose file
// scope collides with another config object that also configures that rule
// — here D, H and T below: H and T each overlap D and come after it, so an
// array of theirs without the selector would drop the guard for their files.
const DUPLICATE_GUARD_SELECTOR = {
  selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='duplicate']",
  message:
    'Do not call .duplicate() directly on a Redis client — use duplicateWithErrorHandler(client, label) from src/util/redis-opts.ts so the duplicate subscriber gets an error/ready listener before a Redis outage crashes the process.',
};

// A handler that fetches a Page on its own skips PageAuthorizationService, so
// the calls that hand out a Page document (or its id) without taking a viewer
// are refused there. This steers authors to the entry point; it is not a proof
// (a model received under another name, computed members and the like pass).
const PAGE_READ_GUARD_MESSAGE =
  'Read a Page in a handler through loadGrantedPage or loadReadablePageRow (src/util/ts-rest-helpers.ts), or Page.authorizePageReadById / findPageByIdAndGrantedUser / findPage / findPageByIdForReentry / findPageByIdForSharedLinkAccess when you need 403-vs-404, a path, a re-entry or a shared link. A raw lookup bypasses PageAuthorizationService; if this one is legitimate, disable this line with "// eslint-disable-next-line no-restricted-syntax -- <why>".';

const TS_WRAPPER = '/^TS(As|Satisfies|NonNull)Expression$/';
// `crowi.model('Page')`, reached through `prefix` (a node's `callee.object`, `init`, ...).
const pageModelCall = (prefix) => `[${prefix}.type='CallExpression'][${prefix}.callee.property.name='model'][${prefix}.arguments.0.value='Page']`;
// The same call wrapped in a TypeScript-only expression.
const wrappedPageModelCall = (prefix) => `[${prefix}.type=${TS_WRAPPER}]${pageModelCall(`${prefix}.expression`)}`;

const PAGE_READ_GUARD_SELECTORS = [
  // Statics that take no viewer.
  "CallExpression[callee.type='MemberExpression'][callee.object.name='Page'][callee.property.name=/^(findById|findOne|findPageById|findPageByPath|findPagesByIds|isExistById|isExistByPath|exists|findExistingTwin|findUpdatedList|getStreamOfFindAll|findUnfurlablePages|findUnfurlablePagesByIds|findUnfurlablePagesByPaths|locatePageForRead|authorizeLocatedPageRead|completeLocatedPageRead|findReadableList|locateListPortalForRead|findListByCreator|findChildSegments)$/]",
  "CallExpression[callee.type='MemberExpression'][callee.property.name='isGrantedFor']",
  // A call on an unbound model escapes the `Page.<static>` selector above, so every such call is refused.
  `CallExpression[callee.type='MemberExpression']${pageModelCall('callee.object')}`,
  `CallExpression[callee.type='MemberExpression']${wrappedPageModelCall('callee.object')}`,
  // So does a binding under any name but `Page`.
  `VariableDeclarator${pageModelCall('init')}[id.name!='Page']`,
  `VariableDeclarator${wrappedPageModelCall('init')}[id.name!='Page']`,
  "VariableDeclarator[init.type='Identifier'][init.name='Page']",
  `AssignmentExpression${pageModelCall('right')}[left.name!='Page']`,
].map((selector) => ({ selector, message: PAGE_READ_GUARD_MESSAGE }));

// Like, unlike and watch go through injected services; the registration that wires them may not reach the relation
// models itself, whether by `crowi.model(...)`, a binding of the result, or a call of the statics that write them.
const PAGE_RELATION_MODEL_GUARD_MESSAGE =
  'Like, unlike, watch and recording a view go through the injected page-like / watch-status / page-seen-write services (src/service/page-like.ts, page-watch-write.ts, page-seen-write.ts); do not take the Like, Watcher, Seen or Activity model or call their statics in the page route registration.';
// Taking the model at all is refused (a call of it, or a binding of the result, both start from this call).
const PAGE_RELATION_MODEL_GUARD_SELECTORS = [
  "CallExpression[callee.type='MemberExpression'][callee.property.name='model'][arguments.0.value=/^(Like|Watcher|Seen|Activity)$/]",
  "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(Like|Watcher|Seen|Activity)$/][callee.property.name=/^(add|remove|findByPageId|getCountsByPageIds|removeByPageId|existsByPageAndUser|watchByPageId|upsertWatcher|createByPageLike|removeByPageUnlike|createLikeForService|createByPageComment|createCommentForService|startWatcherFanOut|removeByParameters|removeByPage|createByParameters)$/]",
].map((selector) => ({ selector, message: PAGE_RELATION_MODEL_GUARD_MESSAGE }));

// The backlink route registration takes the Crowi only to install its JWT middleware: taking a model from it, or
// calling a static of the backlink, Page, Revision or User model, is refused.
const BACKLINK_HANDLER_MODEL_GUARD_SELECTORS = [
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='model']",
    message: 'The backlink route registration does not read a model; the injected backlink service and its repository do.',
  },
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(Backlink|Page|Revision|User)$/]",
    message: 'The backlink route registration does not call a model; the injected backlink service and its repository do.',
  },
];

// The feed route registrations take the Crowi only to install their JWT middleware and the preview limiter.
const FEED_HANDLER_MODEL_GUARD_SELECTORS = [
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='model']",
    message: 'The feed route registration does not read a model; the injected feed services and their repositories do.',
  },
];

// The revision-list slice keeps its dependency direction by file: each path may import only the listed modules
// (a negated whole-match regex over the import source), and the escape hatches that would bypass an import
// (require, dynamic import, `import x = require()`, `typeof import()`) are refused. The `no-restricted-syntax`
// array restates the guards of the broader blocks above because a config object REPLACES that rule's array.
const importAllowList = (allowed, why) => ({
  patterns: [
    {
      regex: `^(?!(?:${allowed.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$)`,
      message: `${why} may only import: ${allowed.length > 0 ? allowed.join(', ') : 'nothing'}.`,
    },
  ],
});
const IMPORT_ESCAPE_SELECTORS = [
  { selector: "CallExpression[callee.name='require']", message: 'Use a static import from the allowed list; require() bypasses the dependency guard.' },
  { selector: 'ImportExpression', message: 'Use a static import from the allowed list; dynamic import() bypasses the dependency guard.' },
  { selector: 'TSImportEqualsDeclaration', message: 'Use a static import from the allowed list; `import x = require()` bypasses the dependency guard.' },
  { selector: 'TSImportType', message: 'Use a static import from the allowed list; `typeof import()` bypasses the dependency guard.' },
];
// A source that is allowed only as a type: the whole declaration must be `import type` / `export type`, so a
// side-effect import, a plain import or a runtime re-export of it is refused.
const typeOnlySelectors = (sources) =>
  sources.flatMap((source) => [
    { selector: `ImportDeclaration[source.value='${source}'][importKind!='type']`, message: `${source} may be imported with \`import type\` only.` },
    { selector: `ExportNamedDeclaration[source.value='${source}'][exportKind!='type']`, message: `${source} may be re-exported with \`export type\` only.` },
    { selector: `ExportAllDeclaration[source.value='${source}'][exportKind!='type']`, message: `${source} may be re-exported with \`export type\` only.` },
  ]);
// The read layer (handlers' pure functions, services, repository ports, response helpers) keeps its dependency
// direction by file. `extraSelectors` adds a per-path ban (route registration may not call `crowi.model(...)`).
const readLayerDependencyGuard = (files, allowed, why, typeOnly = [], extraSelectors = []) => ({
  files,
  ignores: ['**/*.test.ts'],
  rules: {
    'no-restricted-imports': ['error', importAllowList([...allowed, ...typeOnly], why)],
    'no-restricted-syntax': [
      'error',
      DUPLICATE_GUARD_SELECTOR,
      ...PAGE_READ_GUARD_SELECTORS,
      ...IMPORT_ESCAPE_SELECTORS,
      ...typeOnlySelectors(typeOnly),
      ...extraSelectors,
    ],
  },
});

// An ordinary test file may not open its own database connection; the harness provides one.
const TEST_DB_GUARD_SELECTORS = [
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.object.name='mongoose'][callee.property.name=/^(connect|createConnection)$/]",
    message: 'Do not call mongoose.connect()/mongoose.createConnection() in a test file — the harness (test/setup.ts) already provides a connection.',
  },
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.object.name='MongoMemoryServer'][callee.property.name='create']",
    message:
      'Do not call MongoMemoryServer.create() in a test file — the harness (crowi-environment.js) already falls back to it when no docker Mongo is reachable.',
  },
  {
    selector: "VariableDeclarator[init.name='mongoose'] > ObjectPattern > Property[key.name=/^(connect|createConnection)$/]",
    message:
      'Do not destructure connect/createConnection off mongoose (e.g. `const { connect } = mongoose`) in a test file — the harness (test/setup.ts) already provides a connection.',
  },
];

// A database-free unit test is held to an import list. Ordered AFTER T (which matches it too) and without T's
// `**/*.test.ts` ignore, so it restates T's selectors.
const readLayerUnitTestDependencyGuard = (files, allowed, why, typeOnly = []) => ({
  files,
  rules: {
    'no-restricted-imports': ['error', importAllowList([...allowed, ...typeOnly], why)],
    'no-restricted-syntax': ['error', ...TEST_DB_GUARD_SELECTORS, DUPLICATE_GUARD_SELECTOR, ...IMPORT_ESCAPE_SELECTORS, ...typeOnlySelectors(typeOnly)],
  },
});

export default defineConfig([
  globalIgnores([
    'dist/**',
    'coverage/**',
    'tmp/**',
    // `--ext .ts,.tsx` only ADDS these extensions to flat config's default
    // extension set (`.js`/`.mjs`/`.cjs`) — under eslintrc it REPLACED the
    // default set. Without this, `pnpm lint` would newly sweep in the
    // harness's plain-JS files under `src/test/` (`global-setup.js`,
    // `crowi-environment.js`, ...).
    '**/*.js',
    '**/*.d.ts',
  ]),
  {
    // Flat config's built-in default (`reportUnusedDisableDirectives: 1`,
    // see eslint's `lib/config/default-config.js`) has no eslintrc
    // equivalent — classic config only reported these behind the
    // `--report-unused-disable-directives` CLI flag, which `pnpm lint`
    // never passed. Left at the flat default, an existing `// eslint-
    // disable-next-line @typescript-eslint/no-explicit-any` in a test file
    // (legal under the override below, which turns that rule off there)
    // would newly warn as "unused".
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
  },
  js.configs.recommended,
  {
    // Restore eslint 8.57.1's `eslint:recommended` rule states — see the
    // repo-root `eslint.config.mjs`'s matching block for the full
    // rationale (AC-9: rule states must survive this migration unchanged;
    // `@eslint/js` added/removed rules from "recommended" between 8.57.1
    // and 9.x). `no-new-symbol`/`no-new-native-nonconstructor` also moved
    // but are intentionally left out — `tsPlugin.configs['flat/recommended']`
    // below force-disables both for every `.ts` file regardless of eslint
    // version, so they already match 8.57.1's effective state unaided.
    rules: {
      'no-extra-semi': 'error',
      'no-inner-declarations': 'error',
      'no-mixed-spaces-and-tabs': 'error',
      'no-constant-binary-expression': 'off',
      'no-empty-static-block': 'off',
      'no-unused-private-class-members': 'off',
      // New in ESLint 10's recommended set; not adopted by this upgrade.
      'no-unassigned-vars': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
    },
  },
  ...tsPlugin.configs['flat/recommended'],
  {
    languageOptions: {
      ecmaVersion: 2020,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/ban-ts-comment': 'warn',
      '@typescript-eslint/no-var-requires': 'warn',
    },
  },
  // No `parserOptions.project` anywhere: not one rule enabled here reads type
  // information, and asking for it built a whole TypeScript Program on every
  // lint of a production file — ~700MB resident and seconds of CPU, which on a
  // loaded CI runner pushed the guard suite's warm-up past its hook timeout.
  // `eslint-flat-config-runner.js`'s `inspect` message and the guard suite's
  // assertion fail if it comes back. Adding a type-aware rule means designing
  // that cost in deliberately, not restoring this block.
  {
    files: ['**/*.test.ts', 'src/test/**/*'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-var-requires': 'off',
    },
  },
  // B1 (feature-test-parallel-db-flake-hardening Phase 3) + feature-redis-
  // subscriber-crash-fix, restructured for flat config as 3 config objects
  // (D, H, then T) — see `DUPLICATE_GUARD_SELECTOR`'s
  // doc comment for why this works despite flat config's own same-rule-
  // replace semantics. Required results (feature-eslint-10-flat-config §3),
  // asserted by `src/test/eslint-db-guard.test.ts`:
  //   - an ordinary test file gets all 3 DB-guard selectors
  //   - `src/test/**` (the harness's own implementation) is exempt from the
  //     DB guard
  //   - the `.duplicate()` guard applies to production AND test files
  //     alike, `src/util/redis-opts.ts` (`duplicateWithErrorHandler`) only
  //     excepted
  //   - a production handler file gets both the `.duplicate()` guard and the
  //     page read guard
  //
  // D: `.duplicate()` guard, everywhere except redis-opts.ts. This is the
  // ONLY guard `src/test/**` gets (T below never matches paths under it).
  {
    files: ['src/**/*.ts'],
    ignores: ['src/util/redis-opts.ts'],
    rules: {
      'no-restricted-syntax': ['error', DUPLICATE_GUARD_SELECTOR],
    },
  },
  // H: production handlers. It overlaps D and comes after it, so it has to
  // restate `DUPLICATE_GUARD_SELECTOR` or handlers would lose that guard.
  {
    files: ['src/hono/handlers/**/*.ts', 'src/adapters/mongoose/page-read-authorizer.ts', 'src/adapters/mongoose/page-list-read-authorizer.ts', 'src/adapters/mongoose/page-candidate-read-authorizer.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', DUPLICATE_GUARD_SELECTOR, ...PAGE_READ_GUARD_SELECTORS],
    },
  },
  // P: the page route registration. It overlaps H and comes after it, so it restates H's selectors. Other handlers
  // (comment.ts, user.ts) legitimately read Like and Watcher, so this does not reach them.
  {
    files: ['src/hono/handlers/page.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', DUPLICATE_GUARD_SELECTOR, ...PAGE_READ_GUARD_SELECTORS, ...PAGE_RELATION_MODEL_GUARD_SELECTORS],
    },
  },
  // The completion route and the list access adapter take no Page query of their own: candidates come from the
  // repository, and the one re-read of the sidebar's output rows is the single exception in the adapter.
  {
    files: ['src/hono/handlers/autocomplete.ts', 'src/adapters/mongoose/page-list-read-authorizer.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        DUPLICATE_GUARD_SELECTOR,
        ...PAGE_READ_GUARD_SELECTORS,
        { selector: "CallExpression[callee.type='MemberExpression'][callee.object.name='Page'][callee.property.name='find']", message: PAGE_READ_GUARD_MESSAGE },
      ],
    },
  },
  {
    files: ['src/hono/handlers/autocomplete.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        DUPLICATE_GUARD_SELECTOR,
        ...PAGE_READ_GUARD_SELECTORS,
        { selector: "CallExpression[callee.type='MemberExpression'][callee.object.name='Page'][callee.property.name='find']", message: PAGE_READ_GUARD_MESSAGE },
        { selector: `CallExpression[callee.type='MemberExpression'][callee.property.name='model'][arguments.0.value='Page']`, message: PAGE_READ_GUARD_MESSAGE },
      ],
    },
  },
  // The backlink list: the handler only wires auth, validated input and the injected service; the service decides in
  // the shared authorizers and the repository port; the adapter alone reads the models.
  readLayerDependencyGuard(
    ['src/repository/backlink-repository.ts'],
    [],
    'The backlink repository type',
    ['src/service/page-list-read-scope', 'src/util/user-public-response'],
  ),
  readLayerDependencyGuard(
    ['src/service/backlink-list.ts'],
    ['src/service/page-list-read-authorizer', 'src/service/page-read-authorizer'],
    'The backlink list service',
    ['src/repository/backlink-repository'],
  ),
  readLayerDependencyGuard(
    ['src/util/backlink-list-response.ts'],
    ['src/util/response-fields', 'src/util/user-public-response'],
    'The backlink response projection',
    ['@crowi/api-contract', 'src/repository/backlink-repository'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/backlink.ts'],
    ['@crowi/api-contract', 'debug', 'src/util/object-id', 'src/util/backlink-list-response', '../middleware/auth', '../middleware/require-scope', './_helpers/errors'],
    'The backlink handler',
    ['@hono/zod-openapi', 'src/crowi', '../app', 'src/service/backlink-list'],
    BACKLINK_HANDLER_MODEL_GUARD_SELECTORS,
  ),
  readLayerDependencyGuard(
    ['src/test/backlink-repository-contract.ts'],
    [],
    'The backlink repository contract',
    ['src/repository/backlink-repository', 'src/service/page-list-read-scope'],
  ),
  readLayerDependencyGuard(
    ['src/service/backlink-list.test-d.ts'],
    [],
    'The backlink list type test',
    ['src/repository/backlink-repository', 'src/service/backlink-list', 'src/service/page-list-read-scope', 'src/util/user-public-response'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/feed.ts'],
    [
      '@crowi/api-contract',
      'debug',
      'src/service/feed',
      'src/service/feed-search',
      'src/util/rate-limit',
      'src/util/redis-keyspace',
      '../middleware/auth',
      '../middleware/require-scope',
      '../middleware/rate-limit',
      './_helpers/caller-credential',
      './_helpers/errors',
    ],
    'The feed route registration',
    ['@hono/zod-openapi', 'hono', 'zod', 'src/crowi', '../app', 'src/service/feed-role-reader', 'src/service/feed-notification'],
    FEED_HANDLER_MODEL_GUARD_SELECTORS,
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/admin/feed-deletion.ts'],
    ['@crowi/api-contract', 'debug', '../../middleware/admin', '../_helpers/errors'],
    'The admin feed deletion route registration',
    ['@hono/zod-openapi', 'src/crowi', '../../app', 'src/service/feed', 'src/service/feed-notification'],
    FEED_HANDLER_MODEL_GUARD_SELECTORS,
  ),
  readLayerDependencyGuard(['src/repository/member-list-repository.ts'], [], 'The member list repository type'),
  readLayerDependencyGuard(['src/service/member-list.ts'], ['src/util/pagination'], 'The member list service', ['src/repository/member-list-repository']),
  readLayerDependencyGuard(['src/util/pagination.ts'], [], 'The pagination helper'),
  readLayerUnitTestDependencyGuard(['src/util/pagination.unit.test.ts'], ['./pagination'], 'The pagination unit test'),
  readLayerDependencyGuard(
    ['src/hono/handlers/member-list.ts'],
    [],
    'The member list handler',
    ['@crowi/api-contract', 'src/service/member-list'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/member-list-route.ts'],
    ['@crowi/api-contract', 'debug', '../middleware/auth', '../middleware/require-scope', './member-list', './_helpers/errors'],
    'The member list route registration',
    ['@hono/zod-openapi', 'src/crowi', '../app', 'src/service/member-list'],
    [
      {
        selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='model']",
        message: 'Route registration does not read a model; the injected service and repository do.',
      },
    ],
  ),
  readLayerDependencyGuard(['src/test/member-list-repository-contract.ts'], [], 'The member list repository contract', ['src/repository/member-list-repository']),
  readLayerDependencyGuard(
    ['src/hono/handlers/revision-list.ts'],
    ['@crowi/api-contract', 'debug', './_helpers/errors', 'src/service/revision-list', 'src/util/object-id', 'src/util/response-fields'],
    'The revision list handler',
    ['src/repository/revision-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/revision-list.ts'],
    ['src/util/pagination'],
    'The revision list service',
    ['src/repository/revision-repository', 'src/service/page-revision-read-authorizer'],
  ),
  readLayerDependencyGuard(['src/service/page-revision-read-authorizer.ts'], [], 'The page revision read authorizer type', ['src/repository/revision-repository']),
  readLayerDependencyGuard(['src/repository/revision-repository.ts'], [], 'The revision repository type'),
  readLayerDependencyGuard(['src/test/revision-list-repository-contract.ts'], [], 'The revision list repository contract', ['src/repository/revision-repository']),
  readLayerDependencyGuard(
    ['src/test/revision-detail-repository-contract.ts'],
    ['src/test/revision-list-repository-contract'],
    'The revision detail repository contract',
    ['src/repository/revision-repository'],
  ),
  readLayerDependencyGuard(['src/util/object-id.ts'], [], 'The object id helper'),
  readLayerDependencyGuard(['src/util/response-fields.ts'], ['@crowi/api-contract'], 'The response field helper'),
  readLayerDependencyGuard(['src/service/revision-render-artifacts.ts'], [], 'The revision render port', ['src/repository/revision-repository', '@crowi/plugin-api']),
  readLayerDependencyGuard(
    ['src/service/revision-detail.ts'],
    [],
    'The revision detail service',
    ['src/repository/revision-repository', 'src/service/page-revision-read-authorizer', 'src/service/revision-render-artifacts'],
  ),
  readLayerDependencyGuard(
    ['src/util/revision-response.ts'],
    ['src/util/response-fields'],
    'The revision response projection',
    ['@crowi/api-contract', 'src/repository/revision-repository'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/revision-detail.ts'],
    ['debug', './_helpers/errors', 'src/util/object-id', 'src/util/revision-response'],
    'The revision detail handler',
    ['@crowi/api-contract', 'src/service/revision-detail', 'src/repository/revision-repository', 'src/util/rendered-ast-value'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-change-view.ts'],
    ['debug', './_helpers/errors', 'src/util/object-id'],
    'The page change view handler',
    ['@crowi/api-contract', 'src/service/page-change-view'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-change-view.ts'],
    ['debug', 'src/renderer/version', 'src/service/rendered-ast-diff'],
    'The page change view service',
    ['@crowi/api-contract', '@crowi/plugin-api', 'src/repository/revision-repository', 'src/service/revision-render-artifacts'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/revision.ts'],
    [
      '@crowi/api-contract',
      '../middleware/auth',
      '../middleware/require-scope',
      './revision-list',
      './revision-detail',
      './page-change-view',
      'src/util/rendered-ast-negotiation',
    ],
    'The revision route registration',
    ['@hono/zod-openapi', 'src/crowi', '../app', 'src/service/revision-list', 'src/service/revision-detail', 'src/service/page-change-view'],
    [
      {
        selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='model']",
        message: 'Route registration does not read a model; the injected services and repository do.',
      },
    ],
  ),
  readLayerDependencyGuard(['src/service/page-read-authorizer.ts'], [], 'The page read authorizer port', ['@crowi/api-contract', 'src/service/page-caller-access']),
  readLayerDependencyGuard(
    [
      'src/repository/seen-repository.ts',
      'src/repository/like-repository.ts',
      'src/repository/watcher-repository.ts',
      'src/repository/user-repository.ts',
      'src/repository/activity-repository.ts',
    ],
    [],
    'A page relation repository interface',
  ),
  // The comment repository names the Activity subject a removed Comment is found by, as a type only.
  readLayerDependencyGuard(['src/repository/comment-repository.ts'], [], 'A page relation repository interface', ['src/repository/activity-repository']),
  readLayerDependencyGuard(
    ['src/service/page-relations-read.ts'],
    ['src/service/page-read-authorizer'],
    'The page relations read service',
    [
      'src/repository/seen-repository',
      'src/repository/like-repository',
      'src/repository/watcher-repository',
      'src/repository/user-repository',
      'src/repository/activity-repository',
    ],
  ),
  readLayerDependencyGuard(
    ['src/service/page-comments-read.ts'],
    ['src/service/page-read-authorizer'],
    'The page comments read service',
    ['src/repository/comment-repository'],
  ),
  readLayerDependencyGuard(['src/util/user-public-response.ts'], ['@crowi/api-contract', 'src/util/response-fields'], 'The user public response projection'),
  readLayerDependencyGuard(
    ['src/util/comment-response.ts'],
    ['src/util/response-fields'],
    'The comment response projection',
    ['@crowi/api-contract', 'src/repository/comment-repository'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-relations-read.ts'],
    ['./_helpers/errors', './_helpers/related-page-read', 'src/util/user-public-response'],
    'The page relations read handler',
    ['@crowi/api-contract', 'src/service/page-relations-read'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-comments.ts'],
    ['./_helpers/errors', './_helpers/related-page-read', 'src/util/comment-response'],
    'The page comments handler',
    ['@crowi/api-contract', 'src/service/page-comments-read'],
  ),
  readLayerDependencyGuard(
    ['src/test/page-relations-repository-contract.ts'],
    ['src/test/revision-list-repository-contract'],
    'The page relations repository contract',
    [
      'src/repository/page-repository',
      'src/repository/bookmark-repository',
      'src/repository/seen-repository',
      'src/repository/like-repository',
      'src/repository/watcher-repository',
      'src/repository/user-repository',
      'src/repository/activity-repository',
      'src/repository/comment-repository',
    ],
  ),
  // The bookmark list routes take their reads by injection: the route registrations bind no User or Bookmark model
  // for a list and call no model-side list reader.
  {
    files: ['src/hono/handlers/user.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        DUPLICATE_GUARD_SELECTOR,
        ...PAGE_READ_GUARD_SELECTORS,
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='model'][arguments.0.value=/^(User|Bookmark)$/]",
          message: 'The user routes read bookmarks and users through the injected services, not a model.',
        },
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(findUserByUsername|findByUserId)$/]",
          message: 'The user routes read bookmarks and users through the injected services, not a model.',
        },
      ],
    },
  },
  {
    files: ['src/hono/handlers/bookmark.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        DUPLICATE_GUARD_SELECTOR,
        ...PAGE_READ_GUARD_SELECTORS,
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(findByUserId|findByUser|populatePage)$/]",
          message: 'The bookmark list is read through the injected service, not a model static.',
        },
      ],
    },
  },
  readLayerDependencyGuard(['src/service/page-list-read-scope.ts'], [], 'The page list read scope'),
  readLayerDependencyGuard(['src/service/page-list-read-authorizer.ts'], [], 'The page list read authorizer port', [
    '@crowi/api-contract',
    'src/repository/page-repository',
    'src/service/page-caller-access',
    'src/service/page-list-read-scope',
  ]),
  readLayerDependencyGuard(
    ['src/repository/page-repository.ts'],
    [],
    'The page repository type',
    [
      '@crowi/api-contract',
      'src/service/page-list-read-scope',
      'src/repository/revision-repository',
      'src/service/page-read-authorizer',
      'src/service/feed-query-plan',
      'src/service/feed-cursor',
    ],
  ),
  readLayerDependencyGuard(['src/util/page-type.ts'], [], 'The page type helper', ['@crowi/api-contract']),
  readLayerDependencyGuard(['src/service/feed-cursor.ts'], ['@crowi/api-contract', 'src/util/object-id'], 'The feed cursor codec', ['src/repository/page-repository']),
  readLayerDependencyGuard(['src/service/feed-query-plan.ts'], ['@crowi/api-contract', 'src/util/object-id'], 'The feed query compiler', [
    'src/util/page-type',
  ]),
  readLayerDependencyGuard(['src/service/feed-search.ts'], ['src/service/feed-cursor', 'src/service/feed-query-plan', 'src/util/object-id'], 'The keyword feed evaluator', [
    '@crowi/api-contract',
    '@crowi/plugin-api',
    'src/repository/page-repository',
    'src/service/page-list-read-scope',
  ]),
  readLayerDependencyGuard(
    ['src/service/feed.ts'],
    [
      '@crowi/api-contract',
      'debug',
      'zod',
      'src/repository/page-repository',
      'src/repository/revision-repository',
      'src/service/feed-cursor',
      'src/service/feed-query-plan',
      'src/service/feed-search',
      'src/service/page-list-read-authorizer',
      'src/service/page-list-relations',
      'src/service/page-read',
      'src/service/user-profile-status',
      'src/util/object-id',
      'src/util/page-excerpt',
      'src/util/page-list-response',
      'src/util/response-fields',
    ],
    'The feed service',
    [
      '@crowi/plugin-api',
      'src/repository/feed-notification-repository',
      'src/repository/feed-repository',
      'src/repository/page-read-repository',
      'src/repository/user-repository',
      'src/service/feed-change-signal',
      'src/service/feed-role-reader',
      'src/service/page-caller-access',
      'src/service/page-list-read-scope',
    ],
  ),
  readLayerDependencyGuard(['src/service/feed-role-reader.ts'], [], 'The feed role reader port'),
  readLayerDependencyGuard(
    ['src/adapters/mongoose/feed-role-reader.ts'],
    [
      'mongoose',
      'src/models/page-access-canonical',
      'src/models/role',
      'src/models/user-authorization-state',
      'src/service/page-access/active-roles',
      'src/service/page-access/pointer-operation',
      'src/service/page-authorization-evaluator',
    ],
    'The mongoose feed role reader',
    ['src/crowi', 'src/service/feed-role-reader'],
  ),
  readLayerDependencyGuard(['src/repository/feed-repository.ts'], [], 'The feed repository type', [
    '@crowi/api-contract',
    'src/service/feed-cursor',
    'src/service/feed-query-plan',
  ]),
  readLayerDependencyGuard(
    ['src/repository/mongoose/feed-repository.ts'],
    ['mongoose', 'src/util/object-id', './position-bound'],
    'The mongoose feed repository',
    ['src/models/feed', '../feed-repository'],
  ),
  readLayerDependencyGuard(['src/repository/mongoose/position-bound.ts'], ['mongoose'], 'The feed position bound', ['src/service/feed-cursor']),
  readLayerDependencyGuard(
    ['src/repository/mongoose/feed-query-filter.ts'],
    ['mongoose', 'src/models/page-list-read-filter', 'src/util/page-type', 'src/util/regex', './position-bound'],
    'The feed query filter',
    ['src/models/page', 'src/service/feed-cursor', 'src/service/feed-query-plan', 'src/service/page-list-read-scope'],
  ),
  readLayerDependencyGuard(['src/test/feed-repository-contract.ts'], [], 'The feed repository contract', ['src/repository/feed-repository']),
  readLayerUnitTestDependencyGuard(['src/util/page-type.test.ts'], ['./page-type'], 'The page type unit test'),
  readLayerUnitTestDependencyGuard(['src/service/feed-cursor.unit.test.ts'], ['./feed-cursor'], 'The feed cursor unit test'),
  readLayerUnitTestDependencyGuard(['src/service/feed-query-plan.unit.test.ts'], ['./feed-query-plan'], 'The feed query compiler unit test', [
    '@crowi/api-contract',
  ]),
  readLayerUnitTestDependencyGuard(['src/service/feed-search.unit.test.ts'], ['./feed-cursor', './feed-search'], 'The keyword feed evaluator unit test', [
    '@crowi/plugin-api',
    'src/repository/page-repository',
    'src/service/page-list-read-scope',
  ]),
  readLayerUnitTestDependencyGuard(
    ['src/service/feed.unit.test.ts'],
    ['./feed', './feed-cursor', 'src/repository/page-repository'],
    'The feed service unit test',
    [
      'src/repository/feed-repository',
      'src/repository/user-repository',
      'src/service/page-list-read-scope',
      'src/service/page-list-read-authorizer',
      'src/service/feed-role-reader',
      '@crowi/api-contract',
      '@crowi/plugin-api',
    ],
  ),
  readLayerDependencyGuard(
    ['src/service/page-list.ts'],
    ['src/service/page-list-relations', 'src/service/page-view', 'src/service/page-list-read-authorizer', 'src/util/pagination'],
    'The path list service',
    [
      '@crowi/api-contract',
      'src/repository/backlink-repository',
      'src/repository/page-repository',
      'src/service/page-list-read-scope',
      'src/service/page-caller-access',
      'src/service/revision-render-artifacts',
    ],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-list.ts'],
    ['@crowi/api-contract', 'src/util/page-list-response', 'src/util/page-view-response'],
    'The path list handler',
    ['src/service/page-list', 'src/service/creator-page-list', 'src/util/rendered-ast-value'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-list-relations.ts'],
    [],
    'The page list relations service',
    ['src/repository/page-repository', 'src/repository/like-repository', 'src/repository/seen-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/user-page-list.ts'],
    ['src/service/user-profile-status', 'src/service/page-list-relations', 'src/service/page-list-read-authorizer', 'src/util/pagination'],
    'The user page list service',
    [
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/repository/like-repository',
      'src/repository/seen-repository',
      'src/service/page-list-read-scope',
    ],
  ),
  readLayerDependencyGuard(['src/service/user-profile-status.ts'], ['@crowi/api-contract'], 'The user profile status predicate'),
  readLayerDependencyGuard(['src/repository/bookmark-repository.ts'], [], 'The bookmark repository type', ['src/util/response-fields', 'src/repository/page-repository']),
  readLayerDependencyGuard(['src/service/page-candidate-read-authorizer.ts'], [], 'The page candidate read authorizer port'),
  // The mongoose bookmark adapter never reaches the service, hono or authorization layers: authorization is injected
  // between its locate and complete, so it cannot be skipped from inside.
  readLayerDependencyGuard(
    ['src/repository/mongoose/bookmark-repository.ts'],
    ['mongoose', 'src/util/page-list-projection', 'src/util/page-response', 'src/util/ts-rest-helpers'],
    'The mongoose bookmark repository',
    ['src/models/bookmark', 'src/models/page', '../bookmark-repository', 'src/repository/page-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/bookmark-list.ts'],
    ['src/service/page-list-relations', 'src/service/user-profile-status', 'src/util/pagination'],
    'The bookmark list service',
    ['src/repository/bookmark-repository', 'src/repository/page-repository', 'src/repository/user-repository', 'src/service/page-candidate-read-authorizer'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/bookmark-list.ts'],
    ['./user-page-list', 'src/util/bookmark-list-response', 'src/util/page-list-response'],
    'The bookmark list handler',
    ['@crowi/api-contract', 'src/service/bookmark-list'],
  ),
  readLayerDependencyGuard(
    ['src/service/user-page.ts'],
    ['src/service/user-profile-status', 'src/service/page-list-relations', 'src/service/page-list-read-authorizer', 'src/service/bookmark-list'],
    'The user page service',
    [
      'src/repository/user-repository',
      'src/repository/page-repository',
      'src/repository/bookmark-repository',
      'src/repository/like-repository',
      'src/repository/comment-repository',
      'src/service/page-candidate-read-authorizer',
    ],
  ),
  readLayerDependencyGuard(
    ['src/service/creator-page-list.ts'],
    ['src/service/page-list-relations', 'src/service/page-list-read-authorizer', 'src/util/pagination'],
    'The creator page list service',
    [
      'src/repository/user-repository',
      'src/repository/page-repository',
      'src/service/page-list-read-scope',
      'src/service/page-caller-access',
      'src/service/page-list',
    ],
  ),
  readLayerDependencyGuard(
    ['src/util/bookmark-list-response.ts'],
    ['src/util/response-fields'],
    'The bookmark list response projection',
    ['@crowi/api-contract', 'src/repository/bookmark-repository'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/user-page.ts'],
    ['./user-page-list', 'src/util/user-public-response', 'src/util/page-list-response', 'src/util/bookmark-list-response'],
    'The user page handler',
    ['@crowi/api-contract', 'src/service/user-page'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/user-page-screen.test-d.ts'],
    [],
    'The user page screen type test',
    [
      './user-page',
      './page-list',
      '@crowi/api-contract',
      'src/service/user-page',
      'src/service/creator-page-list',
      './bookmark-list',
      'src/service/bookmark-list',
      'src/service/page-candidate-read-authorizer',
      'src/repository/page-repository',
      'src/repository/bookmark-repository',
      'mongoose',
    ],
  ),
  readLayerDependencyGuard(
    ['src/util/page-list-response.ts'],
    ['src/util/response-fields', 'src/util/revision-response'],
    'The page list response projection',
    ['@crowi/api-contract', 'src/repository/page-repository', 'src/service/page-list-relations'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/user-page-list.ts'],
    ['src/util/page-list-response'],
    'The user page list handler',
    ['@crowi/api-contract', 'src/service/user-page-list'],
  ),
  readLayerDependencyGuard(
    ['src/test/page-list-repository-contract.ts'],
    ['src/test/revision-list-repository-contract'],
    'The page list repository contract',
    [
      'src/service/page-list-read-scope',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/repository/like-repository',
      'src/repository/seen-repository',
    ],
  ),
  readLayerDependencyGuard(['src/util/rendered-ast-value.ts'], [], 'The rendered AST value helper', ['@crowi/api-contract']),
  readLayerDependencyGuard(
    ['src/service/page-view.ts'],
    ['src/service/page-list-relations'],
    'The page view service',
    [
      '@crowi/api-contract',
      'src/service/page-read-authorizer',
      'src/service/page-caller-access',
      'src/service/revision-render-artifacts',
      'src/repository/page-repository',
    ],
  ),
  readLayerDependencyGuard(
    ['src/util/page-view-response.ts'],
    ['src/util/page-list-response', 'src/util/revision-response', 'src/util/rendered-ast-value'],
    'The page view response projection',
    ['@crowi/api-contract', 'src/repository/revision-repository', 'src/service/page-view'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-view.ts'],
    ['./_helpers/errors', 'src/util/page-view-response'],
    'The page view handler',
    ['src/service/page-view', 'src/service/page-caller-access', 'src/util/rendered-ast-value'],
  ),
  readLayerDependencyGuard(['src/hono/handlers/_helpers/related-page-read.ts'], ['./errors', 'src/util/object-id'], 'The related page read helper'),
  // The comment routes still read the revision's comments through the Comment model, so only the repository adapter import
  // is closed off and the writes (the Watcher and Activity models, a new or removed Comment, its Activity and fan-out) and
  // the Page read and authorization of a removal are refused: the injected comment write services own them.
  {
    files: ['src/hono/handlers/comment.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        DUPLICATE_GUARD_SELECTOR,
        ...PAGE_READ_GUARD_SELECTORS,
        ...[
          "CallExpression[callee.type='MemberExpression'][callee.property.name='model'][arguments.0.value=/^(Watcher|Activity)$/]",
          "ImportDeclaration[source.value=/auto-watch$/]",
          "NewExpression[callee.name='Comment']",
          "CallExpression[callee.type='MemberExpression'][callee.object.name='Comment'][callee.property.name=/^(create|insertMany|startCommentCountRecalculation|findOne|removeCommentById|removeCommentForService)$/]",
          "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(findPageByIdAndGrantedUser|authorizePageReadById)$/]",
          "ImportDeclaration[source.value=/page-authorization-write$/]",
          "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(save|createByPageComment|createCommentForService|startWatcherFanOut|createByParameters|removeByPageCommentDelete|removeByParameters)$/]",
        ].map((selector) => ({
          selector,
          message: 'Posting or removing a comment goes through the injected page-comment-write service (src/service/page-comment-write.ts); the comment routes do not write the Comment, Activity or Watcher.',
        })),
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['src/repository/mongoose/**', '**/repository/mongoose/**'],
              message: 'The comment routes take the comment mapper by injection, not from a repository adapter.',
            },
          ],
        },
      ],
    },
  },
  // T: ordinary test files only (`src/test/**` carved back out — matches
  // the eslintrc override's `excludedFiles`). Ordered AFTER D and matching
  // the same files D does, so — per flat config's same-rule-replace
  // semantics — THIS array is what wins here; it has to restate
  // `DUPLICATE_GUARD_SELECTOR` itself rather than relying on D, or an
  // ordinary test file would lose the duplicate guard entirely.
  {
    files: ['**/*.test.ts'],
    ignores: ['src/test/**/*'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'mongodb-memory-server',
              message: 'Do not spin up mongodb-memory-server directly in a test file — use the harness (test/setup.ts + crowi-environment.js) instead.',
            },
            {
              name: 'mongodb',
              message: 'Do not import the mongodb driver directly in a test file — use the harness (test/setup.ts + crowi-environment.js) instead.',
            },
            {
              name: 'mongoose',
              importNames: ['connect', 'createConnection'],
              message: 'Do not import connect/createConnection from mongoose in a test file — the harness (test/setup.ts) already provides a connection.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        ...TEST_DB_GUARD_SELECTORS,
        DUPLICATE_GUARD_SELECTOR,
      ],
    },
  },
  readLayerUnitTestDependencyGuard(
    ['src/service/member-list.unit.test.ts'],
    ['./member-list', 'src/test/member-list-repository-contract'],
    'The member list service unit test',
    ['src/repository/member-list-repository'],
  ),
  readLayerUnitTestDependencyGuard(['src/hono/handlers/member-list.unit.test.ts'], ['./member-list'], 'The member list handler unit test', [
    'src/service/member-list',
  ]),
  readLayerUnitTestDependencyGuard(
    ['src/service/backlink-list.unit.test.ts'],
    ['./backlink-list', 'src/util/backlink-list-response'],
    'The backlink list service unit test',
    ['src/repository/backlink-repository', 'src/service/page-list-read-authorizer', 'src/service/page-list-read-scope', 'src/service/page-read-authorizer'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/revision-list.unit.test.ts'],
    ['./revision-list', 'src/test/revision-list-repository-contract'],
    'The revision list service unit test',
    ['src/repository/revision-repository', 'src/service/page-revision-read-authorizer'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/revision-detail.unit.test.ts'],
    ['./revision-detail', 'src/test/revision-detail-repository-contract'],
    'The revision detail service unit test',
    ['src/repository/revision-repository', 'src/service/page-revision-read-authorizer', 'src/service/revision-render-artifacts'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/revision-detail.unit.test.ts'],
    ['./revision-detail', 'src/util/revision-response', 'src/util/response-fields'],
    'The revision detail handler unit test',
    ['@crowi/api-contract', 'src/repository/revision-repository', 'src/service/revision-detail', 'src/util/rendered-ast-value'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-relations-read.unit.test.ts'],
    ['./page-relations-read', 'src/service/page-read-authorizer', 'src/test/page-relations-repository-contract'],
    'The page relations read service unit test',
    [
      'src/repository/seen-repository',
      'src/repository/like-repository',
      'src/repository/watcher-repository',
      'src/repository/user-repository',
      'src/repository/activity-repository',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-comments-read.unit.test.ts'],
    ['./page-comments-read', 'src/test/page-relations-repository-contract'],
    'The page comments read service unit test',
    ['src/repository/comment-repository', 'src/service/page-read-authorizer'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-relations-read.unit.test.ts'],
    ['./page-relations-read', 'src/util/user-public-response'],
    'The page relations read handler unit test',
    ['src/service/page-relations-read', 'src/repository/user-repository'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-comments.unit.test.ts'],
    ['./page-comments'],
    'The page comments handler unit test',
    ['src/service/page-comments-read', 'src/repository/comment-repository'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/util/user-public-response.unit.test.ts'],
    ['./user-public-response', 'src/util/response-fields'],
    'The user public response unit test',
  ),
  readLayerUnitTestDependencyGuard(
    ['src/util/comment-response.unit.test.ts'],
    ['./comment-response', 'src/util/response-fields'],
    'The comment response unit test',
    ['src/repository/comment-repository'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/user-page-list.unit.test.ts'],
    ['./user-page-list', 'src/service/page-list-relations', 'src/test/page-list-repository-contract'],
    'The user page list service unit test',
    [
      'src/service/page-list-read-scope',
      'src/service/page-list-read-authorizer',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/repository/like-repository',
      'src/repository/seen-repository',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/user-page.unit.test.ts'],
    ['./user-page', 'src/service/user-profile-status', 'src/test/page-list-repository-contract'],
    'The user page service unit test',
    [
      'src/service/page-list-read-scope',
      'src/service/page-list-read-authorizer',
      'src/service/page-candidate-read-authorizer',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/repository/bookmark-repository',
      'src/repository/like-repository',
      'src/repository/comment-repository',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/bookmark-list.unit.test.ts'],
    ['./bookmark-list', 'src/service/page-list-relations', 'src/test/page-list-repository-contract'],
    'The bookmark list service unit test',
    [
      'src/service/page-candidate-read-authorizer',
      'src/repository/bookmark-repository',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/repository/like-repository',
      'src/repository/seen-repository',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/bookmark-list.unit.test.ts'],
    ['./bookmark-list', './user-page-list', 'src/util/bookmark-list-response'],
    'The bookmark list handler unit test',
    ['src/service/bookmark-list', 'src/repository/bookmark-repository', 'src/repository/page-repository', 'src/service/page-list-relations', '@crowi/api-contract'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/creator-page-list.unit.test.ts'],
    ['./creator-page-list', 'src/test/page-list-repository-contract'],
    'The creator page list service unit test',
    [
      'src/service/page-list-read-scope',
      'src/service/page-list-read-authorizer',
      'src/service/page-caller-access',
      'src/repository/page-repository',
      'src/repository/user-repository',
      '@crowi/api-contract',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/user-page.unit.test.ts'],
    ['./user-page', './user-page-list', 'src/util/page-list-response', 'src/util/user-public-response', 'src/util/bookmark-list-response'],
    'The user page handler unit test',
    ['src/service/user-page', 'src/repository/page-repository', 'src/repository/bookmark-repository', 'src/service/page-list-relations'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/user-page-list.unit.test.ts'],
    ['./user-page-list', 'src/util/page-list-response'],
    'The user page list handler unit test',
    ['src/service/user-page-list', 'src/repository/page-repository', 'src/service/page-list-relations'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-view.unit.test.ts'],
    ['./page-view'],
    'The page view service unit test',
    [
      '@crowi/api-contract',
      'src/service/page-read-authorizer',
      'src/service/page-caller-access',
      'src/service/revision-render-artifacts',
      'src/repository/page-repository',
    ],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-list.test-d.ts'],
    [],
    'The path list type test',
    ['@crowi/api-contract', 'src/service/page-list', 'src/repository/page-repository', 'src/util/pagination', './page-list'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-list.unit.test.ts'],
    ['./page-list', 'src/test/page-list-repository-contract'],
    'The path list service unit test',
    [
      '@crowi/api-contract',
      'src/repository/backlink-repository',
      'src/repository/page-repository',
      'src/service/page-list-read-scope',
      'src/service/page-list-read-authorizer',
      'src/service/page-caller-access',
      'src/service/page-view',
      'src/service/revision-render-artifacts',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-list.unit.test.ts'],
    ['./page-list'],
    'The path list handler unit test',
    ['@crowi/api-contract', 'src/service/page-list', 'src/service/creator-page-list', 'src/util/rendered-ast-value'],
  ),
  readLayerDependencyGuard(['src/service/page-children-grouping.ts'], [], 'The page children grouping', ['src/repository/page-repository']),
  readLayerDependencyGuard(
    ['src/service/page-children.ts'],
    ['src/service/page-list-read-authorizer', 'src/service/page-children-grouping'],
    'The page children service',
    ['@crowi/api-contract', 'src/repository/page-repository', 'src/repository/user-repository', 'src/service/page-caller-access'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-autocomplete.ts'],
    ['src/service/page-list-read-authorizer', 'src/util/autocomplete-match'],
    'The page autocomplete service',
    ['src/repository/page-repository'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-children.ts'],
    ['src/util/response-fields'],
    'The page children handler',
    ['@crowi/api-contract', 'src/service/page-children'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-autocomplete.ts'],
    ['src/util/response-fields'],
    'The page autocomplete handler',
    ['@crowi/api-contract', 'src/service/page-autocomplete'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-children-autocomplete.test-d.ts'],
    [],
    'The page children and autocomplete type test',
    [
      '@crowi/api-contract',
      './page-children',
      './page-autocomplete',
      'src/service/page-children',
      'src/service/page-children-grouping',
      'src/service/page-autocomplete',
      'src/service/page-list-read-authorizer',
      'src/service/page-list-read-scope',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/util/response-fields',
      'mongoose',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-children.unit.test.ts'],
    ['./page-children', './page-children-grouping', 'src/test/page-list-repository-contract'],
    'The page children service unit test',
    [
      '@crowi/api-contract',
      'src/repository/page-repository',
      'src/repository/user-repository',
      'src/service/page-caller-access',
      'src/service/page-list-read-authorizer',
      'src/service/page-list-read-scope',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-autocomplete.unit.test.ts'],
    ['./page-autocomplete', 'src/test/page-list-repository-contract'],
    'The page autocomplete service unit test',
    ['src/repository/page-repository', 'src/service/page-list-read-authorizer', 'src/service/page-list-read-scope'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-children.unit.test.ts'],
    ['./page-children', 'src/service/page-children-grouping'],
    'The page children handler unit test',
    ['@crowi/api-contract', 'src/service/page-children', 'src/repository/page-repository', 'src/repository/user-repository'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-autocomplete.unit.test.ts'],
    ['./page-autocomplete'],
    'The page autocomplete handler unit test',
    ['@crowi/api-contract', 'src/service/page-autocomplete', 'src/repository/page-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-like.ts'],
    ['debug', 'src/service/page-read-authorizer', 'src/service/page-list-relations'],
    'The page like service',
    ['src/repository/page-repository', 'src/repository/like-repository', 'src/repository/seen-repository', 'src/repository/activity-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-watch-write.ts'],
    ['src/service/page-read-authorizer'],
    'The watch status write service',
    ['src/service/page-relations-read', 'src/repository/watcher-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-seen-write.ts'],
    ['src/service/page-read-authorizer'],
    'The page seen write service',
    ['src/repository/page-repository', 'src/repository/seen-repository', 'src/service/page-relations-read'],
  ),
  readLayerDependencyGuard(
    ['src/util/page-mutation-response.ts'],
    ['src/util/page-list-response', 'src/util/page-view-response'],
    'The page mutation response projection',
    ['src/service/page-like'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-relations-write.ts'],
    ['./_helpers/errors', './_helpers/related-page-read', './page-relations-read', 'src/util/page-mutation-response'],
    'The page relations write handler',
    ['src/service/page-like', 'src/service/page-seen-write', 'src/service/page-watch-write', 'src/util/page-view-response'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-relations-write.unit.test.ts'],
    ['./page-like', './page-seen-write', './page-relations-read', './page-watch-write', 'src/service/page-read-authorizer', 'src/test/page-relations-repository-contract'],
    'The page relations write service unit test',
    [
      'src/repository/user-repository',
      'src/repository/page-repository',
      'src/repository/like-repository',
      'src/repository/seen-repository',
      'src/repository/activity-repository',
      'src/repository/watcher-repository',
      'src/service/page-list-relations',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-relations-write.unit.test.ts'],
    ['./page-relations-write'],
    'The page relations write handler unit test',
    ['src/service/page-like', 'src/service/page-seen-write', 'src/service/page-watch-write', 'src/repository/page-repository', 'src/repository/user-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-relations-write.test-d.ts'],
    [],
    'The page relations write type test',
    [
      'src/service/page-like',
      'src/service/page-seen-write',
      'src/service/page-watch-write',
      'src/repository/page-repository',
      'src/repository/activity-repository',
      'src/service/page-read-authorizer',
    ],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-view.unit.test.ts'],
    ['./page-view', 'src/util/page-view-response'],
    'The page view handler unit test',
    ['@crowi/api-contract', 'src/service/page-view', 'src/repository/page-repository', 'src/util/rendered-ast-value'],
  ),
  readLayerDependencyGuard(['src/service/page-comment-authorizer.ts'], [], 'The page comment authorizer port', ['src/repository/page-repository']),
  readLayerDependencyGuard(
    ['src/service/page-comment-write.ts'],
    ['debug'],
    'The page comment write service',
    ['src/repository/activity-repository', 'src/repository/comment-repository', 'src/repository/page-repository', 'src/service/page-comment-authorizer'],
  ),
  readLayerDependencyGuard(
    ['src/hono/handlers/page-comment-write.ts'],
    ['debug', './_helpers/errors', 'src/util/object-id', 'src/util/comment-response'],
    'The page comment write handler',
    ['@crowi/api-contract', 'src/service/page-comment-write'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/service/page-comment-write.unit.test.ts'],
    ['./page-comment-write', 'src/test/page-relations-repository-contract'],
    'The page comment write service unit test',
    ['src/repository/activity-repository', 'src/repository/comment-repository', 'src/repository/page-repository', 'src/service/page-comment-authorizer'],
  ),
  readLayerUnitTestDependencyGuard(
    ['src/hono/handlers/page-comment-write.unit.test.ts'],
    ['./page-comment-write'],
    'The page comment write handler unit test',
    ['src/service/page-comment-write', 'src/repository/comment-repository'],
  ),
  readLayerDependencyGuard(
    ['src/service/page-comment-write.test-d.ts'],
    [],
    'The page comment write type test',
    ['src/service/page-comment-write', 'src/service/page-comment-authorizer', 'src/repository/comment-repository', 'src/repository/page-repository', 'src/repository/activity-repository'],
  ),
  {
    // Default-deny: which files may import the Mongoose implementation directories. A rule name no other block
    // uses, so it stacks with every `no-restricted-imports` / `no-restricted-syntax` block instead of replacing it.
    files: ['src/**/*.ts'],
    plugins: { 'crowi-layers': { rules: { 'adapter-import-boundary': adapterImportBoundary } } },
    rules: { 'crowi-layers/adapter-import-boundary': ['error', { exceptions: ADAPTER_IMPORT_EXCEPTIONS }] },
  },
]);
