// Temporary folders and an SDK run shared by the tests; not part of the package.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  type BundleCandidateValidator,
  type ImportCapability,
  type ImportDiagnostic,
  type ImportRecord,
  type ImportSink,
  type JsonValue,
  prepareImport,
  readManifest,
  readRecords,
  validateBodyDestinations,
  verifyBundleFiles,
} from '@crowi/import-contract';

import plugin from './index';

export const importer = plugin.importer as ImportCapability;

export const SELECTION = { instance: 'team-docs', dataset: 'main' };

const made: string[] = [];

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'crowi-import-markdown-'));
  made.push(dir);
  return dir;
}

export async function cleanup(): Promise<void> {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

export async function writeFiles(root: string, files: Record<string, string | Uint8Array>): Promise<string> {
  for (const [key, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, key)), { recursive: true });
    await writeFile(join(root, key), content);
  }
  return root;
}

export async function folder(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = join(await tempDir(), 'source');
  await mkdir(root);
  return writeFiles(root, files);
}

const KINDS = ['person', 'role', 'roleMembership', 'page', 'revision', 'policy', 'attachment', 'link', 'diagnostic'] as const;

export type Records = { [K in (typeof KINDS)[number]]: Array<Extract<ImportRecord, { kind: K }>> };

export async function readAll(dir: string, manifest: Parameters<BundleCandidateValidator>[0]['manifest']): Promise<Records> {
  const records = Object.fromEntries(KINDS.map((kind) => [kind, [] as ImportRecord[]])) as unknown as Records;
  for (const descriptor of manifest.streams) {
    for await (const record of readRecords(dir, descriptor)) (records[descriptor.kind] as ImportRecord[]).push(record);
  }
  return records;
}

export const validateCandidate: BundleCandidateValidator = async ({ dir, manifest }) => {
  const records = await readAll(dir, manifest);
  for (const revision of records.revision) {
    validateBodyDestinations(
      revision,
      records.link.filter((link) => link.revision === revision.ref),
    );
  }
};

export interface RunOptions {
  selection?: JsonValue;
  importer?: ImportCapability;
  dir?: string;
  signal?: AbortSignal;
  mode?: 'new' | 'resume';
}

export async function prepare(source: string, options: RunOptions = {}) {
  const dir = options.dir ?? join(await tempDir(), 'bundle');
  const credentials = jest.fn(async () => undefined);
  const failures: ImportDiagnostic[] = [];
  const run = prepareImport({
    mode: options.mode ?? 'new',
    importer: options.importer ?? importer,
    input: { kind: 'directory', locator: source },
    selection: 'selection' in options ? options.selection : SELECTION,
    credentials,
    dir,
    signal: options.signal,
    validateCandidate,
    onFailure: (diagnostic) => {
      failures.push(diagnostic);
    },
  });
  return { dir, run, credentials, failures };
}

/** Prepares, then reads the sealed bundle back the way a later step would. */
export async function sealed(source: string, options: RunOptions = {}) {
  const { dir, run, credentials } = await prepare(source, options);
  await run;
  const { manifest } = await readManifest(dir);
  await verifyBundleFiles(dir, manifest, { preparing: false });
  return { dir, manifest, records: await readAll(dir, manifest), credentials };
}

/** The importer with each sink call passed through `before` first. */
export function intercept(before: (operation: 'record' | 'blob', value: ImportRecord | null) => Promise<void> | void): ImportCapability {
  return {
    ...importer,
    read: (request, sink) => {
      const wrapped: ImportSink = {
        record: async (record) => {
          await before('record', record);
          await sink.record(record);
        },
        blob: async (input) => {
          await before('blob', null);
          return sink.blob(input);
        },
        checkpoint: (state) => sink.checkpoint(state),
        diagnostic: (diagnostic) => sink.diagnostic(diagnostic),
      };
      return importer.read(request, wrapped);
    },
  };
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
