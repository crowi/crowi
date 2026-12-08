/**
 * The test files that build a TypeScript program over every first-party source root with a live type checker
 * (`createRepoProgram` in `page-write-source-scan.ts`). Each holds about 4 GB of heap, so two of them on the same
 * 4-CPU runner, next to the rest of the suite, exhaust its memory and the job hangs until its timeout.
 *
 * CI's sharded run leaves them out (`CROWI_TEST_SKIP_ANALYSIS=1`, read by `jest.config.js`) and runs them in a job of
 * their own, each in a fresh jest process, one after the other (`pnpm --filter @crowi/api test:analysis`). A plain
 * local `pnpm test` still runs them with everything else. `scripts/check-analysis-tests.test.mjs` fails when a test
 * file calls `createRepoProgram` without being listed here.
 *
 * Paths are relative to `packages/api`.
 */
const ANALYSIS_TEST_FILES = ['src/models/page-write-boundary.test.ts', 'src/service/page-access/page-write-registry.test.ts'];

module.exports = { ANALYSIS_TEST_FILES };
