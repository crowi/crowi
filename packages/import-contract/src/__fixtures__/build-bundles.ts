// Bundles generated into temporary directories, and named ways to break a sealed one.
import { createHash } from 'node:crypto';
import { type FileHandle, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateBundleCandidate } from '../bundle-validator';
import { BundleWriter, type SealedBundle } from '../bundle-writer';
import { canonicalJson, type JsonValue } from '../canonical-json';
import { prepareImport } from '../prepare-import';
import type { BundleCompletion, BundleManifest, ImportRecord, RevisionRecord } from '../schemas';
import { type BundleRef, encodeBundleRef, STREAM_KINDS, type StreamKind, streamPath } from '../source-ref';
import { accept, chunks, input, sha } from '../test-fixtures';
import { API_STYLE_ACCEPTED_LOSS, createApiStyleImporter } from './sources/api-style';
import { createFileStyleImporter, writeFileStyleSource } from './sources/file-style';
import { derivedRef, linksOf, note, policy } from './sources/shared';

export interface BuiltFixture extends SealedBundle {
  dir: string;
}

let unsynced = 0;
let realSync: FileHandle['sync'];

/**
 * Builds a fixture without waiting for the disk. One bundle takes 36 or more fsyncs, which on a disk busy with other
 * work add up to seconds, and these tests only read the bundle back. The writer's own tests do not use these fixtures.
 */
export async function withoutFsync<T>(build: () => Promise<T>): Promise<T> {
  const handle = await open(__filename, 'r');
  const prototype = Object.getPrototypeOf(handle) as Pick<FileHandle, 'sync'>;
  await handle.close();
  // Builds may overlap: the first one in takes fsync away and the last one out puts it back.
  if (unsynced++ === 0) {
    realSync = prototype.sync;
    prototype.sync = async () => {};
  }
  try {
    return await build();
  } finally {
    if (--unsynced === 0) prototype.sync = realSync;
  }
}

export async function buildApiStyleBundle(parent: string): Promise<BuiltFixture> {
  const dir = join(parent, 'api-bundle');
  const sealed = await withoutFsync(() =>
    prepareImport({
      mode: 'new',
      dir,
      importer: createApiStyleImporter(),
      input: { kind: 'api', locator: 'https://api.example.invalid/' },
      credentials: async () => undefined,
      decisions: [{ diagnostic: API_STYLE_ACCEPTED_LOSS, action: 'accept-conversion-loss', reason: 'the replacement name is acceptable' }],
      validateCandidate: validateBundleCandidate,
    }),
  );
  return { dir, ...sealed };
}

export async function buildFileStyleBundle(parent: string, credentials: () => Promise<string | undefined> = async () => undefined): Promise<BuiltFixture> {
  const source = join(parent, 'export');
  const dir = join(parent, 'file-bundle');
  await writeFileStyleSource(source);
  const sealed = await withoutFsync(() =>
    prepareImport({
      mode: 'new',
      dir,
      importer: createFileStyleImporter(),
      input: { kind: 'directory', locator: source },
      credentials,
      validateCandidate: validateBundleCandidate,
    }),
  );
  return { dir, ...sealed };
}

// --- A small bundle without any defect, to be changed by a test -------------

export interface BundleSpec {
  records: ImportRecord[];
  blobs: string[];
  completion: BundleCompletion;
}

export const ref = <K extends Exclude<StreamKind, 'diagnostic'>>(kind: K, id: string): BundleRef<K> => encodeBundleRef(kind, id);

export const revisionOf = (page: string, ordinal: number, current: boolean, body: string, author: string | null = 'alice'): RevisionRecord => ({
  kind: 'revision',
  ref: ref('revision', `${page}-${ordinal}`),
  page: ref('page', page),
  author: author === null ? null : ref('person', author),
  ordinal,
  date: null,
  dateKnown: false,
  current,
  body,
  bodySha256: sha(body),
  historicalAccess: current ? null : { coverage: 'complete', expectedAccess: readers(), evidence: ['recorded'] },
});

export const readers = () => ({
  everyone: 'read' as const,
  anonymous: 'none' as const,
  linkClaimant: 'none' as const,
  principals: [{ principal: 'person' as const, ref: ref('person', 'alice'), level: 'edit' as const }],
});

export const completePolicy = (subject: BundleRef<'page' | 'attachment'>) =>
  policy(subject, { coverage: 'complete', mode: 'inherit', bindings: [], evidence: ['recorded'], losses: [], expectedAccess: readers() });

export const pageOf = (id: string, parent: string | null, historyAccess: 'same-as-page' | 'narrower' | 'unknown' = 'unknown', currentOrdinal = 0) =>
  ({
    kind: 'page',
    ref: ref('page', id),
    parent: parent === null ? null : ref('page', parent),
    parentMissing: false,
    title: id,
    pathCandidate: [id],
    pageKind: 'ordinary',
    creator: ref('person', 'alice'),
    currentRevision: ref('revision', `${id}-${currentOrdinal}`),
    historyAccess,
    historyAccessEvidence: ['recorded'],
    historyOrder: { kind: 'source-evidence', evidence: ['numbers'] },
  }) as Extract<ImportRecord, { kind: 'page' }>;

export const historyAccessNote = (page: string) =>
  note(`history-access:${page}`, {
    subject: 'history-access',
    scope: 'entity',
    information: 'missing',
    disposition: 'requires-decision',
    sourceRef: ref('page', page),
  });

const revisionWithLinks = (revision: RevisionRecord): ImportRecord[] => [
  revision,
  ...linksOf(revision, (address) => (address === '/p2' ? { type: 'source', candidates: [ref('page', 'p2')] } : { type: 'external' })).map(({ link }) => link),
];

export const BLOB = 'attachment bytes';

/** Two pages (one with a past revision), an attachment, a role and complete access. */
export function baseSpec(): BundleSpec {
  const role = ref('role', 'r1');
  const alice = ref('person', 'alice');
  return {
    blobs: [BLOB],
    completion: {
      finishedAt: '2026-01-01T01:00:00.000Z',
      capabilities: {
        pages: { permissions: 'complete', history: 'available' },
        attachments: { permissions: 'complete' },
        consistency: { snapshot: 'point-in-time', basis: ['database snapshot'] },
        checkpoint: 'none',
      },
      gaps: [],
      decisions: [],
      zeroWork: false,
    },
    records: [
      { kind: 'person', ref: alice, displayName: 'alice', email: 'alice@example.invalid', username: 'alice', missingAttributes: [] },
      { kind: 'role', ref: role, name: 'r', sourceName: 'R', ownership: 'source-static', synthetic: false },
      { kind: 'roleMembership', ref: derivedRef('roleMembership', [role, alice]), role, person: alice },
      pageOf('p1', null, 'same-as-page', 1),
      ...revisionWithLinks(revisionOf('p1', 0, false, 'old')),
      ...revisionWithLinks(revisionOf('p1', 1, true, '[two](/p2) [web](https://example.invalid/)')),
      pageOf('p2', 'p1'),
      ...revisionWithLinks(revisionOf('p2', 0, true, 'two')),
      completePolicy(ref('page', 'p1')),
      completePolicy(ref('page', 'p2')),
      {
        kind: 'attachment',
        ref: ref('attachment', 'f1'),
        page: ref('page', 'p1'),
        author: alice,
        filename: 'f.bin',
        declaredMime: null,
        size: Buffer.byteLength(BLOB),
        sha256: sha(BLOB),
        accessCoverage: 'complete',
        accessEvidence: ['recorded'],
      },
      completePolicy(ref('attachment', 'f1')),
      historyAccessNote('p2'),
    ],
  };
}

/** Writes `spec` with a validator that accepts anything, so a defect can be sealed and then found. */
export async function sealSpec(dir: string, spec: BundleSpec): Promise<SealedBundle> {
  return withoutFsync(async () => {
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: spec.completion.capabilities.checkpoint }));
    for (const blob of spec.blobs) await writer.blob(chunks(blob));
    for (const record of spec.records) await writer.record(record);
    return writer.seal(spec.completion, accept);
  });
}

// --- Changing a sealed bundle ------------------------------------------------

const streamFile = (dir: string, kind: StreamKind) => join(dir, streamPath(kind));

const linesOf = async (dir: string, kind: StreamKind): Promise<string[]> => (await readFile(streamFile(dir, kind), 'utf8')).split('\n').filter(Boolean);

export interface SealedChange {
  records?: Partial<Record<StreamKind, (records: Record<string, unknown>[]) => unknown[]>>;
  manifest?: (manifest: Record<string, any>) => void;
}

/** A change of meaning: the stream digests and the manifest are made to agree again. */
export async function mutateSealedBundle(dir: string, change: SealedChange): Promise<void> {
  const path = join(dir, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8')) as BundleManifest & Record<string, any>;
  for (const kind of STREAM_KINDS) {
    const edit = change.records?.[kind];
    if (!edit) continue;
    const records = edit((await linesOf(dir, kind)).map((line) => JSON.parse(line) as Record<string, unknown>));
    const bytes = Buffer.from(records.map((record) => `${canonicalJson(record as JsonValue, 1_000_000).toString('utf8')}\n`).join(''));
    await writeFile(streamFile(dir, kind), bytes);
    Object.assign(manifest.streams[STREAM_KINDS.indexOf(kind)], {
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      count: records.length,
    });
  }
  change.manifest?.(manifest);
  await writeFile(path, Buffer.concat([canonicalJson(manifest as unknown as JsonValue, 4_000_000, 500_000), Buffer.from('\n')]));
}

/** Damage: the bytes change and the manifest does not. */
async function damage(dir: string, kind: StreamKind, edit: (text: string) => string): Promise<void> {
  await writeFile(streamFile(dir, kind), edit(await readFile(streamFile(dir, kind), 'utf8')));
}

export interface Mutation {
  name: string;
  kind: 'physical' | 'semantic';
  expected: string;
  apply(dir: string): Promise<void>;
}

const editFirst =
  (change: (record: Record<string, any>) => void) =>
  (records: Record<string, unknown>[]): unknown[] => {
    change(records[0] as Record<string, any>);
    return records;
  };

export const MUTATIONS: readonly Mutation[] = [
  {
    name: 'a byte of a stream changes',
    kind: 'physical',
    expected: 'import.bundle.digest_mismatch',
    apply: (dir) => damage(dir, 'page', (text) => text.replace('Home', 'Hume')),
  },
  {
    name: 'a stream is cut short',
    kind: 'physical',
    expected: 'import.bundle.size_mismatch',
    apply: (dir) => damage(dir, 'page', (text) => text.slice(0, -10)),
  },
  {
    name: 'a record gets an unknown field',
    kind: 'physical',
    expected: 'import.bundle.unknown_field',
    apply: (dir) => mutateSealedBundle(dir, { records: { page: editFirst((record) => Object.assign(record, { colour: 'red' })) } }),
  },
  {
    name: 'a record breaks its schema',
    kind: 'physical',
    expected: 'import.bundle.invalid_schema',
    apply: (dir) => mutateSealedBundle(dir, { records: { page: editFirst((record) => Object.assign(record, { pageKind: 'other' })) } }),
  },
  {
    name: 'the revisions lose their order',
    kind: 'physical',
    expected: 'import.revision.order',
    apply: (dir) => mutateSealedBundle(dir, { records: { revision: editFirst((record) => Object.assign(record, { ordinal: 9 })) } }),
  },
  {
    name: 'the links lose their order',
    kind: 'physical',
    expected: 'import.link.order',
    apply: (dir) => mutateSealedBundle(dir, { records: { link: (records) => [records[0], ...records] } }),
  },
  {
    name: 'the schema version is newer',
    kind: 'physical',
    expected: 'import.bundle.unsupported_schema_version',
    apply: (dir) => mutateSealedBundle(dir, { manifest: (manifest) => (manifest.schemaVersion = '2.0') }),
  },
  {
    name: 'a page names a parent that is not there',
    kind: 'semantic',
    expected: 'import.validation.unresolved_ref',
    apply: (dir) => mutateSealedBundle(dir, { records: { page: editFirst((record) => (record.parent = ref('page', 'nowhere'))) } }),
  },
  {
    name: 'a policy is removed',
    kind: 'semantic',
    expected: 'import.validation.policy_missing',
    apply: (dir) => mutateSealedBundle(dir, { records: { policy: (records) => records.slice(1) } }),
  },
  {
    name: 'a body changes under its link records',
    kind: 'semantic',
    expected: 'import.link.missing_destination',
    apply: (dir) =>
      mutateSealedBundle(dir, {
        records: {
          revision: (records) => {
            const last = records[records.length - 1] as Record<string, any>;
            last.body = `${last.body} [more](https://example.invalid/more)`;
            last.bodySha256 = sha(last.body);
            return records;
          },
        },
      }),
  },
];
