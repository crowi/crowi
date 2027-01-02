import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { baseSpec, revisionOf, sealSpec } from './__fixtures__/build-bundles';
import { readIndexedRecords, readManifest, readRecordRange, readRecords } from './bundle-files';
import type { StreamDescriptor } from './schemas';
import { STREAM_KINDS, streamPath } from './source-ref';

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof fsPromises>('node:fs/promises');
  return { ...actual, open: jest.fn(actual.open) };
});

const realOpen = jest.requireActual<typeof fsPromises>('node:fs/promises').open;

const BODIES = ['日本語の本文 😀', '絵文字 👨‍👩‍👧 と ascii'];

let root: string;
let dir: string;
let revisions: StreamDescriptor & { kind: 'revision' };

beforeAll(async () => {
  root = await fsPromises.realpath(await fsPromises.mkdtemp(join(tmpdir(), 'record-range-')));
  dir = join(root, 'bundle');
  const spec = baseSpec();
  const records = spec.records.filter((record) => record.kind !== 'link' && record.kind !== 'revision');
  await sealSpec(dir, { ...spec, records: [...records, revisionOf('p1', 0, false, BODIES[0]), revisionOf('p1', 1, true, BODIES[1])] });
  const { manifest } = await readManifest(dir);
  revisions = manifest.streams[STREAM_KINDS.indexOf('revision')] as typeof revisions;
});
afterAll(() => fsPromises.rm(root, { recursive: true, force: true }));

const indexed = async (from = dir, descriptor = revisions) => {
  const out = [];
  for await (const item of readIndexedRecords(from, descriptor)) out.push(item);
  return out;
};

/** A copy of the bundle whose revision stream is edited. */
const edited = async (name: string, edit: (bytes: Buffer) => Buffer) => {
  const copy = join(root, name);
  await fsPromises.cp(dir, copy, { recursive: true });
  const file = join(copy, streamPath('revision'));
  await fsPromises.writeFile(file, edit(await fsPromises.readFile(file)));
  return copy;
};

/** Every handle `open` gives out from here on. */
const watchOpen = () => {
  const handles: fsPromises.FileHandle[] = [];
  jest.mocked(fsPromises.open).mockImplementation(async (...args: Parameters<typeof realOpen>) => {
    const handle = await realOpen(...args);
    handles.push(handle);
    return handle;
  });
  return handles;
};

describe('record locations of a stream', () => {
  it('counts bytes and reads each multi-byte record back from its range', async () => {
    const file = await fsPromises.readFile(join(dir, streamPath('revision')));
    const found = await indexed();
    let offset = 0;
    for (const { record, ...location } of found) {
      const line = file.subarray(location.offset, location.offset + location.length);
      expect(location).toEqual({ offset, length: line.length, lineDigest: createHash('sha256').update(line).digest('hex') });
      expect(await readRecordRange(dir, revisions, location)).toEqual(record);
      offset += location.length + 1;
    }
    expect(offset).toBe(file.length);
    expect(found.map(({ record }) => record.body)).toEqual(BODIES);

    const plain = [];
    for await (const record of readRecords(dir, revisions)) plain.push(record);
    expect(plain).toEqual(found.map(({ record }) => record));
  });

  it('refuses a cut, grown or changed stream and closes the file each time', async () => {
    const [first, second] = await indexed();
    const { record: _record, ...location } = first;
    const cases: [string, (bytes: Buffer) => Buffer, string][] = [
      ['cut', (bytes) => bytes.subarray(0, -3), 'import.bundle.size_mismatch'],
      ['grown', (bytes) => Buffer.concat([bytes, Buffer.from('x\n')]), 'import.bundle.size_mismatch'],
      ['changed', (bytes) => Buffer.from(bytes.toString('utf8').replace('日本', '日木'), 'utf8'), 'import.bundle.digest_mismatch'],
      ['joined', (bytes) => Buffer.from(bytes.map((byte, i) => (i === first.length ? 32 : byte))), 'import.bundle.noncanonical'],
    ];
    for (const [name, edit, code] of cases) {
      const copy = await edited(name, edit);
      const handles = watchOpen();
      await expect(readRecordRange(copy, revisions, location)).rejects.toMatchObject({ code });
      expect(handles.map((handle) => handle.fd)).toEqual([-1]);
    }
    const handles = watchOpen();
    await readRecordRange(dir, revisions, second);
    expect(handles.map((handle) => handle.fd)).toEqual([-1]);
  });

  it('refuses a line that is not a record of the stream, and a symbolic link', async () => {
    const line = Buffer.from('{"kind":"page"}');
    const copy = await edited('wrong-kind', () => Buffer.concat([line, Buffer.from('\n')]));
    const descriptor = { ...revisions, size: line.length + 1 };
    const location = { offset: 0, length: line.length, lineDigest: createHash('sha256').update(line).digest('hex') };
    await expect(readRecordRange(copy, descriptor, location)).rejects.toMatchObject({ code: 'import.bundle.invalid_schema' });

    const linked = await edited('linked', (bytes) => bytes);
    const file = join(linked, streamPath('revision'));
    await fsPromises.rm(file);
    await fsPromises.symlink(join(dir, streamPath('revision')), file);
    await expect(readRecordRange(linked, revisions, location)).rejects.toMatchObject({ code: 'import.bundle.layout' });
  });

  it('fails at the end of an indexed read the stream does not match', async () => {
    const copy = await edited('indexed', (bytes) => Buffer.from(bytes.toString('utf8').replace('日本', '日木'), 'utf8'));
    await expect(indexed(copy)).rejects.toMatchObject({ code: 'import.bundle.digest_mismatch' });
  });
});
