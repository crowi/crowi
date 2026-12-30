/**
 * The data import source for a folder of Markdown files. It reads the folder
 * and hands records to the SDK's sink; it writes nothing of its own and opens
 * no database, storage or network connection.
 */
import {
  canonicalJson,
  classifyBodyDestination,
  ImportBundleError,
  ImportCheckpointInvalidError,
  ImportSourceFailureError,
  sha256Hex,
  validateBodyDestinations,
} from '@crowi/import-contract';
import type {
  CrowiPlugin,
  ImportCapabilities,
  ImportCheckRequest,
  ImportCheckResult,
  ImportDiagnostic,
  ImportLimits,
  ImportReadRequest,
  ImportReadResult,
  ImportSink,
  LinkRecord,
  PageRecord,
  PolicyRecord,
  RevisionRecord,
} from '@crowi/plugin-api';

import { version } from '../package.json';
import { DIAGNOSTICS, type DiagnosticKind, MARKDOWN_DIAGNOSTIC_CODES } from './diagnostics';
import {
  accountOf,
  baseName,
  buildPageIndex,
  derivedRef,
  type FileEntry,
  fail,
  type Inventory,
  type PageIndex,
  parseSelection,
  readStableFile,
  scanFolder,
  verifyFolder,
} from './folder';
import { prepareMarkdownBody, resolveFileEvidence, targetFile } from './references';

const NAME = '@crowi/plugin-import-markdown';
const SOURCE_KIND = 'markdown';

const PAGE_POLICY_EVIDENCE = 'No source page access metadata';
const ATTACHMENT_ACCESS_EVIDENCE = 'No source attachment access metadata';

const capabilities = (basis: string): ImportCapabilities => ({
  pages: { permissions: 'absent', history: 'current-only' },
  attachments: { permissions: 'absent', evidence: ['No source ACL metadata'] },
  consistency: { snapshot: 'best-effort', basis: [basis] },
  checkpoint: 'none',
});

// --- diagnostics -------------------------------------------------------------

type Suffix = keyof typeof DIAGNOSTICS;

interface Subject {
  sourceRef?: NonNullable<ImportDiagnostic['sourceRef']>;
  /** The root-relative key, for a file or subtree that has no record. */
  key?: string;
  sourceLocation?: string;
}

async function emitDiagnostic(sink: ImportSink, limits: ImportLimits, suffix: Suffix, subject: Subject = {}): Promise<string> {
  const { subject: about, message, loss }: DiagnosticKind = DIAGNOSTICS[suffix];
  const { sourceRef, key, sourceLocation = key } = subject;
  const id = `markdown:${suffix}:${sha256Hex(canonicalJson([sourceRef ?? null, key ?? null], limits.lineBytes - 1))}`;
  await sink.record({
    kind: 'diagnostic',
    id,
    code: `import.markdown.${suffix}`,
    severity: 'warning',
    message,
    information: loss ? (loss.kind === 'static' ? 'transformed' : 'missing') : 'none',
    subject: about,
    ...(sourceRef === undefined ? { scope: 'selection' as const } : { scope: 'entity' as const, sourceRef }),
    ...(sourceLocation !== undefined && { sourceLocation }),
    ...(loss && { conversion: { ...loss } }),
    disposition: loss ? 'requires-decision' : 'info',
    decisionScope: loss ? 'target-plan' : 'none',
  });
  return id;
}

async function emitPolicy(sink: ImportSink, limits: ImportLimits, subject: PolicyRecord['subject'], evidence: string, loss: string): Promise<void> {
  await sink.record({
    kind: 'policy',
    ref: derivedRef('policy', [subject], limits),
    subject,
    coverage: 'absent',
    mode: 'explicit',
    bindings: [],
    expectedAccess: null,
    evidence: [evidence],
    losses: [loss],
  });
}

// --- pages -------------------------------------------------------------------

interface Run {
  inventory: Inventory;
  index: PageIndex;
  limits: ImportLimits;
  signal: AbortSignal;
  sink: ImportSink;
  /** SHA-256 of every file read, by key. */
  digests: Map<string, string>;
  usedAssets: Set<string>;
}

/** A file's digest must be the same every time the run reads it. */
function remember(run: Run, key: string, digest: string): void {
  const previous = run.digests.get(key);
  if (previous === undefined) {
    accountOf(run.inventory).charge(key, digest);
    run.digests.set(key, digest);
  } else if (previous !== digest) throw fail('import.source.changed');
}

async function readBody(run: Run, file: FileEntry): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of readStableFile(run.inventory, file, run.limits.bodyBytes, run.signal)) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  remember(run, file.key, sha256Hex(bytes));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw fail('import.source.invalid_encoding');
  }
}

async function emitAttachment(run: Run, page: PageRecord, file: FileEntry): Promise<void> {
  const { sink, limits } = run;
  const ref = derivedRef('attachment', [page.ref, file.key], limits);
  const blob = await sink.blob(readStableFile(run.inventory, file, limits.blobBytes, run.signal));
  remember(run, file.key, blob.sha256);
  await sink.record({
    kind: 'attachment',
    ref,
    page: page.ref,
    author: null,
    filename: baseName(file.key),
    declaredMime: null,
    size: blob.size,
    sha256: blob.sha256,
    accessCoverage: 'absent',
    accessEvidence: [ATTACHMENT_ACCESS_EVIDENCE],
  });
  await emitDiagnostic(sink, limits, 'missing_author', { sourceRef: ref });
  const loss = await emitDiagnostic(sink, limits, 'missing_permission', { sourceRef: ref });
  await emitPolicy(sink, limits, ref, ATTACHMENT_ACCESS_EVIDENCE, loss);
}

async function emitPage(run: Run, file: FileEntry, page: PageRecord): Promise<void> {
  const { sink, limits, inventory } = run;
  // Everything about the body is settled before any of this page is sent.
  const { body, destinations, convertedImageLinks } = prepareMarkdownBody(await readBody(run, file), limits);
  const revision: RevisionRecord = {
    kind: 'revision',
    ref: page.currentRevision,
    page: page.ref,
    author: null,
    ordinal: 0,
    current: true,
    date: null,
    dateKnown: false,
    historicalAccess: null,
    body,
    bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
  };
  const classified: Array<{ link: LinkRecord; diagnostic?: ImportDiagnostic }> = [];
  const assets = new Map<string, FileEntry>();
  for (const destination of destinations) {
    const result = classifyBodyDestination(revision, destination, resolveFileEvidence(destination, file, inventory, run.index.pages, limits));
    classified.push(result);
    const { classification } = result.link;
    if (classification.type !== 'source' || !classification.ref.startsWith('attachment/')) continue;
    const asset = targetFile(destination, file, inventory);
    if (asset) assets.set(asset.key, asset);
  }
  validateBodyDestinations(
    revision,
    classified.map((c) => c.link),
  );

  await sink.record(page);
  await sink.record(revision);
  for (const { link } of classified) await sink.record(link);
  for (const { diagnostic } of classified) if (diagnostic) await sink.record(diagnostic);

  await emitDiagnostic(sink, limits, 'missing_author', { sourceRef: page.ref });
  await emitDiagnostic(sink, limits, 'missing_author', { sourceRef: revision.ref });
  await emitDiagnostic(sink, limits, 'missing_history', { sourceRef: page.ref });
  if (page.parentMissing) await emitDiagnostic(sink, limits, 'missing_parent', { sourceRef: page.ref, sourceLocation: file.key });
  if (run.index.indexWins.has(file.key)) await emitDiagnostic(sink, limits, 'index_wins', { sourceRef: page.ref, sourceLocation: file.key });
  if (convertedImageLinks > 0) await emitDiagnostic(sink, limits, 'linked_image', { sourceRef: revision.ref, sourceLocation: file.key });
  const loss = await emitDiagnostic(sink, limits, 'missing_permission', { sourceRef: page.ref });
  await emitPolicy(sink, limits, page.ref, PAGE_POLICY_EVIDENCE, loss);

  for (const asset of assets.values()) {
    if (!run.usedAssets.has(asset.key)) {
      accountOf(inventory).charge(asset.key);
      run.usedAssets.add(asset.key);
    }
    await emitAttachment(run, page, asset);
  }
}

// --- adapter -----------------------------------------------------------------

async function check(request: ImportCheckRequest): Promise<ImportCheckResult> {
  try {
    const selection = parseSelection(request.selection, request.limits);
    await scanFolder(request.input, selection, request.limits, request.signal);
    return {
      source: { instance: selection.instance, dataset: selection.dataset },
      capabilities: capabilities('Fixed directory copy requested; inventory and consumed file fingerprints will be checked during read'),
      diagnostics: [],
    };
  } catch (error) {
    if (!(error instanceof ImportSourceFailureError || (error instanceof ImportBundleError && error.code === 'import.bound.exceeded'))) throw error;
    const { code } = error;
    return {
      source: null,
      capabilities: {
        pages: { permissions: 'absent', history: 'unavailable' },
        attachments: { permissions: 'absent' },
        consistency: { snapshot: 'unknown', basis: [] },
        checkpoint: 'none',
      },
      diagnostics: [
        {
          kind: 'diagnostic',
          id: `markdown:${code}`,
          code,
          message: new ImportBundleError(code).message,
          severity: 'blocking',
          information: 'none',
          subject: 'other',
          scope: 'selection',
          disposition: 'blocking',
          decisionScope: 'none',
        },
      ],
    };
  }
}

async function read(request: ImportReadRequest, sink: ImportSink): Promise<ImportReadResult> {
  const { limits, signal, source } = request;
  if (request.checkpoint !== null) throw new ImportCheckpointInvalidError();
  const selection = parseSelection(request.selection, limits);
  if (source.kind !== SOURCE_KIND || source.instance !== selection.instance || source.dataset !== selection.dataset) {
    throw fail('import.source.invalid_selection');
  }
  const inventory = await scanFolder(request.input, selection, limits, signal);
  const account = accountOf(inventory);
  const index = buildPageIndex(inventory, limits);
  const run: Run = { inventory, index, limits, signal, sink, digests: new Map(), usedAssets: new Set() };

  // Code point order is UTF-8 byte order, unlike the default UTF-16 order.
  const keys = [...inventory.files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  for (const key of keys) account.charge(key);
  for (const key of keys) {
    const file = inventory.files.get(key) as FileEntry;
    const page = index.pages.get(key);
    if (page) await emitPage(run, file, page);
  }

  for (const key of keys) {
    const file = inventory.files.get(key) as FileEntry;
    if (!file.markdown && !run.usedAssets.has(key)) await emitDiagnostic(sink, limits, 'unused_asset', { key });
  }
  for (const key of inventory.excludedKeys) await emitDiagnostic(sink, limits, 'outside_selection', { key });
  await emitDiagnostic(sink, limits, 'missing_dates');
  const snapshotLimit = await emitDiagnostic(sink, limits, 'snapshot_limit');
  await emitDiagnostic(sink, limits, 'unavailable_page_data');
  if (run.usedAssets.size === 0) await emitDiagnostic(sink, limits, 'missing_permissions_scope');

  await verifyFolder(inventory, selection, run.digests, limits, signal);
  return {
    capabilities: capabilities('Fixed directory copy requested; inventory and consumed file fingerprints checked during read'),
    gaps: [snapshotLimit],
    zeroWork: false,
  };
}

const markdownImporter = {
  sourceKind: SOURCE_KIND,
  adapter: { name: NAME, version },
  contractVersions: ['1.0'],
  inputs: ['directory' as const],
  observation: { diagnostics: MARKDOWN_DIAGNOSTIC_CODES },
  check,
  read,
};

const markdownPlugin: CrowiPlugin = { name: NAME, version, importer: markdownImporter };

export default markdownPlugin;
