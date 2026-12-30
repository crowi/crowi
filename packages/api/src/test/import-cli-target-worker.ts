/**
 * Standalone process for `adapters/mongoose/import-cli-target.test.ts`, started with a fixture runner directory as its
 * working directory. It opens the plan target (or the run target), closes it when that worked, and prints one JSON line.
 *
 * `CROWI_IMPORT_TARGET_INPUT` is the JSON of `ImportTargetWorkerInput`.
 */
import mongoose from 'mongoose';
import { openImportPlanTarget, openImportRunTarget } from 'src/adapters/mongoose/import-cli-target';

export type ImportTargetWorkerInput = Readonly<{
  /** The directory whose `.js` stands for the built packages. */
  buildDir: string;
  /** The server answers `hello` as a secondary. */
  secondaryHello?: boolean;
  abort?: boolean;
  /** Opens the run target instead of the plan target. */
  runs?: boolean;
}>;

async function main(input: ImportTargetWorkerInput): Promise<Record<string, unknown>> {
  if (input.secondaryHello) {
    const prototype = mongoose.mongo.Db.prototype;
    const command = prototype.command;
    prototype.command = function (this: InstanceType<typeof mongoose.mongo.Db>, document, options) {
      return 'hello' in document ? Promise.resolve({ isWritablePrimary: false }) : command.call(this, document, options);
    };
  }
  const controller = new AbortController();
  if (input.abort) controller.abort();
  const state = () => mongoose.connection.readyState;
  try {
    const target = { cwd: process.cwd(), env: process.env, signal: controller.signal };
    const connection = input.runs
      ? await openImportRunTarget(target)
      : await openImportPlanTarget(target, { buildDirs: async () => [{ name: '@crowi/api', dir: input.buildDir }] });
    const open = state();
    await connection.close();
    return { opened: open, closed: state() };
  } catch (err) {
    const { reason, name } = err as { reason?: string; name: string };
    return { error: reason ?? name, closed: state() };
  }
}

main(JSON.parse(process.env.CROWI_IMPORT_TARGET_INPUT as string) as ImportTargetWorkerInput).then(
  (report) => {
    process.stdout.write(`@@report ${JSON.stringify(report)}\n`);
    process.exit(0);
  },
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
