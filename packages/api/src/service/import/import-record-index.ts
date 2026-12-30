/**
 * Finds single records of the revision, link and diagnostic streams without holding them: each stream is read once to
 * its end, and only references, ids, offsets, lengths and line digests are kept. A record is read again when asked for.
 */
import {
  type ImportDiagnostic,
  type ImportRecord,
  indexEntryCharge,
  type LinkRecord,
  type RecordLocation,
  type RevisionRecord,
  readIndexedRecords,
  readRecordRange,
  STREAM_KINDS,
  type StreamDescriptor,
} from '@crowi/import-contract';
import type { BundleInput } from './plan-types';

export type ImportRecordIndex = Readonly<{
  revision(ref: string): Promise<RevisionRecord | null>;
  /** In stream order; empty when the revision has none. */
  links(revisionRef: string): Promise<readonly LinkRecord[]>;
  diagnostic(id: string): Promise<ImportDiagnostic | null>;
}>;

type IndexedKind = 'revision' | 'link' | 'diagnostic';
type RecordOf<K extends IndexedKind> = Extract<ImportRecord, { kind: K }>;

export async function openImportRecordIndex(bundle: BundleInput, charge: (bytes: number) => void): Promise<ImportRecordIndex> {
  const { dir, manifest, signal } = bundle;
  const descriptorOf = <K extends IndexedKind>(kind: K) => manifest.streams[STREAM_KINDS.indexOf(kind)] as StreamDescriptor & { kind: K };

  const index = async <K extends IndexedKind>(kind: K, accept: (record: RecordOf<K>, location: RecordLocation) => void) => {
    for await (const { record, offset, length, lineDigest } of readIndexedRecords(dir, descriptorOf(kind), signal)) {
      charge(indexEntryCharge(lineDigest));
      accept(record, { offset, length, lineDigest });
    }
  };
  const keyed = <V>(map: Map<string, V>, key: string, value: V): void => {
    charge(indexEntryCharge(key));
    map.set(key, value);
  };

  const revisions = new Map<string, RecordLocation>();
  const links = new Map<string, RecordLocation[]>();
  const diagnostics = new Map<string, RecordLocation>();
  await index('revision', (record, location) => keyed(revisions, record.ref, location));
  await index('link', (record, location) => {
    const found = links.get(record.revision);
    if (found) found.push(location);
    else keyed(links, record.revision, [location]);
  });
  await index('diagnostic', (record, location) => keyed(diagnostics, record.id, location));

  const read = <K extends IndexedKind>(kind: K, location: RecordLocation): Promise<RecordOf<K>> => readRecordRange(dir, descriptorOf(kind), location, signal);
  const one = async <K extends IndexedKind>(kind: K, location: RecordLocation | undefined) => (location ? read(kind, location) : null);

  return Object.freeze({
    revision: (ref: string) => one('revision', revisions.get(ref)),
    async links(revisionRef: string) {
      const found: LinkRecord[] = [];
      for (const location of links.get(revisionRef) ?? []) found.push(await read('link', location));
      return found;
    },
    diagnostic: (id: string) => one('diagnostic', diagnostics.get(id)),
  });
}
