/** `import apply` and `verify` on the real context and database, with source people and Roles merged into one each. */
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunFixture,
  importRunMerged,
  removeImportRunFixture,
  reopenPageWrites,
} from 'src/test/import-run-fixture';
import { type ImportApplyCommand, runImportApplyCommand } from './import-cli-apply';
import type { ImportFinishReport } from './import-finish-report';

let merged: ImportRunFixture;

beforeAll(async () => {
  merged = await createImportRunFixture(await createImportRunWorld(), importRunMerged());
}, 180_000);
afterAll(() => removeImportRunFixture(merged));

function run(command: ImportApplyCommand) {
  return runImportApplyCommand(
    command,
    {
      cwd: merged.dir,
      signal: new AbortController().signal,
      progress: () => undefined,
      line: () => undefined,
      confirm: async () => true,
    },
    {
      identify: async () => ({ projectDir: merged.dir, databaseName: 'crowi', storageDriver: 'local' }),
      connect: async () => ({ context: composeTestContext(), close: async () => {} }),
    },
  );
}

test('apply and then verify a plan whose two source people and two source Roles map to one each (AC-22)', async () => {
  const common = { json: false, lang: 'en', dir: merged.bundleDir, planFile: merged.input.planFile } as const;

  const applied = await run({ ...common, action: 'apply', acceptedDigest: merged.input.planDigest, yes: true });
  reopenPageWrites();
  expect(applied.output).toMatchObject({ outcome: 'done', code: 'import.cli.done', restartAllowed: true });
  expect((applied.output.report as ImportFinishReport).counts).toMatchObject({ peopleMap: 2, rolesMap: 2 });

  const verified = await run({ ...common, action: 'verify' });
  reopenPageWrites();
  expect(verified.output).toMatchObject({ outcome: 'done', code: 'import.cli.done', restartAllowed: true });
  expect((verified.output.report as ImportFinishReport).counts).toMatchObject({ peopleMap: 2, rolesMap: 2 });
});
