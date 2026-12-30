/**
 * Standalone process for the import run's kill tests: it builds the maintenance context in its working directory (the
 * fixture runner project), applies the accepted plan and prints one JSON line. With `stop` it prints the name of the
 * point and waits there for the parent to kill or interrupt it.
 *
 * `CROWI_IMPORT_RUN_INPUT` is the JSON of `ImportRunWorkerInput`.
 */
import path from 'node:path';
import { text } from 'node:stream/consumers';
import mongoose from 'mongoose';
import { createImportRunContext } from 'src/adapters/mongoose/import-maintenance';
import { prepareImportReadContext } from 'src/repository/mongoose/import-read-context';
import type { ImportRunSession } from 'src/service/import/import-run-steps';
import { applyImport, type ImportRunContext, type ImportRunInput } from 'src/service/import/maintenance';
import createFileUploader from 'src/util/file-uploader';

/**
 * Where the child stops: a method of a port, or a driver write of a collection, before or after it runs, the nth time it
 * is called.
 */
export type ImportRunStop = Readonly<
  { method: string; when: 'before' | 'after'; nth?: number } & (
    | { port: 'runs' | 'attachment' | 'pages' | 'history' | 'people' }
    | { port: 'write'; collection: string }
  )
>;

export type ImportRunWorkerInput = Readonly<{
  buildVersion: string;
  input: Omit<ImportRunInput, 'stopSignal'>;
  stop?: ImportRunStop;
  /** Instead of applying the plan: read this storage key as a normally configured uploader does. */
  read?: string;
}>;

export type ImportRunWorkerReport = Readonly<{ kind: string; code: string | null; content?: string }>;

type Port = Record<string, (...args: unknown[]) => Promise<unknown>>;

/** A port that stops the process at the named call; the parent kills it or lets it go on with SIGINT. */
function stopping<T>(port: T, stop: ImportRunStop, arrived: () => Promise<void>): T {
  let calls = 0;
  const source = port as unknown as Port;
  const original = source[stop.method];
  return {
    ...source,
    [stop.method]: async (...args: unknown[]) => {
      const here = ++calls === (stop.nth ?? 1);
      if (here && stop.when === 'before') await arrived();
      const result = await original.apply(port, args);
      if (here && stop.when === 'after') await arrived();
      return result;
    },
  } as unknown as T;
}

/** The field of the session's authority input that each port is. */
export const PORT_FIELDS = {
  attachment: 'attachmentRepository',
  pages: 'pageCreationRepository',
  history: 'orderedHistoryRepository',
  people: 'repository',
} as const;

function withStop(context: ImportRunContext, stop: ImportRunStop, arrived: () => Promise<void>): ImportRunContext {
  if (stop.port === 'write') {
    const collection = mongoose.connection.collection(stop.collection) as unknown as Port;
    const wrapped = stopping(collection, stop, arrived);
    collection[stop.method] = wrapped[stop.method];
    return context;
  }
  if (stop.port === 'runs') return { ...context, runs: stopping(context.runs, stop, arrived) };
  const field = PORT_FIELDS[stop.port];
  return {
    ...context,
    async openSession(plan, bundle, assertClaim, stopSignal): Promise<ImportRunSession> {
      const session = await context.openSession(plan, bundle, assertClaim, stopSignal);
      return { ...session, authorityInput: { ...session.authorityInput, [field]: stopping(session.authorityInput[field], stop, arrived) } };
    },
  };
}

async function readStored(key: string): Promise<ImportRunWorkerReport> {
  const { crowi } = await prepareImportReadContext({
    rootDir: path.join(__dirname, '../..'),
    projectDir: process.cwd(),
    env: process.env,
    registerTargetStorage: true,
  });
  const content = await text(await createFileUploader(crowi).findDeliveryFile(null, key));
  await crowi.teardownForCli();
  return { kind: 'read', code: null, content };
}

async function main(input: ImportRunWorkerInput): Promise<ImportRunWorkerReport> {
  if (input.read !== undefined) return readStored(input.read);
  const created = await createImportRunContext({
    rootDir: path.join(__dirname, '../..'),
    projectDir: process.cwd(),
    env: process.env,
    buildVersion: input.buildVersion,
    stoppedWritersConfirmed: true,
  });
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort(new Error('interrupted by the operator')));
  let interrupted: () => void = () => undefined;
  const resumed = new Promise<void>((resolve) => {
    interrupted = resolve;
  });
  controller.signal.addEventListener('abort', () => interrupted());
  const arrived = async () => {
    process.stdout.write(`@@reached ${input.stop?.method}\n`);
    // Keeps the event loop alive until the parent kills the process or interrupts it.
    const keep = setInterval(() => undefined, 1000);
    await resumed;
    clearInterval(keep);
  };

  const context = input.stop ? withStop(created.context, input.stop, arrived) : created.context;
  const result = await applyImport({ ...input.input, stopSignal: controller.signal }, context);
  await created.close();
  return { kind: result.kind, code: 'code' in result ? result.code : null };
}

if (require.main === module) {
  main(JSON.parse(process.env.CROWI_IMPORT_RUN_INPUT as string) as ImportRunWorkerInput).then(
    (report) => {
      process.stdout.write(`@@report ${JSON.stringify(report)}\n`);
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    },
  );
}
