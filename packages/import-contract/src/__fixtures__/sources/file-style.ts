// A test-only source that reads an export folder without permissions or history.
// Everything in it is invented.
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { sha256Hex } from '../../canonical-json';
import type { ImportCapability, ImportSink } from '../../importer';
import type { ImportCapabilities, RevisionRecord } from '../../schemas';
import { type BundleRef, encodeBundleRef } from '../../source-ref';
import { linksOf, note, policy } from './shared';

export const FILE_STYLE_ADAPTER = { name: 'fixture-files', version: '1' };

interface SourceFile {
  id: string;
  file: string;
  path: string[];
  parent: string | null;
  body: string;
}

const page = (id: string, path: string[], body: string, parent: string | null = null): SourceFile => ({ id, file: `${id}.md`, path, parent, body });

export const FILE_STYLE_DATASET = {
  pages: [
    page('home', ['Home'], '[child](child.md) ![logo](files/logo.png) [web](https://example.invalid/)'),
    page('child', ['Home', 'Child'], 'sentinel-file-body', 'home'),
    // The same name in two Unicode forms and two cases, and names Crowi reserves or refuses.
    page('nfc', ['Caf\u00e9'], 'a'),
    page('nfd', ['Cafe\u0301'], 'b'),
    page('upper', ['Notes'], 'c'),
    page('lower', ['notes'], 'd'),
    page('reserved', ['trash'], 'e'),
    page('forbidden', ['a#b', 'c$d'], 'f'),
    // Its parent is not part of the export.
    page('orphan', ['Lost', 'Page'], 'g', 'not-exported'),
  ],
  attachments: [
    { id: 'logo', page: 'home', file: 'files/logo.png', filename: 'logo.png', mime: 'image/png', content: 'this is plain text, not a PNG' },
    { id: 'data', page: 'home', file: 'files/data.csv.gz', filename: 'data.csv.gz', mime: 'text/csv', content: 'not really gzip' },
  ],
};

export async function writeFileStyleSource(dir: string): Promise<void> {
  const files = [...FILE_STYLE_DATASET.pages.map((p) => [p.file, p.body]), ...FILE_STYLE_DATASET.attachments.map((a) => [a.file, a.content])];
  for (const [name, content] of files) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}

const CAPABILITIES: ImportCapabilities = {
  pages: { permissions: 'absent', history: 'current-only' },
  attachments: { permissions: 'absent' },
  consistency: { snapshot: 'unknown', basis: [] },
  checkpoint: 'none',
};

const SNAPSHOT_GAP = 'gap:snapshot';
const pageRef = (id: string) => encodeBundleRef('page', id);

async function absentPolicy(sink: ImportSink, subject: BundleRef<'page' | 'attachment'>): Promise<void> {
  const loss = `permission:${subject}`;
  await sink.record(policy(subject, { coverage: 'absent', mode: 'explicit', bindings: [], evidence: [], losses: [loss], expectedAccess: null }));
  sink.diagnostic(note(loss, { subject: 'permission', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: subject }));
}

/** The export names no people, so every record says who is missing. */
const unknownPerson = (sink: ImportSink, ref: BundleRef<'page' | 'revision' | 'attachment'>): void => {
  sink.diagnostic(note(`person:${ref}`, { subject: 'other', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: ref }));
};

/** A source warning: it loses nothing and asks for no decision. */
const warn = (sink: ImportSink, id: string, ref: BundleRef<'page' | 'attachment'>): void => {
  sink.diagnostic(note(id, { subject: 'other', scope: 'entity', information: 'none', disposition: 'info', severity: 'warning', sourceRef: ref }));
};

const answer = (address: string) => {
  const target = FILE_STYLE_DATASET.pages.find((p) => p.file === address);
  if (target) return { type: 'source' as const, candidates: [pageRef(target.id)] };
  const attachment = FILE_STYLE_DATASET.attachments.find((a) => a.file === address);
  if (attachment) return { type: 'source' as const, candidates: [encodeBundleRef('attachment', attachment.id)] };
  return { type: 'external' as const };
};

async function sendPage(sink: ImportSink, root: string, source: SourceFile): Promise<void> {
  const ref = pageRef(source.id);
  const revisionRef = encodeBundleRef('revision', source.id);
  const exported = source.parent === null || FILE_STYLE_DATASET.pages.some((p) => p.id === source.parent);
  await sink.record({
    kind: 'page',
    ref,
    parent: source.parent !== null && exported ? pageRef(source.parent) : null,
    parentMissing: !exported,
    title: source.path[source.path.length - 1],
    pathCandidate: source.path,
    pageKind: 'ordinary',
    creator: null,
    currentRevision: revisionRef,
    historyAccess: 'unknown',
    historyAccessEvidence: ['the export has no history'],
    historyOrder: { kind: 'source-evidence', evidence: ['one revision'] },
  });
  unknownPerson(sink, ref);
  sink.diagnostic(
    note(`history-access:${ref}`, { subject: 'history-access', scope: 'entity', information: 'missing', disposition: 'requires-decision', sourceRef: ref }),
  );
  if (source.path.some((segment) => /[#$]/.test(segment) || segment === 'trash')) warn(sink, `path:${ref}`, ref);

  const body = await readFile(join(root, source.file), 'utf8');
  const revision: RevisionRecord = {
    kind: 'revision',
    ref: revisionRef,
    page: ref,
    author: null,
    ordinal: 0,
    date: null,
    dateKnown: false,
    current: true,
    body,
    bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
    historicalAccess: null,
  };
  await sink.record(revision);
  unknownPerson(sink, revisionRef);
  for (const { link, diagnostic } of linksOf(revision, answer)) {
    await sink.record(link);
    if (diagnostic) sink.diagnostic(diagnostic);
  }
  await absentPolicy(sink, ref);
}

export function createFileStyleImporter(): ImportCapability {
  return {
    sourceKind: 'fixture-files',
    adapter: FILE_STYLE_ADAPTER,
    contractVersions: ['1.0'],
    inputs: ['directory'],
    check: async () => ({ source: { instance: 'export', dataset: 'folder-1' }, capabilities: CAPABILITIES, diagnostics: [] }),
    async read(request, sink) {
      const root = request.input.locator;
      sink.diagnostic(note(SNAPSHOT_GAP, { subject: 'other', scope: 'selection', information: 'missing', disposition: 'requires-decision' }));
      for (const source of FILE_STYLE_DATASET.pages) await sendPage(sink, root, source);
      for (const source of FILE_STYLE_DATASET.attachments) {
        const blob = await sink.blob(createReadStream(join(root, source.file)));
        const ref = encodeBundleRef('attachment', source.id);
        await sink.record({
          kind: 'attachment',
          ref,
          page: pageRef(source.page),
          author: null,
          filename: source.filename,
          declaredMime: source.mime,
          size: blob.size,
          sha256: blob.sha256,
          accessCoverage: 'absent',
          accessEvidence: [],
        });
        unknownPerson(sink, ref);
        // The declared type is taken as written; the contents are not sniffed.
        warn(sink, `mime:${ref}`, ref);
        await absentPolicy(sink, ref);
      }
      return { capabilities: CAPABILITIES, gaps: [SNAPSHOT_GAP], zeroWork: false };
    },
  };
}
