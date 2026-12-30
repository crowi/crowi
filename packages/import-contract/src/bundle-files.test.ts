import { chmod, mkdir, readdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readManifest, readRecords, verifyBlob, verifyBundleFiles } from './bundle-files';
import { BundleWriter } from './bundle-writer';
import { canonicalJson, type JsonValue } from './canonical-json';
import { IMPORT_LIMITS } from './limits';
import type { BundleManifest, ImportRecord, RevisionRecord, StreamDescriptor } from './schemas';
import { blobPath, STREAM_KINDS, type StreamKind, streamPath } from './source-ref';
import { accept, attachment, chunks, completion, input, link, page, person, revision, sealSample, sha, temporaryDirectories } from './test-fixtures';

const temporary = temporaryDirectories();
const code = (expected: string) => expect.objectContaining({ code: expected });

async function sealed() {
  const dir = join(await temporary(), 'bundle');
  return { dir, ...(await sealSample(dir)) };
}

const line = (value: unknown): string => `${canonicalJson(value as JsonValue, IMPORT_LIMITS.lineBytes)}\n`;

async function writeManifest(dir: string, manifest: BundleManifest): Promise<void> {
  await writeFile(
    join(dir, 'manifest.json'),
    `${canonicalJson(manifest as unknown as JsonValue, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes)}\n`,
  );
}

/** Replaces a stream's bytes and, unless told otherwise, keeps the manifest consistent with them. */
async function replaceStream(dir: string, manifest: BundleManifest, kind: StreamKind, content: string | Uint8Array, count: number): Promise<BundleManifest> {
  await writeFile(join(dir, streamPath(kind)), content);
  const bytes = Buffer.from(content);
  const changed = structuredClone(manifest);
  changed.streams[STREAM_KINDS.indexOf(kind)] = { kind, path: streamPath(kind), size: bytes.length, sha256: sha(bytes), count };
  await writeManifest(dir, changed);
  return changed;
}

const descriptorOf = <K extends StreamKind>(manifest: BundleManifest, kind: K) =>
  manifest.streams[STREAM_KINDS.indexOf(kind)] as StreamDescriptor & { kind: K };

async function readAll<K extends StreamKind>(dir: string, descriptor: StreamDescriptor & { kind: K }) {
  const records: ImportRecord[] = [];
  for await (const record of readRecords(dir, descriptor)) records.push(record);
  return records;
}

const check = (dir: string, manifest: BundleManifest) => verifyBundleFiles(dir, manifest, { preparing: false });

describe('paths and layout', () => {
  it('generates only fixed names', () => {
    expect(streamPath('roleMembership')).toBe('records/roleMembership.ndjson');
    expect(blobPath(sha('a'))).toBe(`blobs/sha256/ca/${sha('a')}`);
    for (const bad of ['../x', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}/..`]) {
      expect(() => blobPath(bad)).toThrow(code('import.bundle.layout'));
    }
    expect(() => streamPath('../manifest' as StreamKind)).toThrow(code('import.bundle.layout'));
  });

  it('writes all streams, the empty ones included, with private modes', async () => {
    const dir = join(await temporary(), 'bundle');
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    const done = completion({ zeroWork: true });
    done.capabilities.checkpoint = 'none';
    await writer.seal(done, accept);
    const { manifest } = await readManifest(dir);
    expect((await readdir(join(dir, 'records'))).sort()).toEqual(STREAM_KINDS.map((kind) => `${kind}.ndjson`).sort());
    expect(await readdir(join(dir, 'blobs', 'sha256'))).toEqual([]);
    expect(manifest.streams.every((s) => s.size === 0 && s.count === 0 && s.sha256 === sha(''))).toBe(true);
    await expect(check(dir, manifest)).resolves.toBeUndefined();
    for (const path of ['', 'records', 'blobs', 'blobs/sha256']) expect((await stat(join(dir, path))).mode & 0o777).toBe(0o700);
    for (const path of ['manifest.json', 'records/page.ndjson']) expect((await stat(join(dir, path))).mode & 0o777).toBe(0o600);
  });

  it('keeps hostile source names as values and writes nothing outside the bundle', async () => {
    const root = await temporary();
    const sentinel = join(root, 'sentinel');
    await writeFile(sentinel, 'untouched');
    const dir = join(root, 'bundle');
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    const descriptor = await writer.blob(chunks('x'));
    const names = ['../../sentinel', '/etc/passwd', 'a\\b', 'CON', 'A.png', 'a.png', '\u00e9', 'e\u0301', 'nul\0'];
    for (const [i, name] of names.entries()) await writer.record(attachment(descriptor, name, `id-${i}-${name}`));
    const done = completion();
    done.capabilities.checkpoint = 'none';
    await writer.seal(done, accept);
    const { manifest } = await readManifest(dir);
    expect((await readAll(dir, descriptorOf(manifest, 'attachment'))).map((r) => (r as { filename: string }).filename)).toEqual(names);
    expect((await readdir(root)).sort()).toEqual(['bundle', 'sentinel']);
    expect(await readFile(sentinel, 'utf8')).toBe('untouched');
  });

  it.each<[string, (dir: string, sample: Awaited<ReturnType<typeof sealed>>) => Promise<unknown>]>([
    ['an unknown file', (dir) => writeFile(join(dir, 'extra'), 'x')],
    ['an unknown directory', (dir) => mkdir(join(dir, 'records', 'extra'))],
    ['a leftover shard', (dir) => mkdir(join(dir, 'blobs', 'sha256', 'zz'))],
    ['a missing stream', (dir) => rm(join(dir, 'records', 'role.ndjson'))],
    ['a missing blob', (dir, sample) => rm(join(dir, blobPath(sample.descriptor.sha256)))],
    ['a .preparing directory after sealing', (dir) => mkdir(join(dir, '.preparing'))],
    [
      'a symlinked stream',
      async (dir) => {
        await rm(join(dir, 'records', 'role.ndjson'));
        await symlink(join(dir, 'records', 'page.ndjson'), join(dir, 'records', 'role.ndjson'));
      },
    ],
    [
      'a symlinked records directory',
      async (dir) => {
        await mkdir(`${dir}-records`);
        await rm(join(dir, 'records'), { recursive: true });
        await symlink(`${dir}-records`, join(dir, 'records'));
      },
    ],
    [
      'a symlinked shard',
      async (dir, sample) => {
        const shard = join(dir, 'blobs', 'sha256', sample.descriptor.sha256.slice(0, 2));
        await rm(shard, { recursive: true });
        await symlink(dir, shard);
      },
    ],
  ])('reports %s as a layout error', async (_name, damage) => {
    const sample = await sealed();
    await damage(sample.dir, sample);
    await expect(readManifest(sample.dir)).rejects.toEqual(code('import.bundle.layout'));
  });

  it('refuses a symlinked bundle root', async () => {
    const { dir } = await sealed();
    await symlink(dir, `${dir}-link`);
    await expect(readManifest(`${dir}-link`)).rejects.toEqual(code('import.bundle.layout'));
  });

  it('refuses to resume a directory that others can reach', async () => {
    const dir = join(await temporary(), 'bundle');
    const writer = await BundleWriter.open(dir, input());
    await writer.checkpoint({ version: 1, adapter: input().source.adapter, state: 1 });
    await writer.abort();
    await chmod(join(dir, 'records', 'page.ndjson'), 0o644);
    await expect(BundleWriter.open(dir, input(), { resume: true })).rejects.toEqual(code('import.bundle.layout'));
  });

  it('never follows a path written in the manifest', async () => {
    const { dir, manifest } = await sealed();
    manifest.streams[0].path = '../../sentinel';
    await writeManifest(dir, manifest);
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.invalid_schema'));
  });
});

describe('bytes', () => {
  it.each([
    ['CRLF', (text: string) => text.replace('\n', '\r\n'), 'import.bundle.noncanonical'],
    ['an empty line', (text: string) => `${text}\n`, 'import.bundle.noncanonical'],
    ['a missing final LF', (text: string) => text.slice(0, -1), 'import.bundle.noncanonical'],
    ['the same value written differently', (text: string) => text.replace('{', '{ '), 'import.bundle.noncanonical'],
  ])('refuses %s in a stream', async (_name, change, expected) => {
    const { dir, manifest } = await sealed();
    const content = change(await readFile(join(dir, streamPath('person')), 'utf8'));
    const changed = await replaceStream(dir, manifest, 'person', content, 1);
    await expect(readAll(dir, descriptorOf(changed, 'person'))).rejects.toEqual(code(expected));
  });

  it('refuses a non-canonical manifest, an unsupported version and an unknown feature', async () => {
    const { dir, manifest } = await sealed();
    const text = await readFile(join(dir, 'manifest.json'), 'utf8');
    await writeFile(join(dir, 'manifest.json'), text.slice(0, -1));
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.noncanonical'));
    await writeManifest(dir, { ...manifest, schemaVersion: '1.1' } as never);
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.unsupported_schema_version'));
    await writeManifest(dir, { ...manifest, requiredFeatures: ['x'] });
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.unknown_required_feature'));
    await writeManifest(dir, { ...manifest, surprise: 1 } as never);
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.unknown_field'));
    await rm(join(dir, 'manifest.json'));
    await expect(readManifest(dir)).rejects.toEqual(code('import.bundle.unsealed'));
  });

  it('returns the digest of the raw manifest bytes', async () => {
    const { dir, bundleDigest } = await sealed();
    expect((await readManifest(dir)).bundleDigest).toBe(sha(await readFile(join(dir, 'manifest.json'))));
    expect(bundleDigest).toBe(sha(await readFile(join(dir, 'manifest.json'))));
  });
});

describe('damage', () => {
  it.each([
    ['size', { size: 1 }, 'import.bundle.size_mismatch'],
    ['count', { count: 2 }, 'import.bundle.count_mismatch'],
    ['digest', { sha256: sha('other') }, 'import.bundle.digest_mismatch'],
  ])('detects a different %s', async (_name, difference, expected) => {
    const { dir, manifest } = await sealed();
    await expect(readAll(dir, { ...descriptorOf(manifest, 'person'), ...difference })).rejects.toEqual(code(expected));
  });

  it('detects a same-size byte change, a truncation and a modification', async () => {
    const { dir, manifest, descriptor } = await sealed();
    const person = join(dir, streamPath('person'));
    await writeFile(person, (await readFile(person, 'utf8')).replace('"alice', '"alicf'));
    await expect(check(dir, manifest)).rejects.toEqual(code('import.bundle.digest_mismatch'));

    const blob = join(dir, blobPath(descriptor.sha256));
    await writeFile(blob, 'FILE bytes');
    await expect(verifyBlob(dir, descriptor)).rejects.toEqual(code('import.bundle.digest_mismatch'));
    await truncate(blob, 3);
    await expect(verifyBlob(dir, descriptor)).rejects.toEqual(code('import.bundle.size_mismatch'));
    await truncate(person, 3);
    await expect(readAll(dir, descriptorOf(manifest, 'person'))).rejects.toEqual(code('import.bundle.size_mismatch'));
  });

  it('names the stream and line but never the content', async () => {
    const { dir, manifest } = await sealed();
    const secret = 'sup3rsecretvalue';
    const changed = await replaceStream(dir, manifest, 'person', line({ ...person(), apiToken: secret }), 1);
    const error = await readAll(dir, descriptorOf(changed, 'person')).catch((e) => e);
    expect(error).toEqual(code('import.bundle.unknown_field'));
    expect(error.context).toMatchObject({ stream: 'person', line: 1 });
    expect(JSON.stringify([error.message, error.context, error.stack])).not.toContain(secret);
  });

  it.each<[string, ImportRecord[], ImportRecord[], string]>([
    ['a link of an unknown revision', [revision()], [link('p1-9', 0, 2)], 'import.link.order'],
    ['link groups in the wrong order', [revision('a'), revision('b')], [link('b-0', 0, 2), link('a-0', 0, 2)], 'import.link.order'],
    ['overlapping links', [revision()], [link('p1-0', 0, 4), link('p1-0', 2, 6)], 'import.link.order'],
    ['a second current revision', [revision(), revision('p1', 1)], [], 'import.revision.order'],
    ['no current revision', [revision('p1', 0, false)], [], 'import.revision.order'],
  ])('checks both streams together: %s', async (_name, revisions, links, expected) => {
    const { dir, manifest } = await sealed();
    let changed = await replaceStream(dir, manifest, 'revision', revisions.map(line).join(''), revisions.length);
    changed = await replaceStream(dir, changed, 'link', links.map(line).join(''), links.length);
    await expect(check(dir, changed)).rejects.toEqual(code(expected));
  });

  it('stops when cancelled', async () => {
    const { dir, manifest } = await sealed();
    await expect(verifyBundleFiles(dir, manifest, { preparing: false, signal: AbortSignal.abort() })).rejects.toEqual(code('import.bundle.aborted'));
    await expect(readManifest(dir, AbortSignal.abort())).rejects.toEqual(code('import.bundle.aborted'));
  });
});

describe('limits', () => {
  /** A revision whose line, LF included, is exactly `bytes` long. */
  function revisionOfLine(bytes: number): RevisionRecord {
    const overhead = Buffer.byteLength(line(revision('p1', 0, true, '')));
    const rest = bytes - overhead;
    const newlines = 3 * 1024 * 1024;
    const value = revision('p1', 0, true, '\n'.repeat(newlines) + 'a'.repeat(rest - 2 * newlines));
    expect(Buffer.byteLength(line(value))).toBe(bytes);
    return value;
  }

  it('reads a line of exactly the line limit and refuses one byte more', async () => {
    const { dir, manifest } = await sealed();
    for (const bytes of [IMPORT_LIMITS.lineBytes - 1, IMPORT_LIMITS.lineBytes]) {
      const changed = await replaceStream(dir, manifest, 'revision', line(revisionOfLine(bytes)), 1);
      await expect(readAll(dir, descriptorOf(changed, 'revision'))).resolves.toHaveLength(1);
    }
    const longer = `${canonicalJson(revisionOfLine(IMPORT_LIMITS.lineBytes) as unknown as JsonValue, IMPORT_LIMITS.lineBytes)} \n`;
    const changed = await replaceStream(dir, manifest, 'revision', longer, 1);
    await expect(readAll(dir, descriptorOf(changed, 'revision'))).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('writes a line up to the limit and refuses a longer one', async () => {
    const dir = join(await temporary(), 'bundle');
    const writer = await BundleWriter.open(dir, input());
    await writer.record(revisionOfLine(IMPORT_LIMITS.lineBytes));
    const overhead = revisionOfLine(IMPORT_LIMITS.lineBytes).body;
    await expect(writer.record({ ...revision('p2', 0, true, `${overhead}a`) })).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('bounds the body at its own limit', async () => {
    const writer = await BundleWriter.open(join(await temporary(), 'bundle'), input());
    await writer.record(revision('p1', 0, true, 'a'.repeat(IMPORT_LIMITS.bodyBytes)));
    await expect(writer.record(revision('p2', 0, true, 'a'.repeat(IMPORT_LIMITS.bodyBytes + 1)))).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('refuses an oversized manifest from its size alone', async () => {
    const { dir } = await sealed();
    await truncate(join(dir, 'manifest.json'), IMPORT_LIMITS.manifestBytes + 1);
    await expect(readManifest(dir)).rejects.toEqual(code('import.bound.exceeded'));
    await truncate(join(dir, 'manifest.json'), IMPORT_LIMITS.manifestBytes);
    await expect(readManifest(dir)).rejects.not.toEqual(code('import.bound.exceeded'));
  });

  it('accepts a blob of exactly the limit and refuses one byte more', async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    async function* bytes(length: number) {
      for (let left = length; left > 0; left -= chunk.length) yield chunk.subarray(0, Math.min(left, chunk.length));
    }
    const writer = await BundleWriter.open(join(await temporary(), 'bundle'), input());
    await expect(writer.blob(bytes(IMPORT_LIMITS.blobBytes))).resolves.toMatchObject({ size: IMPORT_LIMITS.blobBytes });
    await expect(writer.blob(bytes(IMPORT_LIMITS.blobBytes + 1))).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('refuses descriptors beyond the blob limit or the safe integer range', async () => {
    const { dir, manifest } = await sealed();
    const sha256 = sha('x');
    await expect(verifyBlob(dir, { sha256, size: IMPORT_LIMITS.blobBytes + 1 })).rejects.toEqual(code('import.bound.exceeded'));
    for (const value of [2 ** 53, -1]) {
      await expect(verifyBlob(dir, { sha256, size: value })).rejects.toEqual(code('import.bundle.invalid_schema'));
      await expect(readAll(dir, { ...descriptorOf(manifest, 'person'), count: value })).rejects.toEqual(code('import.bundle.invalid_schema'));
    }
  });

  it('reassembles multi-byte characters split across read chunks', async () => {
    const dir = join(await temporary(), 'bundle');
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    const body = 'あ😀'.repeat(IMPORT_LIMITS.ioChunkBytes);
    await writer.record(page());
    await writer.record(revision('p1', 0, true, body));
    const done = completion();
    done.capabilities.checkpoint = 'none';
    await writer.seal(done, accept);
    const { manifest } = await readManifest(dir);
    const [record] = await readAll(dir, descriptorOf(manifest, 'revision'));
    expect((record as RevisionRecord).body).toBe(body);
  });
});
