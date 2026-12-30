// An SDK run of the importer against the fake service; not part of the public API.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type BundleManifest,
  type ImportCapability,
  type ImportDiagnostic,
  type ImportRecord,
  type ImportTrialCollector,
  type JsonValue,
  prepareImport,
  readManifest,
  readRecords,
  validateBundleCandidate,
  verifyBundleFiles,
} from '@crowi/import-contract';

import { createConfluenceImporter } from './importer';
import { EMAIL, type fakeCloud, LOCATOR, TOKEN } from './test-fixtures';

const made: string[] = [];

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'crowi-import-confluence-'));
  made.push(dir);
  return dir;
}

export async function cleanup(): Promise<void> {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export const selectionOf = (roots: { kind: 'space' | 'page'; id: string }[] = [{ kind: 'space', id: '10' }]) => ({
  instance: 'example-wiki',
  dataset: 'handbook',
  email: EMAIL,
  roots,
});

const KINDS = ['person', 'role', 'roleMembership', 'page', 'revision', 'policy', 'attachment', 'link', 'diagnostic'] as const;

export type Records = { [K in (typeof KINDS)[number]]: Array<Extract<ImportRecord, { kind: K }>> };

export async function readAll(dir: string, manifest: BundleManifest): Promise<Records> {
  const records = Object.fromEntries(KINDS.map((kind) => [kind, [] as ImportRecord[]])) as unknown as Records;
  for (const descriptor of manifest.streams) {
    for await (const record of readRecords(dir, descriptor)) (records[descriptor.kind] as ImportRecord[]).push(record);
  }
  return records;
}

export interface RunOptions {
  selection?: JsonValue;
  importer?: ImportCapability;
  token?: string;
  signal?: AbortSignal;
  trial?: ImportTrialCollector;
  mode?: 'new' | 'resume';
}

export async function prepare(cloud: ReturnType<typeof fakeCloud>, options: RunOptions = {}) {
  const dir = join(await tempDir(), 'bundle');
  const failures: ImportDiagnostic[] = [];
  const run = prepareImport({
    mode: options.mode ?? 'new',
    importer: options.importer ?? createConfluenceImporter(cloud.runtime),
    input: { kind: 'api', locator: LOCATOR },
    selection: 'selection' in options ? options.selection : selectionOf(),
    credentials: async (name) => (name === 'token' ? (options.token ?? TOKEN) : undefined),
    dir,
    signal: options.signal,
    trial: options.trial,
    // The real validator of the SDK.
    validateCandidate: validateBundleCandidate,
    onFailure: (diagnostic) => {
      failures.push(diagnostic);
    },
  });
  run.catch(() => {});
  return { dir, run, failures };
}

/** Prepares, then reads the sealed bundle back. */
export async function sealed(cloud: ReturnType<typeof fakeCloud>, options: RunOptions = {}) {
  const { dir, run } = await prepare(cloud, options);
  await run;
  const { manifest } = await readManifest(dir);
  await verifyBundleFiles(dir, manifest, { preparing: false });
  return { dir, manifest, records: await readAll(dir, manifest) };
}

/** Every byte of every file under `dir`, to search an output for text that must not be in it. */
export async function everyByte(dir: string): Promise<string> {
  let names: string[];
  try {
    names = await readdir(dir, { recursive: true });
  } catch {
    return '';
  }
  const contents = await Promise.all(names.map((name) => readFile(join(dir, name), 'utf8').catch(() => '')));
  return contents.join('\n');
}

export const exists = async (path: string): Promise<boolean> => {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
};
