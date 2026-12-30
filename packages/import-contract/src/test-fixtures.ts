// Synthetic records and temporary directories shared by the tests; not part of the public API.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type BundleCandidateValidator, BundleWriter } from './bundle-writer';
import type {
  AttachmentRecord,
  BlobDescriptor,
  BundleCompletion,
  BundleManifestInput,
  ImportDiagnostic,
  ImportRecord,
  LinkRecord,
  RevisionRecord,
} from './schemas';
import { encodeBundleRef } from './source-ref';

export const sha = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

export const source = {
  kind: 'fake',
  instance: 'inst',
  dataset: 'ds',
  adapter: { name: 'fake-adapter', version: '1' },
  contractVersion: '1.0' as const,
};

export const input = (overrides: Partial<BundleManifestInput> = {}): BundleManifestInput => ({
  source,
  selection: { all: true },
  startedAt: '2026-01-01T00:00:00.000Z',
  checkpointSupport: 'resumable',
  requiredFeatures: [],
  extensions: {},
  ...overrides,
});

export const completion = (overrides: Partial<BundleCompletion> = {}): BundleCompletion => ({
  finishedAt: '2026-01-01T01:00:00.000Z',
  capabilities: {
    pages: { permissions: 'complete', history: 'available' },
    attachments: { permissions: 'complete' },
    consistency: { snapshot: 'best-effort', basis: [] },
    checkpoint: 'resumable',
  },
  gaps: [],
  decisions: [],
  zeroWork: false,
  ...overrides,
});

export const checkpoint = (cursor = 100) => ({ version: 1 as const, adapter: source.adapter, state: { cursor } });

export const person = (id = 'alice'): ImportRecord => ({
  kind: 'person',
  ref: encodeBundleRef('person', id),
  displayName: id,
  email: `${id}@example.com`,
  username: id,
  missingAttributes: [],
});

export const page = (id = 'p1'): ImportRecord => ({
  kind: 'page',
  ref: encodeBundleRef('page', id),
  parent: null,
  parentMissing: false,
  title: id,
  pathCandidate: [id],
  pageKind: 'ordinary',
  creator: null,
  currentRevision: encodeBundleRef('revision', `${id}-0`),
  historyAccess: 'unknown',
  historyAccessEvidence: ['not compared'],
  historyOrder: { kind: 'source-evidence', evidence: ['single revision'] },
});

export function revision(pageId = 'p1', ordinal = 0, current = true, body = 'hello world'): RevisionRecord {
  return {
    kind: 'revision',
    ref: encodeBundleRef('revision', `${pageId}-${ordinal}`),
    page: encodeBundleRef('page', pageId),
    author: null,
    ordinal,
    date: null,
    dateKnown: false,
    current,
    body,
    bodySha256: sha(body),
    historicalAccess: current ? null : { coverage: 'partial', expectedAccess: null, evidence: [] },
  };
}

export function link(revisionId: string, start: number, end: number, expectedText = 'x'.repeat(end - start)): LinkRecord {
  return {
    kind: 'link',
    ref: encodeBundleRef('link', `${revisionId}-${start}`),
    revision: encodeBundleRef('revision', revisionId),
    location: { start, end, unit: 'utf16' },
    expectedText,
    destination: { raw: 'https://example.com/', query: null, fragment: null },
    classification: { type: 'external', url: 'https://example.com/' },
  };
}

export function attachment(descriptor: BlobDescriptor, filename = 'Photo.PNG', id = 'f1'): AttachmentRecord {
  return {
    kind: 'attachment',
    ref: encodeBundleRef('attachment', id),
    page: encodeBundleRef('page', 'p1'),
    author: null,
    filename,
    declaredMime: null,
    size: descriptor.size,
    sha256: descriptor.sha256,
    accessCoverage: 'complete',
    accessEvidence: ['same as page'],
  };
}

export const diagnostic = (overrides: Partial<ImportDiagnostic> = {}): ImportDiagnostic => ({
  kind: 'diagnostic',
  id: 'd1',
  code: 'import.fake.note',
  severity: 'info',
  message: 'note',
  information: 'none',
  subject: 'other',
  scope: 'selection',
  disposition: 'info',
  decisionScope: 'none',
  ...overrides,
});

export const otherRecords = (): ImportRecord[] => [
  { kind: 'role', ref: encodeBundleRef('role', 'r1'), name: 'r', sourceName: 'R', ownership: 'source-static', synthetic: false },
  { kind: 'roleMembership', ref: encodeBundleRef('roleMembership', 'm1'), role: encodeBundleRef('role', 'r1'), person: encodeBundleRef('person', 'alice') },
  {
    kind: 'policy',
    ref: encodeBundleRef('policy', 'pl1'),
    subject: encodeBundleRef('page', 'p1'),
    coverage: 'partial',
    mode: 'inherit',
    bindings: [],
    evidence: [],
    losses: [],
    expectedAccess: null,
  },
];

export const accept: BundleCandidateValidator = async () => {};

export async function* chunks(...values: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const value of values) yield typeof value === 'string' ? Buffer.from(value) : value;
}

/** A sealed bundle with one record in every stream and one blob. */
export async function sealSample(dir: string) {
  const writer = await BundleWriter.open(dir, input());
  const descriptor = await writer.blob(chunks('file bytes'));
  for (const record of [person(), page(), revision(), link('p1-0', 0, 5, 'hello'), attachment(descriptor), diagnostic(), ...otherRecords()]) {
    await writer.record(record);
  }
  await writer.checkpoint(checkpoint());
  const sealed = await writer.seal(completion(), accept);
  return { ...sealed, descriptor };
}

/** Temporary directories that are removed after each test. */
export function temporaryDirectories(): () => Promise<string> {
  const created: string[] = [];
  afterEach(async () => {
    for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
  });
  return async () => {
    const directory = await mkdtemp(join(tmpdir(), 'import-contract-'));
    created.push(directory);
    return directory;
  };
}
