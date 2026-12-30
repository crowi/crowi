import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { buildApiStyleBundle, buildFileStyleBundle, MUTATIONS, ref } from './__fixtures__/build-bundles';
import { API_STYLE_ACCEPTED_LOSS, API_STYLE_DATASET, API_STYLE_SECRETS } from './__fixtures__/sources/api-style';
import { FILE_STYLE_DATASET } from './__fixtures__/sources/file-style';
import { descriptorOf, readRecords } from './bundle-files';
import { validateBundle } from './bundle-validator';
import type { BundleManifest, ImportRecord } from './schemas';
import type { StreamKind } from './source-ref';
import { temporaryDirectories } from './test-fixtures';

const temporaryDirectory = temporaryDirectories();

async function recordsOf<K extends StreamKind>(dir: string, manifest: BundleManifest, kind: K) {
  const records: Extract<ImportRecord, { kind: K }>[] = [];
  for await (const record of readRecords(dir, descriptorOf(manifest.streams, kind))) records.push(record);
  return records;
}

/** Every byte of every record, the manifest and the blobs. */
async function contentsOf(dir: string): Promise<string> {
  let text = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), 'utf8');
  }
  return text;
}

describe('API-style source', () => {
  test('is prepared, sealed and valid when opened again', async () => {
    const { dir, manifest, bundleDigest } = await buildApiStyleBundle(await temporaryDirectory());
    const report = await validateBundle({ kind: 'sealed', dir });

    expect(report.issues).toEqual([]);
    expect(report).toMatchObject({
      status: 'valid',
      phase: 'whole',
      bundleDigest,
      blobCount: 2,
      counts: { page: 3, revision: 5, attachment: 2, policy: 5 },
      capabilities: {
        pages: { permissions: 'partial', history: 'available' },
        consistency: { snapshot: 'cursor-consistent' },
        checkpoint: 'resumable',
      },
    });
    expect(report.warnings.length).toBeGreaterThan(0);
    expect(report.losses.map((d) => d.id)).toContain(API_STYLE_ACCEPTED_LOSS);
    expect(report.acceptedExtractionDecisions).toMatchObject([{ id: API_STYLE_ACCEPTED_LOSS, action: 'accept-conversion-loss' }]);
    expect(report.requiredDecisions.map((d) => d.id)).toEqual(expect.arrayContaining(['conversion:macro', 'gap:snapshot']));
    expect(report.requiredDecisions.map((d) => d.id)).not.toContain(API_STYLE_ACCEPTED_LOSS);
    expect(manifest.extraction.acknowledgedCheckpoints).toBe(2);
    expect(manifest.extraction.consistency.gaps).toEqual(['gap:snapshot']);

    // The forward parent, the non-monotonic and unknown dates, the unresolved link.
    const pages = await recordsOf(dir, manifest, 'page');
    expect(pages.map((p) => p.parent)).toEqual([null, ref('page', 'p3'), null]);
    const revisions = await recordsOf(dir, manifest, 'revision');
    expect(revisions.slice(0, 3).map((r) => [r.ordinal, r.dateKnown])).toEqual([
      [0, true],
      [1, false],
      [2, true],
    ]);
    expect((revisions[2].date as string) < (revisions[0].date as string)).toBe(true);
    const links = await recordsOf(dir, manifest, 'link');
    expect(links.map((l) => l.classification.type).sort()).toEqual(['external', 'source', 'source', 'source', 'unresolved']);
    const attachments = await recordsOf(dir, manifest, 'attachment');
    expect(attachments.map((a) => a.author)).toEqual([null, ref('person', 'bob')]);
    expect(API_STYLE_DATASET.attachments[0].url).toContain(API_STYLE_SECRETS.signature);
    expect(await contentsOf(dir)).not.toContain(API_STYLE_SECRETS.signature);

    const text = JSON.stringify(report);
    for (const secret of Object.values(API_STYLE_SECRETS)) expect(text).not.toContain(secret);
  });
});

describe('file-style source', () => {
  test('is prepared without credentials and keeps what the export lacks visible', async () => {
    const credentials = jest.fn(async () => undefined);
    const { dir, manifest } = await buildFileStyleBundle(await temporaryDirectory(), credentials);
    const report = await validateBundle({ kind: 'sealed', dir });

    expect(report.issues).toEqual([]);
    expect(credentials).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      status: 'valid',
      capabilities: {
        pages: { permissions: 'absent', history: 'current-only' },
        attachments: { permissions: 'absent' },
        consistency: { snapshot: 'unknown' },
        checkpoint: 'none',
      },
    });
    const required = report.requiredDecisions.map((d) => d.id);
    for (const page of FILE_STYLE_DATASET.pages) {
      expect(required).toEqual(expect.arrayContaining([`permission:${ref('page', page.id)}`, `history-access:${ref('page', page.id)}`]));
    }
    expect(report.lossCount).toBe(report.requiredDecisionCount);
    expect(report.warnings.map((d) => d.id)).toEqual(
      expect.arrayContaining([`mime:${ref('attachment', 'data')}`, `mime:${ref('attachment', 'logo')}`, `path:${ref('page', 'reserved')}`]),
    );

    const pages = await recordsOf(dir, manifest, 'page');
    expect(pages.map((p) => p.pathCandidate)).toEqual(FILE_STYLE_DATASET.pages.map((p) => p.path));
    expect(pages.filter((p) => p.parentMissing).map((p) => p.ref)).toEqual([ref('page', 'orphan')]);
    const attachments = await recordsOf(dir, manifest, 'attachment');
    expect(attachments.map((a) => [a.filename, a.declaredMime])).toContainEqual(['data.csv.gz', 'text/csv']);
    expect(JSON.stringify(report)).not.toContain('sentinel-file-body');
  });
});

describe('named mutations', () => {
  test.each(MUTATIONS.map((mutation) => [mutation.kind, mutation.name, mutation] as const))('%s: %s', async (kind, _name, mutation) => {
    const { dir } = await buildFileStyleBundle(await temporaryDirectory());
    await mutation.apply(dir);
    const report = await validateBundle({ kind: 'sealed', dir });
    expect(report.issues.map((issue) => issue.code)).toContain(mutation.expected);
    if (kind === 'physical') expect(report).toMatchObject({ issueCount: 1, counts: null });
    else expect(report.phase).toBe('whole');
  });
});

test('bundles are generated only in the temporary directory', async () => {
  const parent = await temporaryDirectory();
  await buildFileStyleBundle(parent);
  expect((await readdir(parent)).sort()).toEqual(['export', 'file-bundle']);
  // No sealed bundle is committed beside the fixtures.
  const committed = await readdir(join(__dirname, '__fixtures__'), { recursive: true });
  expect(committed.filter((name) => name.endsWith('.ndjson') || name.endsWith('manifest.json'))).toEqual([]);
});
