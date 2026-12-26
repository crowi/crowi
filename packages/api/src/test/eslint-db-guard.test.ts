/**
 * Deterministic coverage for the B1 lint guard
 * (feature-test-parallel-db-flake-hardening, Phase 3):
 * `packages/api/eslint.config.mjs`'s `no-restricted-imports` / `no-restricted-syntax`
 * config that blocks a test file from opening its own ad hoc DB connection
 * instead of going through the harness (`test/setup.ts` / `crowi-environment.js`).
 *
 * Drives the REAL `eslint.config.mjs` via the ESLint Node API rather than
 * re-implementing the rule config here, so a future edit that accidentally
 * narrows or widens it shows up as a test failure. Every fixture is linted
 * with a virtual `filePath` under `src/hono/handlers/` (a real, non-
 * `src/test/**` directory) so ESLint's flat-config file-matching resolves
 * the SAME `packages/api/eslint.config.mjs` a real test file would use, and
 * so the `ignores: ['src/test/**\/*']` carve-out for the harness's own
 * implementation files does not accidentally exempt these fixtures too.
 *
 * ESLint v9's flat config is discovered from `cwd` alone (`findUp` walks up
 * looking for `eslint.config.mjs`) — no `useEslintrc`-style legacy option
 * needed, same pattern as `packages/web/src/eslint-radix-import-guard.test.ts`.
 * Unlike that vitest-based sibling, though, this suite runs under Jest, and
 * ESLint's config loader always dynamically `import()`s the config file —
 * which Jest's default sandbox rejects for code it doesn't itself transform
 * ("A dynamic import callback was invoked without --experimental-vm-modules").
 * That flag fixes it, but only by changing Jest's dynamic-import handling
 * for the WHOLE process, which broke an unrelated `await import(...)`
 * elsewhere in this package (`src/hono/index.ts`'s Scalar docs middleware —
 * `docs.test.ts` started 500ing). So `ESLint` itself never runs inside this
 * jest process: `eslint-flat-config-runner.js` (a plain Node child process,
 * no Jest, no `--experimental-vm-modules` needed) does the real linting, and
 * `ForkedESLint` below proxies to it over IPC. Every fixture, assertion, and
 * message filter is unchanged from before this fork — only how `eslint` is
 * driven changed.
 */
import { type ChildProcess, fork } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface LintMessage {
  ruleId: string | null;
  severity: number;
  message: string;
}
interface LintResult {
  messages: LintMessage[];
}
interface ESLintInstance {
  lintText(code: string, options?: { filePath?: string }): Promise<LintResult[]>;
  inspect(filePath: string): Promise<boolean>;
}

type RunnerMessage = {
  type: 'ready' | 'result' | 'inspection' | 'error';
  id: number;
  messages?: LintMessage[];
  message?: string;
  hasTypedParserProject?: boolean;
};

/** What a pending request resolves with: lint messages, or an inspection's answer. */
type RunnerReply = { messages: LintMessage[]; hasTypedParserProject: boolean };

class ForkedESLint implements ESLintInstance {
  private readonly child: ChildProcess;
  private readonly ready: Promise<void>;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (reply: RunnerReply) => void; reject: (err: Error) => void }>();

  constructor(cwd: string) {
    // Inherit stderr so a runner boot failure (bad require, config syntax
    // error) surfaces in test output instead of failing silently.
    this.child = fork(path.join(__dirname, 'eslint-flat-config-runner.js'), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    this.child.on('message', (msg: RunnerMessage) => this.handleMessage(msg));
    this.child.on('exit', (code, signal) =>
      this.rejectAllPending(new Error(`eslint-flat-config-runner exited (code=${code}, signal=${signal}) before responding`)),
    );
    const initId = this.nextId++;
    this.ready = new Promise((resolve, reject) => {
      this.pending.set(initId, { resolve: () => resolve(), reject });
    });
    this.child.send({ type: 'init', id: initId, cwd });
  }

  private handleMessage(msg: RunnerMessage): void {
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (msg.type === 'error') {
      entry.reject(new Error(msg.message));
    } else {
      entry.resolve({ messages: msg.messages ?? [], hasTypedParserProject: msg.hasTypedParserProject ?? false });
    }
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  async lintText(code: string, options?: { filePath?: string }): Promise<LintResult[]> {
    await this.ready;
    const id = this.nextId++;
    const reply = await new Promise<RunnerReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ type: 'lint', id, code, filePath: options?.filePath });
    });
    return [{ messages: reply.messages }];
  }

  /** Whether the resolved config asks for type-aware parsing at `filePath`. */
  async inspect(filePath: string): Promise<boolean> {
    await this.ready;
    const id = this.nextId++;
    const reply = await new Promise<RunnerReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ type: 'inspect', id, filePath });
    });
    return reply.hasTypedParserProject;
  }

  kill(): void {
    this.child.kill();
  }
}

const API_ROOT = path.join(__dirname, '..', '..');
// Any real, non-`src/test/**` directory works — this one is arbitrary.
// The file itself is never read from disk; `lintText`'s `filePath` only
// drives ESLint's flat-config `files`/`ignores` glob matching.
const FIXTURE_PATH = path.join(API_ROOT, 'src', 'hono', 'handlers', '__eslint-db-guard-fixture__.test.ts');

/**
 * Warmed in `beforeAll` rather than built at module scope. The constructor is
 * nearly free; the cost is in `lintText`, which resolves the flat config for
 * the given `filePath`, loads its plugins, and cold-starts the TypeScript
 * parser. Because resolution is per path, EVERY new
 * directory context this suite lints under pays its own cold start — measured
 * at 444ms for the first `src/hono/handlers/` lint and a further 1127ms for
 * the first `src/util/` one, against 1-2ms once warm. At module scope those
 * seconds land on whichever `it()` happens to reach each context first, and
 * Jest's default timeout is 5s: comfortable on an idle machine, not
 * necessarily on a loaded CI runner.
 *
 * So each distinct context is warmed here, where the slack lives, and every
 * assertion keeps the standard timeout. Warming one path is not enough — that
 * is what leaves the 1127ms on an assertion. Any new `filePath` this suite
 * starts linting under belongs in {@link WARMUP_PATHS} too.
 */
let eslint: ForkedESLint;

async function lintAt(code: string, filePath: string): Promise<LintMessage[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages;
}

async function lint(code: string): Promise<LintMessage[]> {
  return lintAt(code, FIXTURE_PATH);
}

function dbGuardMessages(messages: LintMessage[]): LintMessage[] {
  return messages.filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
}

/**
 * feature-redis-subscriber-crash-fix — the sibling `no-restricted-syntax`
 * config that blocks a direct `.duplicate()` call on a Redis client
 * anywhere outside `src/util/redis-opts.ts` (see that file's
 * `duplicateWithErrorHandler`) — production AND test files alike; AC-3
 * draws no test-file exception ("a direct .duplicate() call outside
 * src/util/redis-opts.ts is an ESLint error"), and no real test file needs
 * the raw call (a `FakeRedis` DEFINES a `duplicate()` method, it never
 * CALLS `.duplicate()` on something else).
 *
 * The non-test fixture points `filePath` at a REAL, already-tracked
 * production file rather than a `__fixture__` name. Nothing in the config
 * requires that any more, but a real path costs nothing and keeps the
 * fixture valid if type-aware parsing is ever introduced deliberately — a
 * virtual path under one would throw "TSConfig does not include this file"
 * instead of running the rule. `code` is still the arbitrary text under test
 * (`lintText`'s `code` argument is independent of what is on disk at
 * `filePath`).
 */
const DUPLICATE_GUARD_FIXTURE_PATH = path.join(API_ROOT, 'src', 'util', 'redis-database.ts');
const REDIS_OPTS_PATH = path.join(API_ROOT, 'src', 'util', 'redis-opts.ts');

function duplicateGuardMessages(messages: LintMessage[]): LintMessage[] {
  return messages.filter((m) => m.ruleId === 'no-restricted-syntax');
}

const HANDLERS_DIR = path.join(API_ROOT, 'src', 'hono', 'handlers');
const HANDLER_FIXTURE_PATH = path.join(HANDLERS_DIR, 'page-history.ts');
const BACKLINK_HANDLER_PATH = path.join(HANDLERS_DIR, 'backlink.ts');
const REVISION_LIST_HANDLER_PATH = path.join(HANDLERS_DIR, 'revision-list.ts');
const REVISION_LIST_SERVICE_PATH = path.join(API_ROOT, 'src', 'service', 'revision-list.ts');
const REVISION_REPOSITORY_PATH = path.join(API_ROOT, 'src', 'repository', 'revision-repository.ts');
const PAGE_REVISION_READ_AUTHORIZER_PATH = path.join(API_ROOT, 'src', 'service', 'page-revision-read-authorizer.ts');
const REVISION_LIST_CONTRACT_PATH = path.join(API_ROOT, 'src', 'test', 'revision-list-repository-contract.ts');
const REVISION_LIST_UNIT_TEST_PATH = path.join(API_ROOT, 'src', 'service', 'revision-list.unit.test.ts');
const OBJECT_ID_PATH = path.join(API_ROOT, 'src', 'util', 'object-id.ts');
const RESPONSE_FIELDS_PATH = path.join(API_ROOT, 'src', 'util', 'response-fields.ts');
const PAGE_LIST_PATHS = [
  ['service', 'page-list-read-scope.ts'],
  ['service', 'page-list-read-authorizer.ts'],
  ['repository', 'page-repository.ts'],
  ['service', 'page-list-relations.ts'],
  ['service', 'user-page-list.ts'],
  ['util', 'page-list-response.ts'],
  ['hono', 'handlers', 'user-page-list.ts'],
  ['test', 'page-list-repository-contract.ts'],
  ['service', 'user-page-list.unit.test.ts'],
  ['hono', 'handlers', 'user-page-list.unit.test.ts'],
  ['adapters', 'mongoose', 'page-list-read-authorizer.ts'],
  ['util', 'pagination.ts'],
  ['util', 'pagination.unit.test.ts'],
  ['service', 'page-list.ts'],
  ['service', 'page-list.unit.test.ts'],
  ['hono', 'handlers', 'page-list.ts'],
  ['hono', 'handlers', 'page-list.unit.test.ts'],
  ['hono', 'handlers', 'page-list.test-d.ts'],
  ['service', 'user-profile-status.ts'],
  ['repository', 'bookmark-repository.ts'],
  ['service', 'page-candidate-read-authorizer.ts'],
  ['service', 'bookmark-list.ts'],
  ['service', 'bookmark-list.unit.test.ts'],
  ['hono', 'handlers', 'bookmark-list.ts'],
  ['hono', 'handlers', 'bookmark-list.unit.test.ts'],
  ['adapters', 'mongoose', 'page-candidate-read-authorizer.ts'],
  ['repository', 'mongoose', 'bookmark-repository.ts'],
  ['service', 'user-page.ts'],
  ['service', 'creator-page-list.ts'],
  ['util', 'bookmark-list-response.ts'],
  ['hono', 'handlers', 'user-page.ts'],
  ['service', 'user-page.unit.test.ts'],
  ['service', 'creator-page-list.unit.test.ts'],
  ['hono', 'handlers', 'user-page.unit.test.ts'],
  ['hono', 'handlers', 'user-page-screen.test-d.ts'],
  ['service', 'page-children-grouping.ts'],
  ['service', 'page-children.ts'],
  ['service', 'page-autocomplete.ts'],
  ['hono', 'handlers', 'page-children.ts'],
  ['hono', 'handlers', 'page-autocomplete.ts'],
  ['hono', 'handlers', 'autocomplete.ts'],
  ['service', 'page-children.unit.test.ts'],
  ['service', 'page-autocomplete.unit.test.ts'],
  ['hono', 'handlers', 'page-children.unit.test.ts'],
  ['hono', 'handlers', 'page-autocomplete.unit.test.ts'],
  ['hono', 'handlers', 'page-children-autocomplete.test-d.ts'],
].map((segments) => path.join(API_ROOT, 'src', ...segments));
const PAGE_VIEW_PATHS = [
  ['service', 'page-view.ts'],
  ['util', 'page-view-response.ts'],
  ['util', 'rendered-ast-value.ts'],
  ['hono', 'handlers', 'page-view.ts'],
  ['hono', 'handlers', '_helpers', 'related-page-read.ts'],
  ['hono', 'handlers', 'comment.ts'],
  ['service', 'page-view.unit.test.ts'],
  ['hono', 'handlers', 'page-view.unit.test.ts'],
].map((segments) => path.join(API_ROOT, 'src', ...segments));
const PAGE_RELATION_WRITE_PATHS = [
  ['service', 'page-like.ts'],
  ['service', 'page-watch-write.ts'],
  ['util', 'page-mutation-response.ts'],
  ['hono', 'handlers', 'page-relations-write.ts'],
  ['hono', 'handlers', 'page.ts'],
  ['hono', 'handlers', 'user.ts'],
  ['service', 'page-relations-write.unit.test.ts'],
  ['hono', 'handlers', 'page-relations-write.unit.test.ts'],
  ['service', 'page-relations-write.test-d.ts'],
].map((segments) => path.join(API_ROOT, 'src', ...segments));
const MEMBER_LIST_REPOSITORY_PATH = path.join(API_ROOT, 'src', 'repository', 'member-list-repository.ts');
const MEMBER_LIST_SERVICE_PATH = path.join(API_ROOT, 'src', 'service', 'member-list.ts');
const MEMBER_LIST_HANDLER_PATH = path.join(HANDLERS_DIR, 'member-list.ts');
const MEMBER_LIST_ROUTE_PATH = path.join(HANDLERS_DIR, 'member-list-route.ts');
const MEMBER_LIST_CONTRACT_PATH = path.join(API_ROOT, 'src', 'test', 'member-list-repository-contract.ts');
const MEMBER_LIST_UNIT_TEST_PATH = path.join(API_ROOT, 'src', 'service', 'member-list.unit.test.ts');
const MEMBER_LIST_HANDLER_UNIT_TEST_PATH = path.join(HANDLERS_DIR, 'member-list.unit.test.ts');
const ADAPTER_BOUNDARY_WARMUP_PATHS = [
  ['service', 'adapter-boundary-fixture.ts'],
  ['adapters', 'mongoose', 'adapter-boundary-fixture.ts'],
  ['repository', 'mongoose', 'adapter-boundary-fixture.ts'],
  ['hono', 'index.ts'],
  ['models', 'comment.ts'],
  ['models', 'backlink.ts'],
  ['util', 'page-response.ts'],
  ['service', 'adapter-boundary-fixture.test.ts'],
  ['test', 'adapter-boundary-fixture.ts'],
].map((segments) => path.join(API_ROOT, 'src', ...segments));
const SERVICE_FIXTURE_PATH = path.join(API_ROOT, 'src', 'service', 'page-authorization-read.ts');

/** `no-restricted-syntax` is shared with the DB and `.duplicate()` guards, so match this guard by its message. */
function pageReadGuardMessages(messages: LintMessage[]): LintMessage[] {
  return messages.filter((m) => m.ruleId === 'no-restricted-syntax' && m.message.includes('loadGrantedPage'));
}

/**
 * Whether a source line suppresses (or reconfigures) `no-restricted-syntax` in any shape other than the one
 * allowed: a single-rule, line-comment `eslint-disable-next-line` that states why. A suppression naming no rule
 * counts too, since it silences this one along with everything else.
 */
function isForbiddenSuppression(line: string): boolean {
  if (/\/\*\s*eslint\s+[^*]*no-restricted-syntax/.test(line)) return true;
  const suppression = /(\/\/|\/\*)\s*eslint-disable(-next-line|-line)?(?=\s|\*\/|$)(.*)$/.exec(line);
  if (!suppression) return false;
  const rules = suppression[3].split('*/')[0].split(' -- ')[0].trim();
  if (rules === '') return true;
  return rules.includes('no-restricted-syntax') && !/^\s*\/\/ eslint-disable-next-line no-restricted-syntax -- \S/.test(line);
}

/**
 * Every distinct `filePath` context the suite lints under. Declared here,
 * below the fixture-path constants, so it references them instead of
 * repeating their values — a warm-up that drifts from the path an assertion
 * actually uses silently stops warming anything.
 */
const WARMUP_PATHS = [
  FIXTURE_PATH,
  DUPLICATE_GUARD_FIXTURE_PATH,
  REDIS_OPTS_PATH,
  HANDLER_FIXTURE_PATH,
  BACKLINK_HANDLER_PATH,
  SERVICE_FIXTURE_PATH,
  MEMBER_LIST_REPOSITORY_PATH,
  MEMBER_LIST_SERVICE_PATH,
  MEMBER_LIST_HANDLER_PATH,
  MEMBER_LIST_ROUTE_PATH,
  MEMBER_LIST_CONTRACT_PATH,
  MEMBER_LIST_UNIT_TEST_PATH,
  MEMBER_LIST_HANDLER_UNIT_TEST_PATH,
  REVISION_LIST_HANDLER_PATH,
  REVISION_LIST_SERVICE_PATH,
  REVISION_REPOSITORY_PATH,
  PAGE_REVISION_READ_AUTHORIZER_PATH,
  REVISION_LIST_CONTRACT_PATH,
  REVISION_LIST_UNIT_TEST_PATH,
  OBJECT_ID_PATH,
  RESPONSE_FIELDS_PATH,
  ...PAGE_LIST_PATHS,
  ...PAGE_VIEW_PATHS,
  ...PAGE_RELATION_WRITE_PATHS,
  ...ADAPTER_BOUNDARY_WARMUP_PATHS,
  path.join(API_ROOT, 'src', 'test', '__eslint-warmup-fixture__.ts'),
];

beforeAll(async () => {
  eslint = new ForkedESLint(API_ROOT);
  for (const warmupPath of WARMUP_PATHS) {
    await lintAt('export const warm = 1;\n', warmupPath);
  }
}, 30_000);

afterAll(() => {
  eslint.kill();
});

describe('flat config cost (packages/api/eslint.config.mjs)', () => {
  it('lints production source without asking for type-aware parsing', async () => {
    // `parserOptions.project` builds a whole TypeScript Program for every
    // lint of a production file — hundreds of megabytes resident — and not
    // one rule enabled here reads type information. That cost once pushed
    // this suite's warm-up past its hook timeout on a loaded CI runner.
    // Introducing a type-aware rule means designing the cost back in, which
    // starts by changing this assertion rather than discovering it in CI.
    await expect(eslint.inspect(DUPLICATE_GUARD_FIXTURE_PATH)).resolves.toBe(false);
  });
});

describe('B1 DB-bypass lint guard (packages/api/eslint.config.mjs)', () => {
  it('flags a MemberExpression call — mongoose.connect(...)', async () => {
    const messages = dbGuardMessages(await lint(`import mongoose from 'mongoose';\nmongoose.connect('mongodb://localhost:27017');\n`));
    expect(messages).toHaveLength(1);
    expect(messages[0].ruleId).toBe('no-restricted-syntax');
    expect(messages[0].severity).toBe(2); // 'error'
  });

  it('flags a MemberExpression call — mongoose.createConnection(...)', async () => {
    const messages = dbGuardMessages(await lint(`import mongoose from 'mongoose';\nmongoose.createConnection('mongodb://localhost:27017');\n`));
    expect(messages).toHaveLength(1);
    expect(messages[0].ruleId).toBe('no-restricted-syntax');
    expect(messages[0].severity).toBe(2);
  });

  it('flags a MemberExpression call — MongoMemoryServer.create(...)', async () => {
    const messages = dbGuardMessages(await lint(`import { MongoMemoryServer } from 'mongodb-memory-server';\nMongoMemoryServer.create();\n`));
    // Both the import itself (no-restricted-imports) and the call
    // (no-restricted-syntax) are flagged independently — the import
    // restriction blocks the module entirely, the syntax restriction
    // additionally blocks the call shape even if it were reached via a
    // re-export.
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(messages.some((m) => m.ruleId === 'no-restricted-syntax')).toBe(true);
    expect(messages.every((m) => m.severity === 2)).toBe(true);
  });

  it('flags a named import — import { connect } from "mongoose"', async () => {
    const messages = dbGuardMessages(await lint(`import { connect } from 'mongoose';\nconnect('mongodb://localhost:27017');\n`));
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
    expect(messages.every((m) => m.severity === 2)).toBe(true);
  });

  it('flags a named import — import { createConnection } from "mongoose"', async () => {
    const messages = dbGuardMessages(await lint(`import { createConnection } from 'mongoose';\ncreateConnection('mongodb://localhost:27017');\n`));
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('flags a destructuring assignment — const { connect } = mongoose', async () => {
    const messages = dbGuardMessages(await lint(`import mongoose from 'mongoose';\nconst { connect } = mongoose;\nconnect('mongodb://localhost:27017');\n`));
    expect(messages.some((m) => m.ruleId === 'no-restricted-syntax')).toBe(true);
    expect(messages.every((m) => m.severity === 2)).toBe(true);
  });

  it('flags a destructuring assignment — const { createConnection } = mongoose', async () => {
    const messages = dbGuardMessages(
      await lint(`import mongoose from 'mongoose';\nconst { createConnection } = mongoose;\ncreateConnection('mongodb://localhost:27017');\n`),
    );
    expect(messages.some((m) => m.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('flags a bare `mongodb` driver import', async () => {
    const messages = dbGuardMessages(await lint(`import { MongoClient } from 'mongodb';\nvoid MongoClient;\n`));
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('does NOT flag the harness-blessed default import + model registration (control — proves the rule is not over-broad)', async () => {
    const messages = dbGuardMessages(await lint(`import mongoose from 'mongoose';\nmongoose.model('Foo', new mongoose.Schema({}));\n`));
    expect(messages).toHaveLength(0);
  });

  it('does NOT flag destructuring an unrelated member off mongoose (e.g. Types) — only connect/createConnection are restricted', async () => {
    const messages = dbGuardMessages(await lint(`import mongoose from 'mongoose';\nconst { Types } = mongoose;\nvoid Types;\n`));
    expect(messages).toHaveLength(0);
  });

  it(
    'does NOT flag the same violating code when the virtual filePath is inside src/test/** — the ' +
      'harness-implementation carve-out `eslint.config.mjs` requires (AC2), not a coverage gap: every file ' +
      'in this directory today is either harness implementation or a harness-only unit test that ' +
      "legitimately opens a real connection (see this rule's own doc comment in `eslint.config.mjs`)",
    async () => {
      const [result] = await eslint.lintText(`import mongoose from 'mongoose';\nmongoose.connect('mongodb://localhost:27017');\n`, {
        filePath: path.join(API_ROOT, 'src', 'test', '__eslint-db-guard-fixture__.test.ts'),
      });
      expect(dbGuardMessages(result.messages)).toHaveLength(0);
    },
  );
});

describe('feature-redis-subscriber-crash-fix duplicate() guard (packages/api/eslint.config.mjs)', () => {
  it('flags a direct .duplicate() call on a production Redis client', async () => {
    const messages = duplicateGuardMessages(await lintAt(`const dup = client.duplicate();\nvoid dup;\n`, DUPLICATE_GUARD_FIXTURE_PATH));
    expect(messages).toHaveLength(1);
    expect(messages[0].ruleId).toBe('no-restricted-syntax');
    expect(messages[0].severity).toBe(2); // 'error'
    expect(messages[0].message).toContain('duplicateWithErrorHandler');
  });

  it('does NOT flag a call through duplicateWithErrorHandler (control — proves the rule targets the raw call, not the helper)', async () => {
    const messages = duplicateGuardMessages(
      await lintAt(
        `import { duplicateWithErrorHandler } from 'src/util/redis-opts';\nconst dup = duplicateWithErrorHandler(client, 'label');\nvoid dup;\n`,
        DUPLICATE_GUARD_FIXTURE_PATH,
      ),
    );
    expect(messages).toHaveLength(0);
  });

  it('does NOT flag a direct .duplicate() call inside src/util/redis-opts.ts itself — the one file the guard excludes', async () => {
    const messages = duplicateGuardMessages(await lintAt(`const dup = client.duplicate();\nvoid dup;\n`, REDIS_OPTS_PATH));
    expect(messages).toHaveLength(0);
  });

  it('flags a direct .duplicate() call in a *.test.ts file too — AC-3 draws no test-file exception, only src/util/redis-opts.ts is exempt', async () => {
    const messages = duplicateGuardMessages(
      await lintAt(
        `const dup = client.duplicate();\nvoid dup;\n`,
        path.join(API_ROOT, 'src', 'hono', 'handlers', '__eslint-duplicate-guard-fixture__.test.ts'),
      ),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].ruleId).toBe('no-restricted-syntax');
    expect(messages[0].severity).toBe(2); // 'error'
    expect(messages[0].message).toContain('duplicateWithErrorHandler');
  });

  it('flags a direct .duplicate() call under src/test/** too — same reasoning as the *.test.ts case above', async () => {
    const messages = duplicateGuardMessages(
      await lintAt(`const dup = client.duplicate();\nvoid dup;\n`, path.join(API_ROOT, 'src', 'test', '__eslint-duplicate-guard-fixture__.ts')),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].ruleId).toBe('no-restricted-syntax');
    expect(messages[0].severity).toBe(2); // 'error'
  });
});

describe('read layer dependency guard — member list (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');

  type Entry = { file: string; value: ReadonlyArray<readonly [string, string]>; typeOnly: ReadonlyArray<readonly [string, string]> };
  const portType = ['src/repository/member-list-repository', 'MemberListRepository'] as const;
  const serviceType = ['src/service/member-list', 'ListMembers'] as const;
  const ENTRIES: ReadonlyArray<Entry> = [
    { file: MEMBER_LIST_REPOSITORY_PATH, value: [], typeOnly: [] },
    { file: MEMBER_LIST_SERVICE_PATH, value: [['src/util/pagination', 'pagerByTotal']], typeOnly: [portType] },
    { file: MEMBER_LIST_HANDLER_PATH, value: [], typeOnly: [['@crowi/api-contract', 'ListUsersRequest'], serviceType] },
    {
      file: MEMBER_LIST_ROUTE_PATH,
      value: [
        ['@crowi/api-contract', 'listMembersRoute'],
        ['debug', 'Debug'],
        ['../middleware/auth', 'createJwtAuth'],
        ['../middleware/require-scope', 'applyScope'],
        ['./member-list', 'handleMemberList'],
        ['./_helpers/errors', 'INTERNAL_ERROR_BODY'],
      ],
      typeOnly: [['@hono/zod-openapi', 'OpenAPIHono'], ['src/crowi', 'Crowi'], ['../app', 'CrowiHonoBindings'], serviceType],
    },
    { file: MEMBER_LIST_CONTRACT_PATH, value: [], typeOnly: [portType] },
    {
      file: MEMBER_LIST_UNIT_TEST_PATH,
      value: [
        ['./member-list', 'createMemberListService'],
        ['src/test/member-list-repository-contract', 'memberListFixture'],
      ],
      typeOnly: [portType],
    },
    { file: MEMBER_LIST_HANDLER_UNIT_TEST_PATH, value: [['./member-list', 'handleMemberList']], typeOnly: [serviceType] },
  ];
  const CASES = ENTRIES.flatMap((entry) => [
    ...entry.value.map(([source, name]) => ({ file: entry.file, source, name, kind: 'value' as const })),
    ...entry.typeOnly.map(([source, name]) => ({ file: entry.file, source, name, kind: 'type' as const })),
  ]);

  it.each(CASES)('allows $kind import of $source in $file', async ({ file, source, name, kind }) => {
    const code =
      kind === 'type'
        ? `import type { ${name} } from '${source}';\nexport type T = ${name};\n`
        : `import { ${name} } from '${source}';\nexport const v = ${name};\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(
    ENTRIES.flatMap((entry) => entry.typeOnly.map(([source, name]) => ({ file: entry.file, source, name }))),
  )('refuses value, side-effect and runtime re-export of $source in $file', async ({ file, source, name }) => {
    expect((await guard(`import '${source}';\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`import { ${name} } from '${source}';\nexport const v = ${name};\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`export { ${name} } from '${source}';\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`export * from '${source}';\n`, file)).length).toBeGreaterThan(0);
  });

  it.each(ENTRIES.map((entry) => ({ file: entry.file })))('refuses imports outside the allowed table in $file', async ({ file }) => {
    const refused = [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { UserModel } from 'src/models/user';\nexport type T = UserModel;\n",
      "import { createMongooseMemberListRepository } from 'src/repository/mongoose/member-list-repository';\nexport const r = createMongooseMemberListRepository;\n",
      "import { x } from 'src/service/member-list-extra';\nexport const y = x;\n",
      "import { crowi } from 'src/test/setup';\nexport const c = crowi;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "import m = require('mongoose');\nexport const v = m;\n",
      "export type M = typeof import('mongoose');\n",
      'const dup = client.duplicate();\nexport const v = dup;\n',
      "import { loadGrantedPage } from 'src/util/ts-rest-helpers';\nexport const v = loadGrantedPage;\n",
    ];
    for (const code of refused) {
      expect({ code, count: (await guard(code, file)).length > 0 }).toEqual({ code, count: true });
    }
  });

  it('refuses Crowi, Hono Context and model calls outside the route registration', async () => {
    const crowi = "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n";
    const context = "import type { Context } from 'hono';\nexport type C = Context;\n";
    for (const file of [MEMBER_LIST_SERVICE_PATH, MEMBER_LIST_HANDLER_PATH, MEMBER_LIST_CONTRACT_PATH]) {
      expect((await guard(crowi, file)).length).toBeGreaterThan(0);
      expect((await guard(context, file)).length).toBeGreaterThan(0);
    }
    expect((await guard(context, MEMBER_LIST_ROUTE_PATH)).length).toBeGreaterThan(0);
    expect(
      (await guard("export const m = (crowi: { model: (n: string) => unknown }) => crowi.model('User');\n", MEMBER_LIST_ROUTE_PATH)).length,
    ).toBeGreaterThan(0);
  });

  it('refuses Page reads in the production files and mongoose in the unit tests', async () => {
    const pageRead = "declare const Page: { findById: (id: string) => unknown };\nvoid Page.findById('x');\n";
    expect((await guard(pageRead, MEMBER_LIST_SERVICE_PATH)).length).toBeGreaterThan(0);
    expect((await guard("import { connect } from 'mongoose';\nexport const c = connect;\n", MEMBER_LIST_UNIT_TEST_PATH)).length).toBeGreaterThan(0);
    expect(
      (await guard("import mongoose from 'mongoose';\nexport const c = mongoose.connect('x');\n", MEMBER_LIST_HANDLER_UNIT_TEST_PATH)).length,
    ).toBeGreaterThan(0);
  });
});

describe('read layer dependency guard — revision list (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');

  it.each([
    ['@crowi/api-contract', "import type { PageUser } from '@crowi/api-contract';\nexport type T = PageUser;\n"],
    ['debug', "import Debug from 'debug';\nexport const d = Debug;\n"],
    ['./_helpers/errors', "import { PAGE_NOT_FOUND_BODY } from './_helpers/errors';\nexport const b = PAGE_NOT_FOUND_BODY;\n"],
    ['src/service/revision-list', "import type { ListRevisions } from 'src/service/revision-list';\nexport type T = ListRevisions;\n"],
    ['src/util/object-id', "import { isValidObjectId } from 'src/util/object-id';\nexport const v = isValidObjectId;\n"],
    ['src/util/response-fields', "import { toISOStringOrNull } from 'src/util/response-fields';\nexport const v = toISOStringOrNull;\n"],
  ])('lets the handler import %s', async (_label, code) => {
    expect(await guard(code, REVISION_LIST_HANDLER_PATH)).toHaveLength(0);
  });

  it.each([
    ['mongoose', "import { Types } from 'mongoose';\nexport const t = Types;\n"],
    ['a model', "import type { RevisionModel } from 'src/models/revision';\nexport type T = RevisionModel;\n"],
    [
      'the Mongoose repository',
      "import { createMongooseRevisionRepository } from 'src/repository/mongoose/revision-repository';\nexport const r = createMongooseRevisionRepository;\n",
    ],
    [
      'the authorizer adapter',
      "import { createPageRevisionReadAuthorizer } from 'src/adapters/mongoose/revision-list-authorizer';\nexport const r = createPageRevisionReadAuthorizer;\n",
    ],
    ['Crowi', "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n"],
    ['a DB-backed helper', "import { loadGrantedPage } from 'src/util/ts-rest-helpers';\nexport const v = loadGrantedPage;\n"],
    ['the app bindings', "import type { CrowiHonoBindings } from '../app';\nexport type U = CrowiHonoBindings['Variables']['user'];\n"],
    ['hono', "import type { Context } from 'hono';\nexport type C = Context;\n"],
    ['a prefix of an allowed name', "import { x } from 'src/util/object-id-extra';\nexport const y = x;\n"],
  ])('refuses the handler importing %s', async (_label, code) => {
    expect((await guard(code, REVISION_LIST_HANDLER_PATH)).length).toBeGreaterThan(0);
  });

  it.each([
    ['require', "const m = require('mongoose');\nexport const v = m;\n"],
    ['a dynamic import', "export const load = () => import('mongoose');\n"],
    ['an import-equals', "import m = require('mongoose');\nexport const v = m;\n"],
    ['typeof import', "export type M = typeof import('mongoose');\n"],
  ])('refuses %s in the handler', async (_label, code) => {
    expect((await guard(code, REVISION_LIST_HANDLER_PATH)).length).toBeGreaterThan(0);
  });

  it('refuses a type reached through Context<CrowiHonoBindings> by refusing the imports that start it', async () => {
    const code =
      "import type { Context } from 'hono';\nimport type { CrowiHonoBindings } from '../app';\nexport type U = Context<CrowiHonoBindings>['var']['user'];\n";
    expect((await guard(code, REVISION_LIST_HANDLER_PATH)).length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the pagination helper and its unit test dependency-free', async () => {
    const pagination = path.join(API_ROOT, 'src', 'util', 'pagination.ts');
    const paginationTest = path.join(API_ROOT, 'src', 'util', 'pagination.unit.test.ts');
    expect((await guard("import { Types } from 'mongoose';\nexport const t = Types;\n", pagination)).length).toBeGreaterThan(0);
    expect((await guard("import { pagerByTotal } from 'src/util/pagination';\nexport const p = pagerByTotal;\n", REVISION_LIST_SERVICE_PATH)).length).toBe(0);
    expect(await guard("import { pagerByTotal } from './pagination';\nexport const p = pagerByTotal;\n", paginationTest)).toHaveLength(0);
    expect((await guard("import { connect } from 'mongoose';\nexport const c = connect;\n", paginationTest)).length).toBeGreaterThan(0);
  });

  it('keeps the service, the object id helper and the response field helper on their own lists', async () => {
    expect((await guard("import type { Types } from 'mongoose';\nexport type T = Types.ObjectId;\n", REVISION_LIST_SERVICE_PATH)).length).toBeGreaterThan(0);
    expect(
      (await guard("import type { PageUser } from '@crowi/api-contract';\nexport type T = PageUser;\n", REVISION_LIST_SERVICE_PATH)).length,
    ).toBeGreaterThan(0);
    expect((await guard("import Debug from 'debug';\nexport const d = Debug;\n", OBJECT_ID_PATH)).length).toBeGreaterThan(0);
    expect(await guard("import type { PageUser } from '@crowi/api-contract';\nexport type T = PageUser;\n", RESPONSE_FIELDS_PATH)).toHaveLength(0);
    expect((await guard("import Debug from 'debug';\nexport const d = Debug;\n", RESPONSE_FIELDS_PATH)).length).toBeGreaterThan(0);
  });

  const TYPE_ONLY: ReadonlyArray<{ label: string; file: string; source: string; name: string }> = [
    { label: 'the handler', file: REVISION_LIST_HANDLER_PATH, source: 'src/repository/revision-repository', name: 'RevisionListRow' },
    { label: 'the service', file: REVISION_LIST_SERVICE_PATH, source: 'src/repository/revision-repository', name: 'RevisionRepository' },
    { label: 'the service', file: REVISION_LIST_SERVICE_PATH, source: 'src/service/page-revision-read-authorizer', name: 'PageRevisionReadAuthorizer' },
    { label: 'the authorizer type', file: PAGE_REVISION_READ_AUTHORIZER_PATH, source: 'src/repository/revision-repository', name: 'RevisionReadScope' },
    { label: 'the contract', file: REVISION_LIST_CONTRACT_PATH, source: 'src/repository/revision-repository', name: 'RevisionRepository' },
    { label: 'the service unit test', file: REVISION_LIST_UNIT_TEST_PATH, source: 'src/repository/revision-repository', name: 'RevisionRepository' },
    {
      label: 'the service unit test',
      file: REVISION_LIST_UNIT_TEST_PATH,
      source: 'src/service/page-revision-read-authorizer',
      name: 'PageRevisionReadAuthorizer',
    },
  ];

  it.each(TYPE_ONLY)('lets $label import type from $source and refuses it at runtime', async ({ file, source, name }) => {
    expect(await guard(`import type { ${name} } from '${source}';\nexport type T = ${name};\n`, file)).toHaveLength(0);
    expect(await guard(`export type { ${name} } from '${source}';\n`, file)).toHaveLength(0);
    expect((await guard(`import '${source}';\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`import { ${name} } from '${source}';\nexport const v = ${name};\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`import { type ${name} } from '${source}';\nexport type T = ${name};\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`export { ${name} } from '${source}';\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`export * from '${source}';\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([
    ['the authorizer type', PAGE_REVISION_READ_AUTHORIZER_PATH],
    ['the repository type', REVISION_REPOSITORY_PATH],
    ['the contract', REVISION_LIST_CONTRACT_PATH],
  ])('refuses mongoose and the adapters in %s', async (_label, file) => {
    expect((await guard("import { Types } from 'mongoose';\nexport const t = Types;\n", file)).length).toBeGreaterThan(0);
    expect((await guard("import type Crowi from 'src/crowi';\nexport type T = Crowi;\n", file)).length).toBeGreaterThan(0);
    expect(
      (
        await guard(
          "import { createMongooseRevisionRepository } from 'src/repository/mongoose/revision-repository';\nexport const r = createMongooseRevisionRepository;\n",
          file,
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it('refuses any import from the repository type module', async () => {
    expect(
      (await guard("import type { RevisionListRow } from 'src/repository/revision-repository';\nexport type T = RevisionListRow;\n", REVISION_REPOSITORY_PATH))
        .length,
    ).toBeGreaterThan(0);
  });

  it.each([
    ['require', "const m = require('mongoose');\nexport const v = m;\n"],
    ['a dynamic import', "export const load = () => import('mongoose');\n"],
    ['an import-equals', "import m = require('mongoose');\nexport const v = m;\n"],
    ['typeof import', "export type M = typeof import('mongoose');\n"],
  ])('refuses %s in the contract', async (_label, code) => {
    expect((await guard(code, REVISION_LIST_CONTRACT_PATH)).length).toBeGreaterThan(0);
  });

  it('refuses mongoose in the revision list service unit test', async () => {
    expect((await guard("import { Types } from 'mongoose';\nexport const t = Types;\n", REVISION_LIST_UNIT_TEST_PATH)).length).toBeGreaterThan(0);
    expect(
      await guard(
        "import type { RevisionReadScope } from 'src/repository/revision-repository';\nimport { describeRevisionListRepositoryContract } from 'src/test/revision-list-repository-contract';\nimport { createRevisionListService } from './revision-list';\nexport const v = [describeRevisionListRepositoryContract, createRevisionListService];\nexport type T = RevisionReadScope;\n",
        REVISION_LIST_UNIT_TEST_PATH,
      ),
    ).toHaveLength(0);
    expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", REVISION_LIST_UNIT_TEST_PATH)).length).toBeGreaterThan(0);
    // The ordinary test guards still apply to this file.
    expect((await guard('mongoose.connect(uri);\n', REVISION_LIST_UNIT_TEST_PATH)).length).toBeGreaterThan(0);
    expect((await guard('void client.duplicate();\n', REVISION_LIST_UNIT_TEST_PATH)).length).toBeGreaterThan(0);
  });

  it('keeps the .duplicate() and Page read guards on the revision list handler', async () => {
    expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', REVISION_LIST_HANDLER_PATH)).length).toBeGreaterThan(0);
    expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', REVISION_LIST_HANDLER_PATH))).toHaveLength(1);
  });
});

describe('read layer dependency guard — revision detail (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const PORT = at('service', 'revision-render-artifacts.ts');
  const SERVICE = at('service', 'revision-detail.ts');
  const RESPONSE = at('util', 'revision-response.ts');
  const HANDLER = at('hono', 'handlers', 'revision-detail.ts');
  const REGISTRATION = at('hono', 'handlers', 'revision.ts');
  const CONTRACT = at('test', 'revision-detail-repository-contract.ts');
  const SERVICE_UNIT = at('service', 'revision-detail.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'revision-detail.unit.test.ts');

  const ALLOWED: ReadonlyArray<[string, string, string]> = [
    [PORT, 'src/repository/revision-repository', 'type'],
    [PORT, '@crowi/plugin-api', 'type'],
    [SERVICE, 'src/service/revision-render-artifacts', 'type'],
    [SERVICE, 'src/service/page-revision-read-authorizer', 'type'],
    [RESPONSE, '@crowi/api-contract', 'type'],
    [RESPONSE, 'src/util/response-fields', 'value'],
    [HANDLER, 'src/util/revision-response', 'value'],
    [HANDLER, 'src/service/revision-detail', 'type'],
    [HANDLER, 'debug', 'value'],
    [REGISTRATION, '../middleware/auth', 'value'],
    [REGISTRATION, './revision-detail', 'value'],
    [REGISTRATION, 'src/util/rendered-ast-negotiation', 'value'],
    [REGISTRATION, 'src/crowi', 'type'],
    [REGISTRATION, 'src/service/revision-detail', 'type'],
    [CONTRACT, 'src/test/revision-list-repository-contract', 'value'],
    [SERVICE_UNIT, './revision-detail', 'value'],
    [SERVICE_UNIT, 'src/test/revision-detail-repository-contract', 'value'],
    [HANDLER_UNIT, 'src/util/revision-response', 'value'],
    [HANDLER_UNIT, 'src/service/revision-detail', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
    expect((await guard(`import '${source}';\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([
    PORT,
    SERVICE,
    RESPONSE,
    HANDLER,
    REGISTRATION,
    CONTRACT,
    SERVICE_UNIT,
    HANDLER_UNIT,
  ])('refuses mongoose, models and adapters in %s', async (file) => {
    expect((await guard("import { Types } from 'mongoose';\nexport const t = Types;\n", file)).length).toBeGreaterThan(0);
    expect((await guard("import type { RevisionModel } from 'src/models/revision';\nexport type T = RevisionModel;\n", file)).length).toBeGreaterThan(0);
    expect(
      (
        await guard(
          "import { createMongooseRevisionRepository } from 'src/repository/mongoose/revision-repository';\nexport const r = createMongooseRevisionRepository;\n",
          file,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect((await guard("const m = require('mongoose');\nexport const v = m;\n", file)).length).toBeGreaterThan(0);
    expect((await guard("export const load = () => import('mongoose');\n", file)).length).toBeGreaterThan(0);
  });

  it('keeps route registration off the model, DB helpers and the renderer', async () => {
    expect((await guard("export const f = (crowi: { model: (n: string) => unknown }) => crowi.model('Revision');\n", REGISTRATION)).length).toBeGreaterThan(0);
    expect(
      (
        await guard(
          "import { computeRevisionRenderArtifactsAsync } from 'src/util/page-response';\nexport const f = computeRevisionRenderArtifactsAsync;\n",
          REGISTRATION,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(
      (
        await guard(
          "import { findReachableRevision } from 'src/service/page-access/revision-reachability';\nexport const f = findReachableRevision;\n",
          REGISTRATION,
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it('keeps the unit tests database-free while keeping the ordinary test guards', async () => {
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
      expect((await guard('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the .duplicate() and Page read guards on the detail handler and registration', async () => {
    for (const file of [HANDLER, REGISTRATION]) {
      expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
      expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', file))).toHaveLength(1);
    }
  });
});

describe('read layer dependency guard — page relations read (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const AUTHORIZER_PORT = at('service', 'page-read-authorizer.ts');
  const REPOSITORY = at('repository', 'seen-repository.ts');
  const COMMENT_REPOSITORY = at('repository', 'comment-repository.ts');
  const SERVICE = at('service', 'page-relations-read.ts');
  const COMMENTS_SERVICE = at('service', 'page-comments-read.ts');
  const USER_RESPONSE = at('util', 'user-public-response.ts');
  const COMMENT_RESPONSE = at('util', 'comment-response.ts');
  const HANDLER = at('hono', 'handlers', 'page-relations-read.ts');
  const COMMENTS_HANDLER = at('hono', 'handlers', 'page-comments.ts');
  const RELATED_READ_HELPER = at('hono', 'handlers', '_helpers', 'related-page-read.ts');
  const CONTRACT = at('test', 'page-relations-repository-contract.ts');
  const SERVICE_UNIT = at('service', 'page-relations-read.unit.test.ts');
  const COMMENTS_SERVICE_UNIT = at('service', 'page-comments-read.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'page-relations-read.unit.test.ts');
  const COMMENTS_HANDLER_UNIT = at('hono', 'handlers', 'page-comments.unit.test.ts');
  const USER_RESPONSE_UNIT = at('util', 'user-public-response.unit.test.ts');
  const COMMENT_RESPONSE_UNIT = at('util', 'comment-response.unit.test.ts');

  const ALL = [
    AUTHORIZER_PORT,
    REPOSITORY,
    COMMENT_REPOSITORY,
    SERVICE,
    COMMENTS_SERVICE,
    USER_RESPONSE,
    COMMENT_RESPONSE,
    HANDLER,
    COMMENTS_HANDLER,
    RELATED_READ_HELPER,
    CONTRACT,
    SERVICE_UNIT,
    COMMENTS_SERVICE_UNIT,
    HANDLER_UNIT,
    COMMENTS_HANDLER_UNIT,
    USER_RESPONSE_UNIT,
    COMMENT_RESPONSE_UNIT,
  ];

  const ALLOWED: ReadonlyArray<[string, string, string]> = [
    [SERVICE, 'src/service/page-read-authorizer', 'value'],
    [SERVICE, 'src/repository/seen-repository', 'type'],
    [SERVICE, 'src/repository/like-repository', 'type'],
    [SERVICE, 'src/repository/watcher-repository', 'type'],
    [SERVICE, 'src/repository/user-repository', 'type'],
    [SERVICE, 'src/repository/activity-repository', 'type'],
    [COMMENTS_SERVICE, 'src/service/page-read-authorizer', 'value'],
    [COMMENTS_SERVICE, 'src/repository/comment-repository', 'type'],
    [USER_RESPONSE, '@crowi/api-contract', 'value'],
    [USER_RESPONSE, 'src/util/response-fields', 'value'],
    [COMMENT_RESPONSE, 'src/util/response-fields', 'value'],
    [COMMENT_RESPONSE, '@crowi/api-contract', 'type'],
    [COMMENT_RESPONSE, 'src/repository/comment-repository', 'type'],
    [HANDLER, './_helpers/errors', 'value'],
    [HANDLER, './_helpers/related-page-read', 'value'],
    [COMMENTS_HANDLER, './_helpers/related-page-read', 'value'],
    [RELATED_READ_HELPER, './errors', 'value'],
    [RELATED_READ_HELPER, 'src/util/object-id', 'value'],
    [HANDLER, 'src/util/user-public-response', 'value'],
    [HANDLER, 'src/service/page-relations-read', 'type'],
    [COMMENTS_HANDLER, 'src/util/comment-response', 'value'],
    [COMMENTS_HANDLER, 'src/service/page-comments-read', 'type'],
    [CONTRACT, 'src/test/revision-list-repository-contract', 'value'],
    [CONTRACT, 'src/repository/comment-repository', 'type'],
    [SERVICE_UNIT, './page-relations-read', 'value'],
    [SERVICE_UNIT, 'src/service/page-read-authorizer', 'value'],
    [SERVICE_UNIT, 'src/test/page-relations-repository-contract', 'value'],
    [COMMENTS_SERVICE_UNIT, './page-comments-read', 'value'],
    [COMMENTS_SERVICE_UNIT, 'src/service/page-read-authorizer', 'type'],
    [HANDLER_UNIT, './page-relations-read', 'value'],
    [HANDLER_UNIT, 'src/util/user-public-response', 'value'],
    [HANDLER_UNIT, 'src/service/page-relations-read', 'type'],
    [COMMENTS_HANDLER_UNIT, './page-comments', 'value'],
    [COMMENTS_HANDLER_UNIT, 'src/service/page-comments-read', 'type'],
    [USER_RESPONSE_UNIT, './user-public-response', 'value'],
    [COMMENT_RESPONSE_UNIT, './comment-response', 'value'],
    [COMMENT_RESPONSE_UNIT, 'src/repository/comment-repository', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each([HANDLER, COMMENTS_HANDLER])('refuses %s importing the object id helper directly', async (file) => {
    expect((await guard("import { isValidObjectId } from 'src/util/object-id';\nexport const v = isValidObjectId;\n", file)).length).toBeGreaterThan(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each(ALL)('refuses mongoose, models, Crowi, adapters and Hono contexts in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { SeenModel } from 'src/models/seen';\nexport type T = SeenModel;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { createMongooseSeenRepository } from 'src/repository/mongoose/seen-repository';\nexport const r = createMongooseSeenRepository;\n",
      "import { createPageReadAuthorizer } from 'src/adapters/mongoose/page-read-authorizer';\nexport const r = createPageReadAuthorizer;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "import { loadGrantedPage } from 'src/util/ts-rest-helpers';\nexport const l = loadGrantedPage;\n",
      "import { x } from 'src/service/page-read-authorizer-extra';\nexport const v = x;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free while keeping the ordinary test guards', async () => {
    for (const file of [SERVICE_UNIT, COMMENTS_SERVICE_UNIT, HANDLER_UNIT, COMMENTS_HANDLER_UNIT, USER_RESPONSE_UNIT, COMMENT_RESPONSE_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
      expect((await guard('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the .duplicate() and Page read guards on the new production files', async () => {
    for (const file of [HANDLER, COMMENTS_HANDLER, SERVICE, at('adapters', 'mongoose', 'page-read-authorizer.ts')]) {
      expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
      expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', file))).toHaveLength(1);
    }
  });

  it('applies the Page read guard to the adapter outside handlers: findById is refused, the authorized read is not', async () => {
    const adapter = at('adapters', 'mongoose', 'page-read-authorizer.ts');
    const bound = (statement: string) => `const Page = crowi.model('Page');\n${statement}\n`;
    expect(pageReadGuardMessages(await lintAt(bound('void Page.findById(id);'), adapter))).toHaveLength(1);
    expect(pageReadGuardMessages(await lintAt(bound('void Page.findPageByIdAndGrantedUser(id, user);'), adapter))).toHaveLength(0);
    expect(pageReadGuardMessages(await lintAt(bound('void Page.authorizePageReadById(id, user);'), adapter))).toHaveLength(0);
  });
});

describe('read layer dependency guard — page view (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const SERVICE = at('service', 'page-view.ts');
  const RESPONSE = at('util', 'page-view-response.ts');
  const AST_VALUE = at('util', 'rendered-ast-value.ts');
  const HANDLER = at('hono', 'handlers', 'page-view.ts');
  const SERVICE_UNIT = at('service', 'page-view.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'page-view.unit.test.ts');
  const COMMENT_ROUTES = at('hono', 'handlers', 'comment.ts');

  const ALLOWED: ReadonlyArray<[string, string, string]> = [
    [SERVICE, 'src/service/page-list-relations', 'value'],
    [SERVICE, 'src/repository/page-repository', 'type'],
    [SERVICE, 'src/service/page-read-authorizer', 'type'],
    [RESPONSE, 'src/util/page-list-response', 'value'],
    [RESPONSE, 'src/util/rendered-ast-value', 'value'],
    [RESPONSE, 'src/service/page-view', 'type'],
    [AST_VALUE, '@crowi/api-contract', 'type'],
    [HANDLER, './_helpers/errors', 'value'],
    [HANDLER, 'src/util/page-view-response', 'value'],
    [HANDLER, 'src/service/page-view', 'type'],
    [SERVICE_UNIT, './page-view', 'value'],
    [HANDLER_UNIT, 'src/util/page-view-response', 'value'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([SERVICE, RESPONSE, AST_VALUE, HANDLER, SERVICE_UNIT, HANDLER_UNIT])('refuses models, adapters and the Hono context in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { PageModel } from 'src/models/page';\nexport type T = PageModel;\n",
      "import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';\nexport const r = createMongoosePageRepository;\n",
      "import { createPageReadAuthorizer } from 'src/adapters/mongoose/page-read-authorizer';\nexport const r = createPageReadAuthorizer;\n",
      "import { pickRenderedAstShape } from 'src/util/rendered-ast-negotiation';\nexport const r = pickRenderedAstShape;\n",
      "export const load = () => import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free', async () => {
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });

  it('refuses the raw Page read statics in a handler, and keeps the comment routes off the repository adapters', async () => {
    for (const name of ['locatePageForRead', 'authorizeLocatedPageRead', 'completeLocatedPageRead', 'findReadableList', 'locateListPortalForRead']) {
      expect(pageReadGuardMessages(await lintAt(`const Page = crowi.model('Page');\nvoid Page.${name}(x);\n`, HANDLER)).length).toBeGreaterThan(0);
    }
    expect(
      (await guard("import { toCommentRow } from 'src/repository/mongoose/comment-repository';\nexport const r = toCommentRow;\n", COMMENT_ROUTES)).length,
    ).toBeGreaterThan(0);
    expect(
      (await guard("import type { PageCommentRow } from 'src/repository/comment-repository';\nexport type T = PageCommentRow;\n", COMMENT_ROUTES)).length,
    ).toBe(0);
  });
});

describe('read layer dependency guard — page list scope and user page lists (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const SCOPE = at('service', 'page-list-read-scope.ts');
  const AUTHORIZER_PORT = at('service', 'page-list-read-authorizer.ts');
  const REPOSITORY = at('repository', 'page-repository.ts');
  const RELATIONS = at('service', 'page-list-relations.ts');
  const SERVICE = at('service', 'user-page-list.ts');
  const RESPONSE = at('util', 'page-list-response.ts');
  const HANDLER = at('hono', 'handlers', 'user-page-list.ts');
  const CONTRACT = at('test', 'page-list-repository-contract.ts');
  const SERVICE_UNIT = at('service', 'user-page-list.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'user-page-list.unit.test.ts');

  const ALL = [SCOPE, AUTHORIZER_PORT, REPOSITORY, RELATIONS, SERVICE, RESPONSE, HANDLER, CONTRACT, SERVICE_UNIT, HANDLER_UNIT];

  const ALLOWED: ReadonlyArray<[string, string, string]> = [
    [AUTHORIZER_PORT, 'src/service/page-list-read-scope', 'type'],
    [REPOSITORY, 'src/service/page-list-read-scope', 'type'],
    [REPOSITORY, 'src/repository/revision-repository', 'type'],
    [RELATIONS, 'src/repository/page-repository', 'type'],
    [RELATIONS, 'src/repository/like-repository', 'type'],
    [RELATIONS, 'src/repository/seen-repository', 'type'],
    [SERVICE, 'src/service/user-profile-status', 'value'],
    [SERVICE, 'src/service/page-list-relations', 'value'],
    [SERVICE, 'src/service/page-list-read-authorizer', 'value'],
    [SERVICE, 'src/util/pagination', 'value'],
    [SERVICE, 'src/repository/page-repository', 'type'],
    [SERVICE, 'src/repository/user-repository', 'type'],
    [SERVICE, 'src/repository/like-repository', 'type'],
    [SERVICE, 'src/repository/seen-repository', 'type'],
    [SERVICE, 'src/service/page-list-read-scope', 'type'],
    [RESPONSE, 'src/util/response-fields', 'value'],
    [RESPONSE, 'src/util/revision-response', 'value'],
    [RESPONSE, '@crowi/api-contract', 'type'],
    [RESPONSE, 'src/repository/page-repository', 'type'],
    [RESPONSE, 'src/service/page-list-relations', 'type'],
    [HANDLER, 'src/util/page-list-response', 'value'],
    [HANDLER, '@crowi/api-contract', 'type'],
    [HANDLER, 'src/service/user-page-list', 'type'],
    [CONTRACT, 'src/test/revision-list-repository-contract', 'value'],
    [CONTRACT, 'src/service/page-list-read-scope', 'type'],
    [CONTRACT, 'src/repository/page-repository', 'type'],
    [CONTRACT, 'src/repository/user-repository', 'type'],
    [CONTRACT, 'src/repository/like-repository', 'type'],
    [CONTRACT, 'src/repository/seen-repository', 'type'],
    [SERVICE_UNIT, './user-page-list', 'value'],
    [SERVICE_UNIT, 'src/service/page-list-relations', 'value'],
    [SERVICE_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [SERVICE_UNIT, 'src/service/page-list-read-scope', 'type'],
    [SERVICE_UNIT, 'src/service/page-list-read-authorizer', 'type'],
    [SERVICE_UNIT, 'src/repository/page-repository', 'type'],
    [HANDLER_UNIT, './user-page-list', 'value'],
    [HANDLER_UNIT, 'src/util/page-list-response', 'value'],
    [HANDLER_UNIT, 'src/service/user-page-list', 'type'],
    [HANDLER_UNIT, 'src/repository/page-repository', 'type'],
    [HANDLER_UNIT, 'src/service/page-list-relations', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each(ALL)('refuses mongoose, models, Crowi, adapters and Hono contexts in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { PageModel } from 'src/models/page';\nexport type T = PageModel;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';\nexport const r = createMongoosePageRepository;\n",
      "import { createPageListReadAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';\nexport const r = createPageListReadAuthorizer;\n",
      "import { buildPageListReadFilter } from 'src/models/page-list-read-filter';\nexport const f = buildPageListReadFilter;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "import { x } from 'src/service/page-list-read-scope-extra';\nexport const v = x;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "import m = require('mongoose');\nexport const v = m;\n",
      "export type T = typeof import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free while keeping the ordinary test guards', async () => {
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
      expect((await guard('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the .duplicate() and Page read guards on the new production files, and on the concrete authorizer', async () => {
    for (const file of [HANDLER, SERVICE, at('adapters', 'mongoose', 'page-list-read-authorizer.ts')]) {
      expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', file)).length).toBeGreaterThan(0);
      expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', file))).toHaveLength(1);
    }
  });
});

describe('page read chokepoint guard (packages/api/eslint.config.mjs)', () => {
  const bound = (statement: string) => `const Page = crowi.model('Page');\n${statement}\n`;
  const guardAt = async (code: string, filePath = HANDLER_FIXTURE_PATH) => pageReadGuardMessages(await lintAt(code, filePath));

  const RAW_STATICS = [
    'findById',
    'findOne',
    'findPageById',
    'findPageByPath',
    'findPagesByIds',
    'isExistById',
    'isExistByPath',
    'exists',
    'findExistingTwin',
    'findUpdatedList',
    'getStreamOfFindAll',
    'findUnfurlablePages',
    'findUnfurlablePagesByIds',
    'findUnfurlablePagesByPaths',
    'findListByCreator',
    'findChildSegments',
  ];

  it.each(RAW_STATICS)('flags Page.%s in a production handler', async (method) => {
    const messages = await guardAt(bound(`void Page.${method}(id);`));
    expect(messages).toHaveLength(1);
    expect(messages[0].severity).toBe(2);
  });

  it('flags a direct isGrantedFor call', async () => {
    expect(await guardAt('void page.isGrantedFor(user);\n')).toHaveLength(1);
  });

  it.each([
    ['an unbound model call', "void crowi.model('Page').findById(id);"],
    ['an unbound model call behind `as`', "void (crowi.model('Page') as PageModel).findById(id);"],
    ['an unbound model call behind `satisfies`', "void (crowi.model('Page') satisfies PageModel).findById(id);"],
    ['an unbound model call behind `!`', "void crowi.model('Page')!.findById(id);"],
    ['a binding under another name', "const P = crowi.model('Page');"],
    ['a renamed binding behind `as`', "const P = crowi.model('Page') as PageModel;"],
    ['a renamed binding behind `satisfies`', "const P = crowi.model('Page') satisfies PageModel;"],
    ['a renamed binding behind `!`', "const P = crowi.model('Page')!;"],
    ['a destructured binding', "const { findById } = crowi.model('Page');"],
    ['an alias of a bound Page', 'const P = Page;'],
    ['an assignment under another name', "P = crowi.model('Page');"],
  ])('flags %s', async (_label, code) => {
    expect(await guardAt(`${code}\n`)).toHaveLength(1);
  });

  it.each([
    ['loadGrantedPage', bound('void loadGrantedPage(Page, id, user);')],
    ['findPageByIdAndGrantedUser', bound('void Page.findPageByIdAndGrantedUser(id, user);')],
    ['authorizePageReadById', bound('void Page.authorizePageReadById(id, user);')],
    ['findPage', bound('void Page.findPage(path, user, null);')],
    ['findPageByIdForReentry', bound('void Page.findPageByIdForReentry(id, user);')],
    ['findPageByIdForSharedLinkAccess', bound('void Page.findPageByIdForSharedLinkAccess(id, user);')],
    ['a list query', bound('void Page.find({ path });')],
    ['a count query', bound('void Page.countDocuments({ path });')],
    ['a pure path helper', bound('void Page.normalizePath(path);')],
    ['the plain binding', "const Page = crowi.model('Page');\n"],
    ['the plain binding behind `as`', "const Page = crowi.model('Page') as PageModel;\n"],
  ])('does NOT flag %s', async (_label, code) => {
    expect(await guardAt(code)).toHaveLength(0);
  });

  it.each([
    ['a handler test file', path.join(HANDLERS_DIR, '__page-read-guard__.test.ts')],
    ['a service file', SERVICE_FIXTURE_PATH],
  ])('does NOT apply to %s', async (_label, filePath) => {
    expect(await guardAt(bound('void Page.findById(id);'), filePath)).toHaveLength(0);
  });

  it('keeps the .duplicate() guard on production handlers', async () => {
    const messages = duplicateGuardMessages(await lintAt('void client.duplicate();\n', HANDLER_FIXTURE_PATH));
    expect(messages).toHaveLength(1);
    expect(messages[0].severity).toBe(2);
    expect(messages[0].message).toContain('duplicateWithErrorHandler');
  });

  it.each([
    '/* eslint-disable */',
    '/* eslint-disable no-restricted-syntax */',
    '/* eslint-disable-next-line no-restricted-syntax -- reason */',
    '// eslint-disable-next-line',
    '// eslint-disable-next-line -- reason',
    'void Page.findById(id); // eslint-disable-line no-restricted-syntax -- reason',
    'void Page.findById(id); // eslint-disable-line',
    '// eslint-disable-next-line no-restricted-syntax, no-console -- reason',
    '// eslint-disable-next-line no-restricted-syntax',
    '// eslint-disable-next-line no-restricted-syntax --',
    '/* eslint no-restricted-syntax: off */',
  ])('rejects the suppression %s', (line) => {
    expect(isForbiddenSuppression(line)).toBe(true);
  });

  it.each([
    '      // eslint-disable-next-line no-restricted-syntax -- re-read of an authorized page',
    '// eslint-disable-next-line @typescript-eslint/no-explicit-any',
    'const Page = crowi.model("Page");',
  ])('accepts the line %s', (line) => {
    expect(isForbiddenSuppression(line)).toBe(false);
  });

  it('finds only the allowed suppression shape in production handlers', () => {
    const files = readdirSync(HANDLERS_DIR, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
    expect(files).toContain('backlink.ts');

    const violations = files.flatMap((file) =>
      readFileSync(path.join(HANDLERS_DIR, file), 'utf8')
        .split('\n')
        .flatMap((line, index) => (isForbiddenSuppression(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
    );
    expect(violations).toEqual([]);
  });
});

describe('read layer dependency guard — path lists (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const PORT = at('service', 'page-list-read-authorizer.ts');
  const REPOSITORY = at('repository', 'page-repository.ts');
  const SERVICE = at('service', 'page-list.ts');
  const HANDLER = at('hono', 'handlers', 'page-list.ts');
  const SERVICE_UNIT = at('service', 'page-list.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'page-list.unit.test.ts');
  const TYPE_TEST = at('hono', 'handlers', 'page-list.test-d.ts');
  const ALL = [SERVICE, HANDLER, SERVICE_UNIT, HANDLER_UNIT, TYPE_TEST];

  const ALLOWED: ReadonlyArray<[string, string, 'value' | 'type']> = [
    [PORT, '@crowi/api-contract', 'type'],
    [PORT, 'src/repository/page-repository', 'type'],
    [PORT, 'src/service/page-caller-access', 'type'],
    [REPOSITORY, '@crowi/api-contract', 'type'],
    [SERVICE, 'src/service/page-list-relations', 'value'],
    [SERVICE, 'src/service/page-view', 'value'],
    [SERVICE, 'src/util/pagination', 'value'],
    [SERVICE, '@crowi/api-contract', 'type'],
    [SERVICE, 'src/repository/page-repository', 'type'],
    [SERVICE, 'src/repository/backlink-repository', 'type'],
    [SERVICE, 'src/service/page-list-read-scope', 'type'],
    [SERVICE, 'src/service/page-list-read-authorizer', 'value'],
    [SERVICE, 'src/service/page-caller-access', 'type'],
    [SERVICE, 'src/service/revision-render-artifacts', 'type'],
    [HANDLER, '@crowi/api-contract', 'value'],
    [HANDLER, 'src/util/page-list-response', 'value'],
    [HANDLER, 'src/util/page-view-response', 'value'],
    [HANDLER, 'src/service/page-list', 'type'],
    [HANDLER, 'src/service/creator-page-list', 'type'],
    [HANDLER, 'src/util/rendered-ast-value', 'type'],
    [SERVICE_UNIT, './page-list', 'value'],
    [SERVICE_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [SERVICE_UNIT, 'src/service/page-view', 'type'],
    [SERVICE_UNIT, 'src/repository/page-repository', 'type'],
    [HANDLER_UNIT, './page-list', 'value'],
    [HANDLER_UNIT, 'src/service/page-list', 'type'],
    [HANDLER_UNIT, 'src/util/rendered-ast-value', 'type'],
    [TYPE_TEST, 'src/service/page-list', 'type'],
    [TYPE_TEST, 'src/repository/page-repository', 'type'],
    [TYPE_TEST, 'src/util/pagination', 'type'],
    [TYPE_TEST, './page-list', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([file, , kind]) => kind === 'type' && file !== SERVICE_UNIT))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each(ALL)('refuses mongoose, models, Crowi, adapters, Hono contexts and import escapes in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { PageModel } from 'src/models/page';\nexport type T = PageModel;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';\nexport const r = createMongoosePageRepository;\n",
      "import { createPageListAccessAuthorizer } from 'src/adapters/mongoose/page-list-read-authorizer';\nexport const r = createPageListAccessAuthorizer;\n",
      "import { buildPageListReadFilter } from 'src/models/page-list-read-filter';\nexport const f = buildPageListReadFilter;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "export type T = typeof import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('refuses a raw Page read in the pure files and keeps the unit tests database-free', async () => {
    for (const file of [SERVICE, HANDLER]) {
      expect(pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nvoid Page.findReadableList(v, o);\n", file)).length).toBeGreaterThan(0);
    }
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });

  describe('the three reasoned exceptions of the concrete access authorizer', () => {
    const AUTHORIZER = at('adapters', 'mongoose', 'page-list-read-authorizer.ts');
    const AUTHORIZE_REASON =
      '// eslint-disable-next-line no-restricted-syntax -- the historical portal revision is authorized for the exact candidate the list scope just located; only a boolean leaves this adapter';
    const OCCUPANCY_REASON = '// eslint-disable-next-line no-restricted-syntax -- decided by authorizePageRead right below; only a boolean leaves this helper';
    const REREAD_REASON =
      '// eslint-disable-next-line no-restricted-syntax -- re-reads the exact output rows under the issued list scope before projecting caller access';

    it('flags the raw reads without a suppression and passes them with the stated one', async () => {
      const bound = (statement: string) => `const Page = crowi.model('Page');\n${statement}\n`;
      for (const statement of ['void Page.findOne({ path });', 'void Page.authorizeLocatedPageRead(located, actor, {});']) {
        expect(pageReadGuardMessages(await lintAt(bound(statement), AUTHORIZER)).length).toBeGreaterThan(0);
        expect(pageReadGuardMessages(await lintAt(bound(statement), at('hono', 'handlers', 'page.ts'))).length).toBeGreaterThan(0);
      }
      expect(pageReadGuardMessages(await lintAt(bound(`${AUTHORIZE_REASON}\nvoid Page.authorizeLocatedPageRead(located, actor, {});`), AUTHORIZER))).toEqual(
        [],
      );
      expect(pageReadGuardMessages(await lintAt(bound(`${OCCUPANCY_REASON}\nvoid Page.findOne({ path });`), AUTHORIZER))).toEqual([]);
    });

    it('flags a raw Page.find in the authorizer and in the completion route, and passes the re-read only with its stated reason', async () => {
      const bound = (statement: string) => `const Page = crowi.model('Page');\n${statement}\n`;
      const COMPLETION = at('hono', 'handlers', 'autocomplete.ts');
      expect(pageReadGuardMessages(await lintAt(bound('void Page.find({ path });'), AUTHORIZER)).length).toBeGreaterThan(0);
      expect(pageReadGuardMessages(await lintAt(bound(`${REREAD_REASON}\nvoid Page.find({ path });`), AUTHORIZER))).toEqual([]);
      expect(pageReadGuardMessages(await lintAt(bound('void Page.find({ path });'), COMPLETION)).length).toBeGreaterThan(0);
      // The completion route may not take the Page model at all; the User model stays available.
      expect(pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nexport const p = Page;\n", COMPLETION)).length).toBeGreaterThan(0);
      expect(pageReadGuardMessages(await lintAt("const User = crowi.model('User');\nvoid User.find({});\n", COMPLETION))).toEqual([]);
    });

    it('has the exceptions on exactly those three lines of the real source, and nowhere else', () => {
      const lines = readFileSync(AUTHORIZER, 'utf8').split('\n');
      const suppressed = lines.flatMap((line, index) =>
        line.includes('eslint-disable') ? [{ comment: line.trim(), next: lines[index + 1]?.trim() ?? '' }] : [],
      );
      expect(suppressed).toHaveLength(3);
      expect(suppressed[0].comment).toBe(AUTHORIZE_REASON);
      expect(suppressed[0].next).toContain('Page.authorizeLocatedPageRead(');
      expect(suppressed[1].comment).toBe(OCCUPANCY_REASON);
      expect(suppressed[1].next).toContain('Page.findOne(');
      expect(suppressed[2].comment).toBe(REREAD_REASON);
      expect(suppressed[2].next).toContain('Page.find(');
      expect(readFileSync(path.join(HANDLERS_DIR, 'page.ts'), 'utf8')).not.toContain('decided by authorizePageRead right below');
    });
  });
});

describe('read layer dependency guard — user page screen and creator list (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const STATUS = at('service', 'user-profile-status.ts');
  const BOOKMARK_PORT = at('repository', 'bookmark-repository.ts');
  const CANDIDATE_PORT = at('service', 'page-candidate-read-authorizer.ts');
  const BOOKMARK_LIST = at('service', 'bookmark-list.ts');
  const BOOKMARK_LIST_HANDLER = at('hono', 'handlers', 'bookmark-list.ts');
  const BOOKMARK_LIST_UNIT = at('service', 'bookmark-list.unit.test.ts');
  const BOOKMARK_LIST_HANDLER_UNIT = at('hono', 'handlers', 'bookmark-list.unit.test.ts');
  const PROFILE = at('service', 'user-page.ts');
  const CREATOR = at('service', 'creator-page-list.ts');
  const BOOKMARK_RESPONSE = at('util', 'bookmark-list-response.ts');
  const PROFILE_HANDLER = at('hono', 'handlers', 'user-page.ts');
  const PROFILE_UNIT = at('service', 'user-page.unit.test.ts');
  const CREATOR_UNIT = at('service', 'creator-page-list.unit.test.ts');
  const PROFILE_HANDLER_UNIT = at('hono', 'handlers', 'user-page.unit.test.ts');
  const TYPE_TEST = at('hono', 'handlers', 'user-page-screen.test-d.ts');
  const ALL = [
    STATUS,
    BOOKMARK_PORT,
    CANDIDATE_PORT,
    BOOKMARK_LIST,
    BOOKMARK_LIST_HANDLER,
    BOOKMARK_LIST_UNIT,
    BOOKMARK_LIST_HANDLER_UNIT,
    PROFILE,
    CREATOR,
    BOOKMARK_RESPONSE,
    PROFILE_HANDLER,
    PROFILE_UNIT,
    CREATOR_UNIT,
    PROFILE_HANDLER_UNIT,
    TYPE_TEST,
  ];

  const ALLOWED: ReadonlyArray<[string, string, 'value' | 'type']> = [
    [STATUS, '@crowi/api-contract', 'value'],
    [BOOKMARK_PORT, 'src/util/response-fields', 'type'],
    [BOOKMARK_PORT, 'src/repository/page-repository', 'type'],
    [BOOKMARK_LIST, 'src/service/page-list-relations', 'value'],
    [BOOKMARK_LIST, 'src/service/user-profile-status', 'value'],
    [BOOKMARK_LIST, 'src/util/pagination', 'value'],
    [BOOKMARK_LIST, 'src/repository/bookmark-repository', 'type'],
    [BOOKMARK_LIST, 'src/repository/page-repository', 'type'],
    [BOOKMARK_LIST, 'src/repository/user-repository', 'type'],
    [BOOKMARK_LIST, 'src/service/page-candidate-read-authorizer', 'type'],
    [BOOKMARK_LIST_HANDLER, './user-page-list', 'value'],
    [BOOKMARK_LIST_HANDLER, 'src/util/bookmark-list-response', 'value'],
    [BOOKMARK_LIST_HANDLER, 'src/util/page-list-response', 'value'],
    [BOOKMARK_LIST_HANDLER, '@crowi/api-contract', 'type'],
    [BOOKMARK_LIST_HANDLER, 'src/service/bookmark-list', 'type'],
    [BOOKMARK_LIST_UNIT, './bookmark-list', 'value'],
    [BOOKMARK_LIST_UNIT, 'src/service/page-list-relations', 'value'],
    [BOOKMARK_LIST_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [BOOKMARK_LIST_UNIT, 'src/service/page-candidate-read-authorizer', 'type'],
    [BOOKMARK_LIST_UNIT, 'src/repository/bookmark-repository', 'type'],
    [BOOKMARK_LIST_HANDLER_UNIT, './bookmark-list', 'value'],
    [BOOKMARK_LIST_HANDLER_UNIT, './user-page-list', 'value'],
    [BOOKMARK_LIST_HANDLER_UNIT, 'src/util/bookmark-list-response', 'value'],
    [BOOKMARK_LIST_HANDLER_UNIT, 'src/service/bookmark-list', 'type'],
    [PROFILE, 'src/service/user-profile-status', 'value'],
    [PROFILE, 'src/service/page-list-relations', 'value'],
    [PROFILE, 'src/service/page-list-read-authorizer', 'value'],
    [PROFILE, 'src/repository/user-repository', 'type'],
    [PROFILE, 'src/repository/page-repository', 'type'],
    [PROFILE, 'src/repository/bookmark-repository', 'type'],
    [PROFILE, 'src/repository/like-repository', 'type'],
    [PROFILE, 'src/repository/comment-repository', 'type'],
    [PROFILE, 'src/service/bookmark-list', 'value'],
    [PROFILE, 'src/service/page-candidate-read-authorizer', 'type'],
    [CREATOR, 'src/service/page-list-relations', 'value'],
    [CREATOR, 'src/service/page-list-read-authorizer', 'value'],
    [CREATOR, 'src/util/pagination', 'value'],
    [CREATOR, 'src/repository/user-repository', 'type'],
    [CREATOR, 'src/repository/page-repository', 'type'],
    [CREATOR, 'src/service/page-list-read-scope', 'type'],
    [CREATOR, 'src/service/page-caller-access', 'type'],
    [CREATOR, 'src/service/page-list', 'type'],
    [BOOKMARK_RESPONSE, 'src/util/response-fields', 'value'],
    [BOOKMARK_RESPONSE, '@crowi/api-contract', 'type'],
    [BOOKMARK_RESPONSE, 'src/repository/bookmark-repository', 'type'],
    [PROFILE_HANDLER, './user-page-list', 'value'],
    [PROFILE_HANDLER, 'src/util/user-public-response', 'value'],
    [PROFILE_HANDLER, 'src/util/page-list-response', 'value'],
    [PROFILE_HANDLER, 'src/util/bookmark-list-response', 'value'],
    [PROFILE_HANDLER, '@crowi/api-contract', 'type'],
    [PROFILE_HANDLER, 'src/service/user-page', 'type'],
    [PROFILE_UNIT, './user-page', 'value'],
    [PROFILE_UNIT, 'src/service/user-profile-status', 'value'],
    [PROFILE_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [PROFILE_UNIT, 'src/service/page-candidate-read-authorizer', 'type'],
    [PROFILE_UNIT, 'src/repository/bookmark-repository', 'type'],
    [CREATOR_UNIT, './creator-page-list', 'value'],
    [CREATOR_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [CREATOR_UNIT, 'src/service/page-caller-access', 'type'],
    [PROFILE_HANDLER_UNIT, './user-page', 'value'],
    [PROFILE_HANDLER_UNIT, './user-page-list', 'value'],
    [PROFILE_HANDLER_UNIT, 'src/util/bookmark-list-response', 'value'],
    [PROFILE_HANDLER_UNIT, 'src/service/user-page', 'type'],
    [TYPE_TEST, './user-page', 'type'],
    [TYPE_TEST, './page-list', 'type'],
    [TYPE_TEST, 'src/service/user-page', 'type'],
    [TYPE_TEST, 'src/service/creator-page-list', 'type'],
    [TYPE_TEST, 'src/service/bookmark-list', 'type'],
    [TYPE_TEST, 'src/service/page-candidate-read-authorizer', 'type'],
    [TYPE_TEST, './bookmark-list', 'type'],
    [TYPE_TEST, 'src/repository/bookmark-repository', 'type'],
    [TYPE_TEST, 'mongoose', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(
    ALLOWED.filter(([file, , kind]) => kind === 'type' && ![PROFILE_UNIT, CREATOR_UNIT, BOOKMARK_LIST_UNIT].includes(file)),
  )('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it('keeps the type test to type-only imports of both HTTP handlers, with no runtime re-export', async () => {
    for (const source of ['./user-page', './page-list', './bookmark-list']) {
      expect((await guard(`export { x } from '${source}';\n`, TYPE_TEST)).length).toBeGreaterThan(0);
      expect((await guard(`export type { X } from '${source}';\n`, TYPE_TEST)).length).toBe(0);
    }
    expect((await guard("import type { X } from './user-page-list';\nexport type T = X;\n", TYPE_TEST)).length).toBeGreaterThan(0);
  });

  it.each(ALL.filter((file) => file !== TYPE_TEST))('refuses mongoose, models, Crowi, adapters, Hono contexts and import escapes in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { PageModel } from 'src/models/page';\nexport type T = PageModel;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { createMongooseBookmarkRepository } from 'src/repository/mongoose/bookmark-repository';\nexport const r = createMongooseBookmarkRepository;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "export type T = typeof import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('refuses a raw Page.findListByCreator in a production handler and in the pure files', async () => {
    for (const file of [PROFILE, CREATOR, PROFILE_HANDLER, at('hono', 'handlers', 'user.ts'), at('hono', 'handlers', 'page.ts')]) {
      expect(
        pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nvoid Page.findListByCreator(user, o, viewer);\n", file)).length,
      ).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free', async () => {
    for (const file of [PROFILE_UNIT, CREATOR_UNIT, PROFILE_HANDLER_UNIT, BOOKMARK_LIST_UNIT, BOOKMARK_LIST_HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });
});

describe('read layer dependency guard — bookmark list adapter and routes (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);
  const ADAPTER = at('repository', 'mongoose', 'bookmark-repository.ts');
  const HONO_ADAPTER = at('adapters', 'mongoose', 'page-candidate-read-authorizer.ts');

  it.each([
    ['mongoose', 'value'],
    ['src/util/page-list-projection', 'value'],
    ['src/util/page-response', 'value'],
    ['src/util/ts-rest-helpers', 'value'],
    ['src/models/bookmark', 'type'],
    ['src/models/page', 'type'],
    ['../bookmark-repository', 'type'],
    ['src/repository/page-repository', 'type'],
  ] as const)('lets the mongoose bookmark adapter import %s (%s)', async (source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, ADAPTER)).toHaveLength(0);
  });

  it.each([
    "import { authorizePagesRead } from 'src/service/page-authorization-read';\nexport const a = authorizePagesRead;\n",
    "import type { X } from 'src/service/page-authorization-read';\nexport type T = X;\n",
    "import { authorizePagesRead } from '../../service/page-authorization-read';\nexport const a = authorizePagesRead;\n",
    "import { createBookmarkCandidateReadAuthorizer } from '../../adapters/mongoose/page-candidate-read-authorizer';\nexport const a = createBookmarkCandidateReadAuthorizer;\n",
    "export const load = () => import('src/service/page-authorization-read');\n",
    "const a = require('src/service/page-authorization-read');\nexport const v = a;\n",
    "import { x } from 'src/models/bookmark';\nexport const v = x;\n",
    "import { x } from '../bookmark-repository';\nexport const v = x;\n",
  ])('refuses the mongoose bookmark adapter reaching authorization or a type-only source at runtime: %s', async (code) => {
    expect((await guard(code, ADAPTER)).length).toBeGreaterThan(0);
  });

  it('keeps the hono candidate authorizer under the Page read guard', async () => {
    expect(
      pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nvoid Page.findListByCreator(user, o, viewer);\n", HONO_ADAPTER)).length,
    ).toBeGreaterThan(0);
  });

  it('refuses the user routes binding the User or Bookmark model or calling the old list readers', async () => {
    const user = at('hono', 'handlers', 'user.ts');
    for (const code of [
      "const Bookmark = crowi.model('Bookmark');\nexport const b = Bookmark;\n",
      "const User = crowi.model('User');\nexport const b = User;\n",
      'void User.findUserByUsername(name);\n',
      'void Bookmark.findByUserId(id, o, u);\n',
    ]) {
      expect((await guard(code, user)).length).toBeGreaterThan(0);
    }
  });

  it('refuses the bookmark routes calling the old list readers', async () => {
    const bookmark = at('hono', 'handlers', 'bookmark.ts');
    for (const code of ['void Bookmark.findByUserId(id, o, u);\n', 'void Bookmark.findByUser(u, o);\n', 'void Bookmark.populatePage(b, u);\n']) {
      expect((await guard(code, bookmark)).length).toBeGreaterThan(0);
    }
  });
});

describe('read layer dependency guard — page children and autocomplete (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const GROUPING = at('service', 'page-children-grouping.ts');
  const CHILDREN = at('service', 'page-children.ts');
  const COMPLETION = at('service', 'page-autocomplete.ts');
  const CHILDREN_HANDLER = at('hono', 'handlers', 'page-children.ts');
  const COMPLETION_HANDLER = at('hono', 'handlers', 'page-autocomplete.ts');
  const CHILDREN_UNIT = at('service', 'page-children.unit.test.ts');
  const COMPLETION_UNIT = at('service', 'page-autocomplete.unit.test.ts');
  const CHILDREN_HANDLER_UNIT = at('hono', 'handlers', 'page-children.unit.test.ts');
  const COMPLETION_HANDLER_UNIT = at('hono', 'handlers', 'page-autocomplete.unit.test.ts');
  const TYPE_TEST = at('hono', 'handlers', 'page-children-autocomplete.test-d.ts');
  const PORTS = [GROUPING, CHILDREN, COMPLETION, CHILDREN_HANDLER, COMPLETION_HANDLER];
  const UNITS = [CHILDREN_UNIT, COMPLETION_UNIT, CHILDREN_HANDLER_UNIT, COMPLETION_HANDLER_UNIT];

  const ALLOWED: ReadonlyArray<[string, string, 'value' | 'type']> = [
    [GROUPING, 'src/repository/page-repository', 'type'],
    [CHILDREN, 'src/service/page-list-read-authorizer', 'value'],
    [CHILDREN, 'src/service/page-children-grouping', 'value'],
    [CHILDREN, '@crowi/api-contract', 'type'],
    [CHILDREN, 'src/repository/page-repository', 'type'],
    [CHILDREN, 'src/repository/user-repository', 'type'],
    [CHILDREN, 'src/service/page-caller-access', 'type'],
    [COMPLETION, 'src/service/page-list-read-authorizer', 'value'],
    [COMPLETION, 'src/util/autocomplete-match', 'value'],
    [COMPLETION, 'src/repository/page-repository', 'type'],
    [CHILDREN_HANDLER, 'src/util/response-fields', 'value'],
    [CHILDREN_HANDLER, '@crowi/api-contract', 'type'],
    [CHILDREN_HANDLER, 'src/service/page-children', 'type'],
    [COMPLETION_HANDLER, 'src/util/response-fields', 'value'],
    [COMPLETION_HANDLER, '@crowi/api-contract', 'type'],
    [COMPLETION_HANDLER, 'src/service/page-autocomplete', 'type'],
    [CHILDREN_UNIT, './page-children', 'value'],
    [CHILDREN_UNIT, './page-children-grouping', 'value'],
    [CHILDREN_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [CHILDREN_UNIT, 'src/repository/user-repository', 'type'],
    [COMPLETION_UNIT, './page-autocomplete', 'value'],
    [COMPLETION_UNIT, 'src/test/page-list-repository-contract', 'value'],
    [COMPLETION_UNIT, 'src/service/page-list-read-authorizer', 'type'],
    [CHILDREN_HANDLER_UNIT, './page-children', 'value'],
    [CHILDREN_HANDLER_UNIT, 'src/service/page-children-grouping', 'value'],
    [CHILDREN_HANDLER_UNIT, 'src/service/page-children', 'type'],
    [COMPLETION_HANDLER_UNIT, './page-autocomplete', 'value'],
    [COMPLETION_HANDLER_UNIT, 'src/service/page-autocomplete', 'type'],
    [TYPE_TEST, './page-children', 'type'],
    [TYPE_TEST, './page-autocomplete', 'type'],
    [TYPE_TEST, 'src/util/response-fields', 'type'],
    [TYPE_TEST, 'src/repository/user-repository', 'type'],
    [TYPE_TEST, 'src/service/page-list-read-authorizer', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([file, , kind]) => kind === 'type' && !UNITS.includes(file)))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it('refuses another module than the listed ones, such as the response helper in a service', async () => {
    expect((await guard("import { x } from 'src/util/response-fields';\nexport const v = x;\n", CHILDREN)).length).toBeGreaterThan(0);
    expect((await guard("import { x } from 'src/util/pagination';\nexport const v = x;\n", COMPLETION)).length).toBeGreaterThan(0);
    expect((await guard("import { x } from 'src/util/ts-rest-helpers';\nexport const v = x;\n", CHILDREN_HANDLER)).length).toBeGreaterThan(0);
  });

  it.each([...PORTS, ...UNITS, TYPE_TEST])('refuses mongoose, models, Crowi, adapters, Hono contexts and import escapes in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { PageModel } from 'src/models/page';\nexport type T = PageModel;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { createMongoosePageRepository } from 'src/repository/mongoose/page-repository';\nexport const r = createMongoosePageRepository;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "export type T = typeof import('mongoose');\n",
    ]) {
      const messages = await guard(code, file);
      // The type test may name mongoose as a type only; every other form is refused.
      if (file === TYPE_TEST && code.includes("import { Types } from 'mongoose'")) continue;
      expect(messages.length).toBeGreaterThan(0);
    }
  });

  it('refuses a raw Page read in the pure files, a handler and the completion route', async () => {
    for (const file of [
      CHILDREN,
      COMPLETION,
      CHILDREN_HANDLER,
      COMPLETION_HANDLER,
      at('hono', 'handlers', 'page.ts'),
      at('hono', 'handlers', 'autocomplete.ts'),
    ]) {
      expect(
        pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nvoid Page.findChildSegments(path, viewer);\n", file)).length,
      ).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free', async () => {
    for (const file of UNITS) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });
});

describe('read layer dependency guard — page like, watch and seen writes (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const SERVICE = at('service', 'page-like.ts');
  const WATCH = at('service', 'page-watch-write.ts');
  const SEEN_WRITE = at('service', 'page-seen-write.ts');
  const RESPONSE = at('util', 'page-mutation-response.ts');
  const HANDLER = at('hono', 'handlers', 'page-relations-write.ts');
  const SERVICE_UNIT = at('service', 'page-relations-write.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'page-relations-write.unit.test.ts');
  const TYPE_TEST = at('service', 'page-relations-write.test-d.ts');
  const PAGE_ROUTES = at('hono', 'handlers', 'page.ts');
  const COMMENT_ROUTES = at('hono', 'handlers', 'comment.ts');
  const USER_ROUTES = at('hono', 'handlers', 'user.ts');
  const RELATION_GUARD = 'page-like / watch-status / page-seen-write services';
  const relationMessages = (messages: LintMessage[]) => messages.filter((m) => m.message.includes(RELATION_GUARD));

  const ALLOWED: ReadonlyArray<[string, string, string]> = [
    [SERVICE, 'debug', 'value'],
    [SERVICE, 'src/service/page-read-authorizer', 'value'],
    [SERVICE, 'src/service/page-list-relations', 'value'],
    [SERVICE, 'src/repository/page-repository', 'type'],
    [SERVICE, 'src/repository/like-repository', 'type'],
    [SERVICE, 'src/repository/seen-repository', 'type'],
    [SERVICE, 'src/repository/activity-repository', 'type'],
    [WATCH, 'src/service/page-read-authorizer', 'value'],
    [WATCH, 'src/repository/watcher-repository', 'type'],
    [WATCH, 'src/service/page-relations-read', 'type'],
    [SEEN_WRITE, 'src/service/page-read-authorizer', 'value'],
    [SEEN_WRITE, 'src/repository/page-repository', 'type'],
    [SEEN_WRITE, 'src/repository/seen-repository', 'type'],
    [SEEN_WRITE, 'src/service/page-relations-read', 'type'],
    [RESPONSE, 'src/util/page-list-response', 'value'],
    [RESPONSE, 'src/util/page-view-response', 'value'],
    [RESPONSE, 'src/service/page-like', 'type'],
    [HANDLER, './_helpers/related-page-read', 'value'],
    [HANDLER, 'src/util/page-mutation-response', 'value'],
    [HANDLER, 'src/service/page-like', 'type'],
    [HANDLER, './page-relations-read', 'value'],
    [HANDLER, 'src/service/page-seen-write', 'type'],
    [HANDLER, 'src/service/page-watch-write', 'type'],
    [SERVICE_UNIT, './page-like', 'value'],
    [SERVICE_UNIT, './page-seen-write', 'value'],
    [SERVICE_UNIT, './page-relations-read', 'value'],
    [SERVICE_UNIT, 'src/repository/user-repository', 'type'],
    [SERVICE_UNIT, 'src/test/page-relations-repository-contract', 'value'],
    [HANDLER_UNIT, './page-relations-write', 'value'],
    [HANDLER_UNIT, 'src/service/page-seen-write', 'type'],
    [HANDLER_UNIT, 'src/repository/user-repository', 'type'],
    [TYPE_TEST, 'src/service/page-like', 'type'],
    [TYPE_TEST, 'src/service/page-seen-write', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([
    SERVICE,
    WATCH,
    SEEN_WRITE,
    RESPONSE,
    HANDLER,
    SERVICE_UNIT,
    HANDLER_UNIT,
    TYPE_TEST,
  ])('refuses models, adapters, Crowi and events in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { ActivityModel } from 'src/models/activity';\nexport type T = ActivityModel;\n",
      "import { createMongooseLikeRepository } from 'src/repository/mongoose/like-repository';\nexport const r = createMongooseLikeRepository;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import { EventEmitter } from 'node:events';\nexport const e = EventEmitter;\n",
      "export const load = () => import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free', async () => {
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });

  it('refuses the relation models and their statics in the page route registration, and keeps its other guards', async () => {
    for (const code of [
      "const Like = crowi.model('Like');\n",
      "const w = crowi.model('Watcher');\n",
      "const Seen = crowi.model('Seen');\n",
      'void Seen.add(a, b);\n',
      'void Seen.findByPageId(a, b);\n',
      'void Seen.removeByPageId(a);\n',
      'void Seen.getCountsByPageIds(a);\n',
      "void (crowi.model('Activity') as unknown as X);\n",
      'void Activity.createByPageLike(page, user);\n',
      'void Activity.removeByPageUnlike(page, user);\n',
      'void Activity.createLikeForService(a, b);\n',
      'void Activity.startWatcherFanOut(a);\n',
      'void Like.add(a, b);\n',
      'void Watcher.watchByPageId(a, b, c);\n',
    ]) {
      expect(relationMessages(await lintAt(code, PAGE_ROUTES)).length).toBeGreaterThan(0);
    }
    expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', PAGE_ROUTES)).length).toBeGreaterThan(0);
    expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', PAGE_ROUTES))).toHaveLength(1);
    expect(pageReadGuardMessages(await lintAt("const Page = crowi.model('Page');\nvoid Page.findById(id);\n", PAGE_ROUTES)).length).toBeGreaterThan(0);
  });

  it('lets the user routes keep their own use of the relation models, and refuses the Watcher on the page routes', async () => {
    const watcher = "const Watcher = crowi.model('Watcher');\nvoid autoWatchPage(Watcher, user, page);\n";
    const like = "const Like = crowi.model('Like');\nvoid Like.countByUserId(id);\n";
    expect(relationMessages(await lintAt(like, USER_ROUTES))).toEqual([]);
    expect(relationMessages(await lintAt(watcher, PAGE_ROUTES)).length).toBeGreaterThan(0);
  });

  it('keeps the comment routes off the post and delete writes while the revision read stays allowed', async () => {
    const POST_GUARD = 'page-comment-write service';
    const postMessages = async (code: string) => (await lintAt(code, COMMENT_ROUTES)).filter((m) => m.message.includes(POST_GUARD));
    for (const code of [
      "const Watcher = crowi.model('Watcher');\n",
      "const Activity = crowi.model('Activity');\n",
      "import { autoWatchPage } from 'src/util/auto-watch';\nvoid autoWatchPage;\n",
      'const draft = new Comment({ page });\n',
      'void Comment.create({ page });\n',
      'void draft.save();\n',
      'void Activity.createByPageComment(comment);\n',
      'void Activity.createCommentForService(comment);\n',
      'void Activity.startWatcherFanOut(activity);\n',
      'void Comment.startCommentCountRecalculation(page);\n',
      'void Comment.findOne({ _id: id });\n',
      'void Comment.removeCommentById(id);\n',
      'void Comment.removeCommentForService(id);\n',
      'void Activity.removeByPageCommentDelete(comment);\n',
      'void Page.findPageByIdAndGrantedUser(id, user);\n',
      'void Page.authorizePageReadById(id, user);\n',
      "import { authorizePageMutation } from 'src/service/page-authorization-write';\nvoid authorizePageMutation;\n",
    ]) {
      expect((await postMessages(code)).length).toBeGreaterThan(0);
    }
    for (const code of ["const Comment = crowi.model('Comment');\nvoid Comment.getCommentsByRevisionId(id);\n", 'const id = new Types.ObjectId(x);\n']) {
      expect(await postMessages(code)).toEqual([]);
    }
    expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', COMMENT_ROUTES)).length).toBeGreaterThan(0);
    expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', COMMENT_ROUTES))).toHaveLength(1);
  });

  it('keeps the real comment and user route files free of lint errors', async () => {
    for (const file of [COMMENT_ROUTES, USER_ROUTES, PAGE_ROUTES]) {
      const [result] = await eslint.lintText(readFileSync(file, 'utf8'), { filePath: file });
      expect(result.messages.filter((m) => m.severity === 2)).toEqual([]);
    }
  });
});

describe('backlink read layer dependency guard (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const PORT = at('repository', 'backlink-repository.ts');
  const SERVICE = at('service', 'backlink-list.ts');
  const MAPPER = at('util', 'backlink-list-response.ts');
  const HANDLER = BACKLINK_HANDLER_PATH;
  const CONTRACT = at('test', 'backlink-repository-contract.ts');
  const TYPE_TEST = at('service', 'backlink-list.test-d.ts');
  const UNIT = at('service', 'backlink-list.unit.test.ts');

  const ALLOWED: ReadonlyArray<[string, string, 'value' | 'type']> = [
    [PORT, 'src/service/page-list-read-scope', 'type'],
    [PORT, 'src/util/user-public-response', 'type'],
    [SERVICE, 'src/service/page-list-read-authorizer', 'value'],
    [SERVICE, 'src/service/page-read-authorizer', 'value'],
    [SERVICE, 'src/repository/backlink-repository', 'type'],
    [MAPPER, 'src/util/response-fields', 'value'],
    [MAPPER, 'src/util/user-public-response', 'value'],
    [MAPPER, '@crowi/api-contract', 'type'],
    [MAPPER, 'src/repository/backlink-repository', 'type'],
    [HANDLER, '@crowi/api-contract', 'value'],
    [HANDLER, 'debug', 'value'],
    [HANDLER, 'src/util/object-id', 'value'],
    [HANDLER, 'src/util/backlink-list-response', 'value'],
    [HANDLER, '../middleware/auth', 'value'],
    [HANDLER, '../middleware/require-scope', 'value'],
    [HANDLER, './_helpers/errors', 'value'],
    [HANDLER, '@hono/zod-openapi', 'type'],
    [HANDLER, 'src/crowi', 'type'],
    [HANDLER, '../app', 'type'],
    [HANDLER, 'src/service/backlink-list', 'type'],
    [CONTRACT, 'src/repository/backlink-repository', 'type'],
    [CONTRACT, 'src/service/page-list-read-scope', 'type'],
    [TYPE_TEST, 'src/repository/backlink-repository', 'type'],
    [TYPE_TEST, 'src/service/backlink-list', 'type'],
    [TYPE_TEST, 'src/service/page-list-read-scope', 'type'],
    [TYPE_TEST, 'src/util/user-public-response', 'type'],
    [UNIT, './backlink-list', 'value'],
    [UNIT, 'src/util/backlink-list-response', 'value'],
    [UNIT, 'src/repository/backlink-repository', 'type'],
    [UNIT, 'src/service/page-list-read-authorizer', 'type'],
    [UNIT, 'src/service/page-list-read-scope', 'type'],
    [UNIT, 'src/service/page-read-authorizer', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([
    PORT,
    SERVICE,
    MAPPER,
    HANDLER,
    CONTRACT,
    TYPE_TEST,
    UNIT,
  ])('refuses the database, models, adapters, helpers and import escapes in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { BacklinkModel } from 'src/models/backlink';\nexport type T = BacklinkModel;\n",
      "import { createMongooseBacklinkRepository } from 'src/repository/mongoose/backlink-repository';\nexport const r = createMongooseBacklinkRepository;\n",
      "import { toStringId } from 'src/util/ts-rest-helpers';\nexport const v = toStringId;\n",
      "const m = require('mongoose');\nexport const v = m;\n",
      "export const load = () => import('mongoose');\n",
      "export type T = typeof import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('refuses a model lookup and a model call in the handler, and allows the Crowi for middleware only', async () => {
    for (const code of [
      "const Backlink = crowi.model('Backlink');\n",
      "void crowi.model('Page');\n",
      'void Backlink.findByPageId(id, 1, 0, viewer);\n',
      'void Revision.find({});\n',
    ]) {
      expect((await guard(code, HANDLER)).length).toBeGreaterThan(0);
    }
    expect(await guard('void createJwtAuth(crowi);\n', HANDLER)).toHaveLength(0);
  });

  it('keeps the Page read guard and the duplicate guard on the handler', async () => {
    expect(pageReadGuardMessages(await lintAt('void page.isGrantedFor(user);\n', HANDLER))).toHaveLength(1);
    expect(duplicateGuardMessages(await lintAt('void client.duplicate();\n', HANDLER)).length).toBeGreaterThan(0);
  });

  it('keeps the unit test database-free', async () => {
    expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", UNIT)).length).toBeGreaterThan(0);
    expect((await guard('mongoose.connect(uri);\n', UNIT)).length).toBeGreaterThan(0);
  });

  it('keeps the real handler free of lint errors', async () => {
    const [result] = await eslint.lintText(readFileSync(HANDLER, 'utf8'), { filePath: HANDLER });
    expect(result.messages.filter((m) => m.severity === 2)).toEqual([]);
  });
});

describe('page comment write layer dependency guard (packages/api/eslint.config.mjs)', () => {
  const guard = async (code: string, filePath: string) =>
    (await lintAt(code, filePath)).filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);

  const PORT = at('service', 'page-comment-authorizer.ts');
  const SERVICE = at('service', 'page-comment-write.ts');
  const HANDLER = at('hono', 'handlers', 'page-comment-write.ts');
  const SERVICE_UNIT = at('service', 'page-comment-write.unit.test.ts');
  const HANDLER_UNIT = at('hono', 'handlers', 'page-comment-write.unit.test.ts');
  const TYPE_TEST = at('service', 'page-comment-write.test-d.ts');

  const ALLOWED: ReadonlyArray<[string, string, 'value' | 'type']> = [
    [PORT, 'src/repository/page-repository', 'type'],
    [SERVICE, 'debug', 'value'],
    [SERVICE, 'src/repository/activity-repository', 'type'],
    [SERVICE, 'src/repository/comment-repository', 'type'],
    [SERVICE, 'src/repository/page-repository', 'type'],
    [SERVICE, 'src/service/page-comment-authorizer', 'type'],
    [HANDLER, 'debug', 'value'],
    [HANDLER, './_helpers/errors', 'value'],
    [HANDLER, 'src/util/object-id', 'value'],
    [HANDLER, 'src/util/comment-response', 'value'],
    [HANDLER, '@crowi/api-contract', 'type'],
    [HANDLER, 'src/service/page-comment-write', 'type'],
    [SERVICE_UNIT, './page-comment-write', 'value'],
    [SERVICE_UNIT, 'src/test/page-relations-repository-contract', 'value'],
    [SERVICE_UNIT, 'src/service/page-comment-authorizer', 'type'],
    [HANDLER_UNIT, './page-comment-write', 'value'],
    [HANDLER_UNIT, 'src/service/page-comment-write', 'type'],
    [TYPE_TEST, 'src/service/page-comment-write', 'type'],
    [TYPE_TEST, 'src/repository/comment-repository', 'type'],
  ];

  it.each(ALLOWED)('lets %s import %s (%s)', async (file, source, kind) => {
    const code = kind === 'type' ? `import type { X } from '${source}';\nexport type T = X;\n` : `import { x } from '${source}';\nexport const v = x;\n`;
    expect(await guard(code, file)).toHaveLength(0);
  });

  it.each(ALLOWED.filter(([, , kind]) => kind === 'type'))('refuses %s importing %s at runtime', async (file, source) => {
    expect((await guard(`import { x } from '${source}';\nexport const v = x;\n`, file)).length).toBeGreaterThan(0);
  });

  it.each([PORT, SERVICE, HANDLER, SERVICE_UNIT, HANDLER_UNIT, TYPE_TEST])('refuses models, adapters, Crowi and Hono in %s', async (file) => {
    for (const code of [
      "import { Types } from 'mongoose';\nexport const t = Types;\n",
      "import type { CommentModel } from 'src/models/comment';\nexport type T = CommentModel;\n",
      "import { createMongooseCommentRepository } from 'src/repository/mongoose/comment-repository';\nexport const r = createMongooseCommentRepository;\n",
      "import type Crowi from 'src/crowi';\nexport type T = Crowi;\n",
      "import type { Context } from 'hono';\nexport type T = Context;\n",
      "export const load = () => import('mongoose');\n",
    ]) {
      expect((await guard(code, file)).length).toBeGreaterThan(0);
    }
  });

  it('keeps the unit tests database-free', async () => {
    for (const file of [SERVICE_UNIT, HANDLER_UNIT]) {
      expect((await guard("import { crowi } from 'src/test/setup';\nexport const c = crowi;\n", file)).length).toBeGreaterThan(0);
      expect((await guard('mongoose.connect(uri);\n', file)).length).toBeGreaterThan(0);
    }
  });
});

describe('adapter import boundary (crowi-layers/adapter-import-boundary)', () => {
  const at = (...segments: string[]) => path.join(API_ROOT, 'src', ...segments);
  const boundary = async (code: string, filePath: string) => (await lintAt(code, filePath)).filter((m) => m.ruleId === 'crowi-layers/adapter-import-boundary');
  const VIOLATOR = at('service', 'adapter-boundary-fixture.ts');
  const REPOSITORY_FILE = at('repository', 'mongoose', 'adapter-boundary-fixture.ts');

  const FORMS: Array<[string, (source: string) => string]> = [
    ['import', (s) => `import { x } from '${s}';\nexport const v = x;\n`],
    ['import type', (s) => `import type { X } from '${s}';\nexport type T = X;\n`],
    ['export from', (s) => `export { x } from '${s}';\n`],
    ['export *', (s) => `export * from '${s}';\n`],
    ['export type from', (s) => `export type { X } from '${s}';\n`],
    ['import()', (s) => `export const load = () => import('${s}');\n`],
    ['require()', (s) => `export const m = require('${s}');\n`],
    ['import = require()', (s) => `import x = require('${s}');\nexport { x };\n`],
    ['typeof import()', (s) => `export type T = typeof import('${s}');\n`],
  ];
  const TARGETS = [
    ['relative to repository', '../repository/mongoose/comment-repository'],
    ['src/ to repository', 'src/repository/mongoose/comment-repository'],
    ['relative to adapters', '../adapters/mongoose/comment-effects'],
    ['src/ to adapters', 'src/adapters/mongoose/comment-effects'],
  ] as const;

  for (const [formName, build] of FORMS) {
    it.each(TARGETS)(`refuses ${formName} from a non-allowed file: %s`, async (_label, source) => {
      expect(await boundary(build(source), VIOLATOR)).toHaveLength(1);
    });
  }

  it('refuses repository/mongoose importing adapters/mongoose, but not itself', async () => {
    expect(await boundary("import { x } from 'src/adapters/mongoose/comment-effects';\nexport const v = x;\n", REPOSITORY_FILE)).toHaveLength(1);
    expect(await boundary("import { x } from '../../adapters/mongoose/comment-effects';\nexport const v = x;\n", REPOSITORY_FILE)).toHaveLength(1);
    expect(await boundary("import { x } from './comment-repository';\nexport const v = x;\n", REPOSITORY_FILE)).toHaveLength(0);
    expect(await boundary("import { x } from 'src/repository/mongoose/comment-repository';\nexport const v = x;\n", REPOSITORY_FILE)).toHaveLength(0);
  });

  it.each([
    ['adapters/mongoose', at('adapters', 'mongoose', 'adapter-boundary-fixture.ts')],
    ['hono/index.ts', at('hono', 'index.ts')],
    ['a test file', at('service', 'adapter-boundary-fixture.test.ts')],
    ['src/test/**', at('test', 'adapter-boundary-fixture.ts')],
  ])('lets %s import both directories', async (_label, file) => {
    for (const source of ['src/repository/mongoose/comment-repository', 'src/adapters/mongoose/comment-effects']) {
      expect(await boundary(`import { x } from '${source}';\nexport const v = x;\n`, file)).toHaveLength(0);
    }
  });

  it.each(['models/comment.ts', 'models/backlink.ts', 'util/page-response.ts'])('lets the named exception %s import the repository', async (file) => {
    expect(await boundary("import { x } from 'src/repository/mongoose/comment-repository';\nexport const v = x;\n", at(...file.split('/')))).toHaveLength(0);
  });

  it('does not look at package names or non-literal specifiers', async () => {
    expect(await boundary("import { x } from 'mongoose';\nconst n = 'src/repository/mongoose/x';\nexport const m = [x, require(n)];\n", VIOLATOR)).toHaveLength(
      0,
    );
  });

  it('stacks with the existing guards instead of replacing them', async () => {
    const handler = at('hono', 'handlers', 'comment.ts');
    const messages = await lintAt("import { x } from 'src/repository/mongoose/comment-repository';\nexport const v = x;\n", handler);
    expect(messages.some((m) => m.ruleId === 'crowi-layers/adapter-import-boundary')).toBe(true);
    expect(messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it.each([
    'page-read-authorizer.ts',
    'page-list-read-authorizer.ts',
    'page-candidate-read-authorizer.ts',
  ])('keeps the page read guard on adapters/mongoose/%s', async (file) => {
    const messages = await lintAt("const Page = crowi.model('Page');\nvoid Page.findListByCreator(user, o, viewer);\n", at('adapters', 'mongoose', file));
    expect(pageReadGuardMessages(messages).length).toBeGreaterThan(0);
  });
});
