import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type BundleManifest,
  type ImportRecord,
  readManifest,
  readRecords,
  STREAM_KINDS,
  type StreamKind,
  sha256Hex,
  streamPath,
} from '@crowi/import-contract';

import { baseSpec, sealSpec } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { openImportRecordIndex } from './import-record-index';

let root: string;
let dir: string;
let manifest: BundleManifest;
let bundleDigest: string;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'record-index-')));
  dir = path.join(root, 'bundle');
  await sealSpec(dir, baseSpec());
  ({ manifest, bundleDigest } = await readManifest(dir));
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

const recordsOf = async <K extends StreamKind>(kind: K) => {
  const out = [];
  for await (const record of readRecords(dir, manifest.streams[STREAM_KINDS.indexOf(kind)] as never)) out.push(record);
  return out as Extract<ImportRecord, { kind: K }>[];
};

const snapshot = async (from: string) => {
  const files = (await fs.readdir(from, { recursive: true })).map(String).sort();
  return Promise.all(
    files.map(async (name) => {
      const stat = await fs.stat(path.join(from, name));
      return [name, stat.mtimeMs, stat.isFile() ? sha256Hex(await fs.readFile(path.join(from, name))) : null];
    }),
  );
};

describe('import record index', () => {
  it('finds each revision, its links in stream order and each diagnostic, charging what it keeps', async () => {
    const before = await snapshot(dir);
    let charged = 0;
    const index = await openImportRecordIndex({ dir, manifest, bundleDigest }, (bytes) => {
      charged += bytes;
    });
    expect(charged).toBeGreaterThan(0);
    const links = await recordsOf('link');
    for (const revision of await recordsOf('revision')) {
      expect(await index.revision(revision.ref)).toEqual(revision);
      expect(await index.links(revision.ref)).toEqual(links.filter((link) => link.revision === revision.ref));
    }
    for (const diagnostic of await recordsOf('diagnostic')) expect(await index.diagnostic(diagnostic.id)).toEqual(diagnostic);
    expect([await index.revision('revision/none'), await index.links('revision/none'), await index.diagnostic('none')]).toEqual([null, [], null]);
    expect(await snapshot(dir)).toEqual(before);
  });

  it('gives no index for a stream that does not match, and refuses a record that changed afterwards', async () => {
    const copy = path.join(root, 'copy');
    await fs.cp(dir, copy, { recursive: true });
    const file = path.join(copy, streamPath('revision'));
    const bytes = await fs.readFile(file, 'utf8');
    const index = await openImportRecordIndex({ dir: copy, manifest, bundleDigest }, () => {});
    const [first] = await recordsOf('revision');
    await fs.writeFile(file, bytes.replace('"old"', '"odd"'));
    await expect(index.revision(first.ref)).rejects.toMatchObject({ code: 'import.bundle.digest_mismatch' });
    await expect(openImportRecordIndex({ dir: copy, manifest, bundleDigest }, () => {})).rejects.toMatchObject({ code: 'import.bundle.digest_mismatch' });
  });

  it('stops when the charge is refused', async () => {
    const refused = new Error('over the limit');
    await expect(
      openImportRecordIndex({ dir, manifest, bundleDigest }, () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
  });
});
