/**
 * The wiki side of the `crowi-admin import` commands that use the database: it opens the runner project's profile for
 * planning (read-only), for the run records or for a run that writes, checks that reads go to the primary and hands the
 * ports to the command.
 * The CLI loads this module lazily from the runner's installed `@crowi/api`.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Crowi from 'src/crowi';
import { createImportAccessTargetReader } from 'src/repository/mongoose/import-access-target-repository';
import { createImportPlanTargetReader } from 'src/repository/mongoose/import-plan-target-repository';
import { prepareImportReadContext } from 'src/repository/mongoose/import-read-context';
import {
  type ImportApplyCommand,
  type ImportApplyContext,
  type ImportApplyExecutionResult,
  type ImportApplyPorts,
  runImportApplyCommand,
} from 'src/service/import/import-cli-apply';
import {
  computeImportBuildVersion,
  type ImportPlanCommand,
  type ImportPlanConnection,
  type ImportPlanContext,
  type ImportPlanExecutionResult,
  runImportPlan,
} from 'src/service/import/import-cli-plan';
import {
  type ImportRunsCommand,
  type ImportRunsConnection,
  type ImportRunsContext,
  type ImportRunsExecutionResult,
  runImportRunsCommand,
} from 'src/service/import/import-cli-runs';
import { ImportPlanError } from 'src/service/import/plan-file';
import { createImportPlanProviders, createImportRunContext, createImportRunReadContext, readImportTargetIdentification } from './import-maintenance';

type BuildDirs = () => Promise<Readonly<{ name: string; dir: string }>[]>;

/** The built packages a plan is computed by, each found where this module itself loads them from. */
const builtPackages: BuildDirs = async () => [
  { name: '@crowi/api', dir: path.resolve(__dirname, '../..') },
  { name: '@crowi/api-contract', dir: path.dirname(require.resolve('@crowi/api-contract')) },
  { name: '@crowi/import-contract', dir: path.dirname(require.resolve('@crowi/import-contract')) },
];

/** The `.env` of the runner project; a variable already set wins. Parts of the api read `process.env` themselves. */
async function withDotenv(cwd: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  let parsed: Record<string, string>;
  try {
    parsed = dotenv.parse(await readFile(path.join(cwd, '.env')));
  } catch {
    return env;
  }
  for (const [name, value] of Object.entries(parsed)) process.env[name] ??= value;
  return { ...parsed, ...env };
}

async function assertPrimary(): Promise<void> {
  const client = mongoose.connection.getClient();
  const db = mongoose.connection.db;
  const hello = client.readPreference?.mode === 'primary' && db ? await db.command({ hello: 1 }, { readPreference: 'primary' }) : null;
  if (hello?.isWritablePrimary !== true) throw new ImportPlanError('target-not-ready', 'not-primary');
}

export async function openImportPlanTarget(
  input: Readonly<{ cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }>,
  options: Readonly<{ buildDirs?: BuildDirs }> = {},
): Promise<ImportPlanConnection> {
  const { cwd, signal } = input;
  const env = await withDotenv(cwd, input.env);
  const { crowi, configuredStorageDriver, configuredSearchDriver } = await prepareImportReadContext({
    rootDir: cwd,
    projectDir: cwd,
    env,
    registerTargetStorage: false,
  });
  try {
    signal.throwIfAborted();
    try {
      await assertPrimary();
    } catch (error) {
      throw error instanceof ImportPlanError ? error : new ImportPlanError('target-not-ready', 'read-failure');
    }
    const buildVersion = await computeImportBuildVersion({ version: crowi.version, dirs: await (options.buildDirs ?? builtPackages)() });
    return {
      target: createImportPlanTargetReader(crowi, { buildVersion, configuredStorageDriver, configuredSearchDriver, signal }),
      providers: createImportPlanProviders(crowi, { signal }),
      access: createImportAccessTargetReader(crowi, { signal }),
      close: () => crowi.teardownForCli(),
    };
  } catch (error) {
    await crowi.teardownForCli().catch(() => undefined);
    throw error;
  }
}

export function executeImportPlan(command: ImportPlanCommand, context: ImportPlanContext & { env: NodeJS.ProcessEnv }): Promise<ImportPlanExecutionResult> {
  return runImportPlan(command, context, {
    connect: () => openImportPlanTarget({ cwd: context.cwd, env: context.env, signal: context.signal }),
  });
}

/**
 * The run records alone: no plugin is resolved and no Config or activation is read, so the status can be seen and a
 * claim released when those are broken. Nothing creates a collection or an index.
 */
export async function openImportRunTarget(input: Readonly<{ cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }>): Promise<ImportRunsConnection> {
  const { cwd, signal } = input;
  const env = await withDotenv(cwd, input.env);
  let crowi: Crowi | undefined;
  try {
    try {
      crowi = new Crowi(cwd, env);
      // Set before any model is compiled: a compiled model creates its collection and indexes unless both are off.
      mongoose.set('autoIndex', false);
      mongoose.set('autoCreate', false);
      crowi.setupEncryption();
      await crowi.setupDatabase();
      await crowi.setupModels();
      await assertPrimary();
    } catch (error) {
      throw error instanceof ImportPlanError ? error : new ImportPlanError('target-not-ready', 'read-failure');
    }
    signal.throwIfAborted();
    const opened = crowi;
    return { context: createImportRunReadContext(opened), close: () => opened.teardownForCli() };
  } catch (error) {
    await crowi?.teardownForCli().catch(() => undefined);
    throw error;
  }
}

export function executeImportRuns(
  command: ImportRunsCommand,
  context: ImportRunsContext & { cwd: string; env: NodeJS.ProcessEnv },
): Promise<ImportRunsExecutionResult> {
  return runImportRunsCommand(command, context, {
    connect: () => openImportRunTarget({ cwd: context.cwd, env: context.env, signal: context.signal }),
  });
}

/** The ports of a run that writes, under the same build identity `plan` computed. */
export async function openImportApplyTarget(
  input: Readonly<{ cwd: string; env: NodeJS.ProcessEnv }>,
  options: Readonly<{ buildDirs?: BuildDirs }> = {},
): ReturnType<ImportApplyPorts['connect']> {
  const { cwd } = input;
  const env = await withDotenv(cwd, input.env);
  const { version } = new Crowi(cwd, env);
  const buildVersion = await computeImportBuildVersion({ version, dirs: await (options.buildDirs ?? builtPackages)() });
  const connection = await createImportRunContext({ rootDir: cwd, projectDir: cwd, env, buildVersion, stoppedWritersConfirmed: true });
  try {
    await assertPrimary();
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
  return connection;
}

export function executeImportApply(command: ImportApplyCommand, context: ImportApplyContext & { env: NodeJS.ProcessEnv }): Promise<ImportApplyExecutionResult> {
  const { cwd, env } = context;
  return runImportApplyCommand(command, context, {
    identify: async () => readImportTargetIdentification({ rootDir: cwd, projectDir: cwd, env: await withDotenv(cwd, env) }),
    connect: () => openImportApplyTarget({ cwd, env }),
  });
}
