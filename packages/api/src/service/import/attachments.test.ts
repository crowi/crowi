import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { blobPath } from '@crowi/import-contract';
import type { StorageDriver } from '@crowi/plugin-api';
import mongoose, { Types } from 'mongoose';
import { type ImportAttachmentRepository, isValidAttachmentDisplayDerivative } from 'src/repository/import-attachment-repository';
import { createImportAttachmentRepository } from 'src/repository/mongoose/import-attachment-repository';
import type { PlannedAttachment } from 'src/service/import/attachments';
import { assertImportStep, type ImportAuthority } from 'src/service/import/authority';
import type { AttachmentPlan } from 'src/service/import/plan-types';
import { collectionOf } from 'src/test/authorization-fixtures';
import { captureWarnings } from 'src/test/capture-warnings';
import { EXECUTION_AT, type TestAttachmentSetup, TestImportRun, testAttachmentEntry, testBundle, writeTestBlob } from 'src/test/import-fixtures';
import { crowi } from 'src/test/setup';
import { createWideJpeg } from 'src/test/test-helpers';
import type { AttachmentDisplayDerivative } from 'src/util/image-display-derivative';

const registries = () => crowi.getPlugins() as unknown as { active: { storage: StorageDriver } };

const SECRET = 'bucket-s3cr3t-name';
const FILE_NAME = 'quarterly-salary-list';

type Hook = (stage: 'before' | 'after', key: string) => void;

/** Records every put with its bytes; `get` and `openRead` fail, as an import must never read storage back. */
class FakeStorage implements StorageDriver {
  readonly puts: { key: string; bytes: Buffer; contentType: string }[] = [];
  readonly objects = new Map<string, Buffer>();
  reads = 0;
  hook: Hook = () => {};
  returnedKey: (key: string) => string = (key) => key;
  onPut: (key: string) => void = () => {};

  async put(key: string, body: Buffer | Readable, meta: { contentType: string }): Promise<{ key: string }> {
    this.hook('before', key);
    const chunks: Buffer[] = [];
    if (Buffer.isBuffer(body)) chunks.push(body);
    else for await (const chunk of body) chunks.push(chunk as Buffer);
    const bytes = Buffer.concat(chunks);
    this.onPut(key);
    this.puts.push({ key, bytes, contentType: meta.contentType });
    this.objects.set(key, bytes);
    this.hook('after', key);
    return { key: this.returnedKey(key) };
  }

  async get(): Promise<Readable> {
    this.reads++;
    throw new Error('get is not available');
  }

  async openRead(): Promise<never> {
    this.reads++;
    throw new Error('openRead is not available');
  }

  async delete(): Promise<void> {
    throw new Error('delete is not expected');
  }
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

let original: StorageDriver;
let storage: FakeStorage;
let root: string;
let bundleDir: string;
let tmpDir: string;
let wideJpeg: Buffer;
let smallPng: Buffer;

beforeAll(async () => {
  original = registries().active.storage;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-attachment-test-'));
  wideJpeg = await createWideJpeg();
  smallPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=', 'base64');
});

beforeEach(() => {
  storage = new FakeStorage();
  registries().active.storage = storage;
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  bundleDir = path.join(dir, 'bundle');
  tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(bundleDir);
  fs.mkdirSync(tmpDir);
});

afterEach(async () => {
  jest.restoreAllMocks();
  registries().active.storage = original;
  await crowi.model('Attachment').deleteMany({});
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const blobFile = (digest: string): string => path.join(bundleDir, blobPath(digest));

const planned = (bytes: Buffer, overrides: Partial<AttachmentPlan> = {}): AttachmentPlan =>
  testAttachmentEntry(bytes, { fileName: `${FILE_NAME}.jpg`, originalName: `${FILE_NAME} original.jpg`, ...overrides });

const bundleOf = (entries: readonly { sha256: string; size: number }[], signal?: AbortSignal) => testBundle(bundleDir, entries, signal);

interface Fixture {
  run: TestImportRun;
  step: PlannedAttachment;
  entry: AttachmentPlan;
  bytes: Buffer;
}

function prepared(bytes: Buffer = wideJpeg, overrides: Partial<AttachmentPlan> = {}, setup: TestAttachmentSetup = {}): Fixture {
  writeTestBlob(bundleDir, bytes);
  const entry = planned(bytes, overrides);
  const run = new TestImportRun(crowi, undefined, { bundle: bundleOf([entry]), tmpDir, ...setup });
  return { run, step: run.attachment(entry), entry, bytes };
}

const rowsOf = (entry: AttachmentPlan) =>
  collectionOf('attachments')
    .find({ _id: new Types.ObjectId(entry.attachmentId) })
    .toArray();
const tmpLeft = () => fs.readdirSync(tmpDir);
const previewKey = (entry: AttachmentPlan) => `attachment/${entry.pageId}/derivatives/${entry.attachmentId}/display-v1.jpg`;
const applied = (entry: AttachmentPlan) => ({ kind: 'applied', targetId: entry.attachmentId });
const stopped = (entry: AttachmentPlan, kind: 'conflict' | 'recovery-required', code: string) => ({ kind, code, targetId: entry.attachmentId });

/** One row that matches the plan, only planned keys written, always with the same bytes, and nothing left staged. */
async function expectStoredOnce({ entry, bytes }: Fixture): Promise<void> {
  const rows = await rowsOf(entry);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ filePath: entry.blobKey, fileSize: bytes.length, fileName: entry.fileName });
  expect(await crowi.model('Attachment').countDocuments({})).toBe(1);
  for (const put of storage.puts) {
    expect([entry.blobKey, ...entry.derivativeKeys]).toContain(put.key);
    expect(put.bytes.equals(storage.objects.get(put.key) as Buffer)).toBe(true);
  }
  expect(storage.objects.get(entry.blobKey)?.equals(bytes)).toBe(true);
  expect([...storage.objects.keys()].sort()).toEqual([entry.blobKey, previewKey(entry)].sort());
  expect(storage.reads).toBe(0);
  expect(tmpLeft()).toEqual([]);
}

describe('attachment.store order and values (AC-8)', () => {
  it('puts the original, then the preview, then inserts the planned row and reads it back', async () => {
    const calls: string[] = [];
    const wrap = (inner: ImportAttachmentRepository): ImportAttachmentRepository => ({
      storeIdentity: inner.storeIdentity,
      read: async (ctx) => {
        calls.push('read');
        return inner.read(ctx);
      },
      putOriginal: (ctx, source) => inner.putOriginal(ctx, source),
      prepareDisplay: (ctx, source) => inner.prepareDisplay(ctx, source),
      insert: async (ctx, display) => {
        calls.push('insert');
        return inner.insert(ctx, display);
      },
    });
    const { run, step, entry } = prepared(wideJpeg, {}, { wrap });
    storage.onPut = (key) => calls.push(`put ${key}`);

    await expect(run.run(step)).resolves.toEqual(applied(entry));

    expect(calls).toEqual(['read', `put ${entry.blobKey}`, `put ${previewKey(entry)}`, 'insert', 'read']);
    expect(storage.puts.map((put) => put.contentType)).toEqual(['image/jpeg', 'image/jpeg']);
    const [row] = await rowsOf(entry);
    expect(row).toMatchObject({
      _id: new Types.ObjectId(entry.attachmentId),
      page: new Types.ObjectId(entry.pageId),
      creator: new Types.ObjectId(entry.authorId),
      filePath: entry.blobKey,
      fileName: entry.fileName,
      originalName: entry.originalName,
      fileFormat: 'image/jpeg',
      fileSize: wideJpeg.length,
      createdAt: new Date(entry.createdAt),
      derivatives: { display: { mode: 'resized', filePath: previewKey(entry), format: 'image/jpeg' } },
    });
    expect(row.artifact).toBeUndefined();
    expect(row.createdAt.toISOString()).not.toBe(EXECUTION_AT);
  });
});

describe('attachment.store stopped part way and run again (AC-9)', () => {
  type Point = 'original put' | 'preview put' | 'row insert' | 'read-back';
  type Side = 'before' | 'after';

  /** Stops the run once, just before or just after one operation of the step. */
  function stopOnce(point: Point, side: Side) {
    let armed = true;
    const stop = () => {
      if (!armed) return;
      armed = false;
      throw new Error(`${SECRET} stopped`);
    };
    const around = async <T>(active: boolean, operation: () => Promise<T>): Promise<T> => {
      if (active && side === 'before') stop();
      const result = await operation();
      if (active && side === 'after') stop();
      return result;
    };
    let reads = 0;
    const wrap = (inner: ImportAttachmentRepository): ImportAttachmentRepository => ({
      storeIdentity: inner.storeIdentity,
      read: (ctx) => around(point === 'read-back' && ++reads === 2, () => inner.read(ctx)),
      putOriginal: (ctx, source) => around(point === 'original put', () => inner.putOriginal(ctx, source)),
      // A preview put that fails does not stop the step, so the stop is taken around the whole preview call.
      prepareDisplay: (ctx, source) => around(point === 'preview put', () => inner.prepareDisplay(ctx, source)),
      insert: (ctx, display) => around(point === 'row insert', () => inner.insert(ctx, display)),
    });
    return { wrap, fired: () => !armed };
  }

  it.each<[Side, Point, number, number, 'applied' | 'already-applied']>([
    ['before', 'original put', 0, 0, 'applied'],
    ['after', 'original put', 1, 0, 'applied'],
    ['before', 'preview put', 1, 0, 'applied'],
    ['after', 'preview put', 2, 0, 'applied'],
    ['before', 'row insert', 2, 0, 'applied'],
    ['after', 'row insert', 2, 1, 'already-applied'],
    ['before', 'read-back', 2, 1, 'already-applied'],
    ['after', 'read-back', 2, 1, 'already-applied'],
  ])('%s the %s: the rerun ends with one row and the same bytes', async (side, point, putsBefore, rowsBefore, second) => {
    const warnings = captureWarnings();
    const fault = stopOnce(point, side);
    const fixture = prepared(wideJpeg, {}, { wrap: fault.wrap });
    const { run, step, entry } = fixture;

    const failed = await run.run(step);
    expect(failed).toEqual(stopped(entry, 'recovery-required', 'storage-error'));
    expect(fault.fired()).toBe(true);
    expect(warnings).toEqual([
      { message: 'import step stopped', data: { index: step.index, kind: 'attachment.store', code: 'storage-error', targetId: entry.attachmentId } },
    ]);
    const reported = JSON.stringify([failed, warnings]);
    for (const secret of [SECRET, FILE_NAME]) expect(reported).not.toContain(secret);
    expect(storage.puts).toHaveLength(putsBefore);
    expect(await rowsOf(entry)).toHaveLength(rowsBefore);
    expect(tmpLeft()).toEqual([]);
    const first = new Map(storage.objects);
    const [rowBefore] = await rowsOf(entry);

    await expect(run.run(step)).resolves.toEqual({ kind: second, targetId: entry.attachmentId });

    await expectStoredOnce(fixture);
    for (const [key, value] of first) expect(storage.objects.get(key)?.equals(value)).toBe(true);
    if (rowBefore) expect(await rowsOf(entry)).toEqual([rowBefore]);
    if (second === 'already-applied') expect(storage.puts).toHaveLength(putsBefore);
  });

  it.each<Side>(['before', 'after'])('a preview put that itself fails %s writing is recorded on the row and not retried', async (side) => {
    const fixture = prepared();
    const { run, step, entry } = fixture;
    storage.hook = (stage, key) => {
      if (stage === side && key === previewKey(entry)) throw new Error(`${SECRET} preview`);
    };

    await expect(run.execute(step)).resolves.toEqual(applied(entry));
    storage.hook = () => {};
    const puts = storage.puts.length;
    await expect(run.execute(step)).resolves.toEqual({ kind: 'already-applied', targetId: entry.attachmentId });

    const [row] = await rowsOf(entry);
    expect(row.derivatives.display).toMatchObject({ mode: 'failed', reason: 'storage-write-failed' });
    expect(await rowsOf(entry)).toHaveLength(1);
    expect(storage.puts).toHaveLength(puts);
    expect(storage.objects.get(entry.blobKey)?.equals(wideJpeg)).toBe(true);
    expect(tmpLeft()).toEqual([]);
  });

  it('reports a row already as planned without any storage I/O, whatever preview it records', async () => {
    const { run, step, entry } = prepared();
    await run.run(step);
    await collectionOf('attachments').updateOne({ _id: new Types.ObjectId(entry.attachmentId) }, { $unset: { derivatives: '' } });
    storage.puts.length = 0;

    for (const mode of ['apply', 'verify'] as const) {
      await expect(run.execute(step, mode)).resolves.toEqual({ kind: 'already-applied', targetId: entry.attachmentId });
    }
    expect(storage.puts).toEqual([]);
    expect(storage.reads).toBe(0);
  });

  const zeroByte = Buffer.alloc(0);
  const textEntry: Partial<AttachmentPlan> = { effectiveMime: 'text/plain', fileName: 'empty.txt', originalName: 'empty.txt' };

  async function expectChanged(fixture: Fixture, update: Record<string, unknown>): Promise<void> {
    const { run, step, entry } = fixture;
    const filter = { _id: new Types.ObjectId(entry.attachmentId) };
    await collectionOf('attachments').updateOne(filter, update);
    const before = await rowsOf(entry);
    storage.puts.length = 0;
    await expect(run.execute(step)).resolves.toEqual(stopped(entry, 'conflict', 'target-changed'));
    expect(await rowsOf(entry)).toEqual(before);
    expect(storage.puts).toEqual([]);
  }

  it.each<[string, Record<string, unknown>]>([
    ['page', { page: new Types.ObjectId() }],
    ['creator', { creator: new Types.ObjectId() }],
    ['filePath', { filePath: 'attachment/other/key' }],
    ['fileName', { fileName: 'other' }],
    ['originalName', { originalName: 'other' }],
    ['fileFormat', { fileFormat: 'image/png' }],
    ['fileSize', { fileSize: 1 }],
    ['createdAt', { createdAt: new Date('2020-02-03T04:05:06.008Z') }],
  ])('stops on a row whose %s differs', async (_field, change) => {
    const fixture = prepared();
    await fixture.run.run(fixture.step);
    await expectChanged(fixture, { $set: change });
  });

  it('judges the stored values of a zero-byte attachment without defaults or casts', async () => {
    const fixture = prepared(zeroByte, textEntry);
    const { run, step, entry } = fixture;
    await expect(run.run(step)).resolves.toEqual(applied(entry));
    const [row] = await rowsOf(entry);
    expect(row.fileSize).toBe(0);
    await expect(run.execute(step)).resolves.toEqual({ kind: 'already-applied', targetId: entry.attachmentId });

    const changes: Record<string, unknown>[] = [
      { $unset: { fileSize: '' } },
      { $unset: { page: '' } },
      { $unset: { creator: '' } },
      { $unset: { filePath: '' } },
      { $unset: { fileName: '' } },
      { $unset: { originalName: '' } },
      { $unset: { fileFormat: '' } },
      { $unset: { createdAt: '' } },
      { $set: { fileSize: '0' } },
      { $set: { fileSize: null } },
      { $set: { fileSize: -1 } },
      { $set: { fileSize: 0.5 } },
      { $set: { page: entry.pageId } },
      { $set: { creator: entry.authorId } },
      { $set: { createdAt: entry.createdAt } },
    ];
    for (const change of changes) {
      await collectionOf('attachments').replaceOne({ _id: row._id }, row);
      await expectChanged(fixture, change);
    }
  });

  it('reports a missing row of a finished step as a conflict and of an unfinished verify as recovery', async () => {
    const { run, step, entry } = prepared();
    await expect(run.execute(step, 'verify')).resolves.toEqual(stopped(entry, 'recovery-required', 'target-missing'));
    run.verifyOnly = true;
    await expect(run.execute(step)).resolves.toEqual(stopped(entry, 'recovery-required', 'target-missing'));
    run.completedSteps = 1;
    for (const mode of ['apply', 'verify'] as const) {
      await expect(run.execute(step, mode)).resolves.toEqual(stopped(entry, 'conflict', 'target-missing'));
    }
    expect(storage.puts).toEqual([]);
    expect(await rowsOf(entry)).toEqual([]);
  });

  it.each<[string, 'recovery-required' | 'conflict', string]>([
    ['missing', 'recovery-required', 'target-missing'],
    ['invalid', 'conflict', 'target-changed'],
  ])('judges a read-back that finds the row %s', async (kind, stop, code) => {
    let reads = 0;
    const wrap = (inner: ImportAttachmentRepository): ImportAttachmentRepository => ({
      ...inner,
      read: async (ctx) => (++reads === 2 ? { kind: kind as 'missing' | 'invalid' } : inner.read(ctx)),
    });
    const { run, step, entry } = prepared(wideJpeg, {}, { wrap });

    await expect(run.execute(step)).resolves.toEqual(stopped(entry, stop, code));
    expect(tmpLeft()).toEqual([]);
  });
});

describe('attachment.store authority and plan values (AC-6)', () => {
  const expectNoWrites = async (entry: AttachmentPlan) => {
    expect(storage.puts).toEqual([]);
    expect(await rowsOf(entry)).toEqual([]);
    expect(tmpLeft()).toEqual([]);
  };

  it('refuses a forged authority, a replaced entry and a step ahead of the claim', async () => {
    const { run, step, entry } = prepared();
    const refused = stopped(entry, 'conflict', 'authority-invalid');
    await expect(run.execute(step, 'apply', {} as ImportAuthority)).resolves.toEqual(refused);
    await expect(run.execute({ ...step, attachment: { ...entry, fileName: 'replaced' } })).resolves.toEqual(refused);
    const ahead = run.attachment(planned(wideJpeg));
    await expect(run.execute(ahead)).resolves.toEqual(stopped(ahead.attachment, 'conflict', 'authority-invalid'));
    await expectNoWrites(entry);
    await expectNoWrites(ahead.attachment);
  });

  it('refuses a plan whose keys belong to another attachment before reading anything', async () => {
    const other = planned(wideJpeg);
    let reads = 0;
    const wrap = (inner: ImportAttachmentRepository): ImportAttachmentRepository => ({
      ...inner,
      read: (ctx) => {
        reads++;
        return inner.read(ctx);
      },
    });
    for (const override of [{ blobKey: other.blobKey }, { derivativeKeys: other.derivativeKeys }]) {
      const { run, step, entry } = prepared(wideJpeg, override, { wrap });
      for (const mode of ['apply', 'verify'] as const) {
        await expect(run.execute(step, mode)).resolves.toEqual(stopped(entry, 'conflict', 'plan-value-invalid'));
      }
      await expectNoWrites(entry);
    }
    expect(reads).toBe(0);
    expect(storage.reads).toBe(0);
  });

  it('refuses a preview record that names anything but the planned keys, at the adapter itself', async () => {
    const { run, step, entry } = prepared();
    const context = await assertImportStep(run.open(), step, 'apply');
    const repository = createImportAttachmentRepository(crowi, run.repository.storeIdentity);
    const base = { recipeVersion: 1, generatedAt: new Date() } as const;
    const other = planned(wideJpeg);
    const resized = (filePath?: string, format?: string): AttachmentDisplayDerivative => ({ ...base, mode: 'resized', filePath, format });
    const bad: AttachmentDisplayDerivative[] = [
      resized(`attachment/${other.pageId}/derivatives/${entry.attachmentId}/display-v1.jpg`, 'image/jpeg'),
      resized(`attachment/${entry.pageId}/derivatives/${other.attachmentId}/display-v1.jpg`, 'image/jpeg'),
      resized(previewKey(entry), 'image/png'),
      resized(undefined, 'image/jpeg'),
      resized(previewKey(entry), undefined),
      { ...base, mode: 'passthrough', filePath: previewKey(entry) },
      { ...base, mode: 'failed', format: 'image/jpeg' },
      { ...base, mode: 'unknown' as 'failed' },
    ];
    for (const display of bad) {
      await expect(repository.insert(context, display)).rejects.toMatchObject({ code: 'plan-value-invalid' });
    }
    await expectNoWrites(entry);
    expect(storage.reads).toBe(0);
    expect(isValidAttachmentDisplayDerivative(entry, resized(previewKey(entry), 'image/jpeg'))).toBe(true);
  });

  it('turns a preview the adapter refuses into a plan value conflict', async () => {
    const wrap = (inner: ImportAttachmentRepository): ImportAttachmentRepository => ({
      ...inner,
      prepareDisplay: async () => ({ recipeVersion: 1, mode: 'passthrough', filePath: 'user/elsewhere', generatedAt: new Date() }),
    });
    const { run, step, entry } = prepared(wideJpeg, {}, { wrap });
    await expect(run.execute(step)).resolves.toEqual(stopped(entry, 'conflict', 'plan-value-invalid'));
    expect(await rowsOf(entry)).toEqual([]);
    expect(tmpLeft()).toEqual([]);
  });

  it('refuses a context of another store or kind, and every write of a verify', async () => {
    const { run, step, entry } = prepared();
    const foreign = createImportAttachmentRepository(crowi, {});
    const context = await assertImportStep(run.open(), step, 'apply');
    await expect(foreign.read(context)).rejects.toMatchObject({ code: 'authority-invalid' });
    await expect(foreign.putOriginal(context, blobFile(entry.sha256))).rejects.toMatchObject({ code: 'authority-invalid' });

    const person = new TestImportRun(crowi);
    const personStep = person.person();
    const personContext = await assertImportStep(person.open(), personStep, 'apply');
    const repository = createImportAttachmentRepository(crowi, run.repository.storeIdentity);
    await expect(repository.read(personContext)).rejects.toMatchObject({ code: 'authority-invalid' });

    const verifying = await assertImportStep(run.open(), step, 'verify');
    const own = createImportAttachmentRepository(crowi, run.repository.storeIdentity);
    await expect(own.putOriginal(verifying, blobFile(entry.sha256))).rejects.toMatchObject({ code: 'authority-invalid' });
    await expect(own.prepareDisplay(verifying, blobFile(entry.sha256))).rejects.toMatchObject({ code: 'authority-invalid' });
    await expect(own.insert(verifying, { recipeVersion: 1, mode: 'failed', generatedAt: new Date() })).rejects.toMatchObject({ code: 'authority-invalid' });
    await expectNoWrites(entry);
  });
});

describe('attachment.store source bytes (AC-7)', () => {
  const big = Buffer.alloc(1024 * 1024, 7);

  async function expectRefused(fixture: Fixture, kind: 'conflict' | 'recovery-required', code: string): Promise<void> {
    await expect(fixture.run.execute(fixture.step)).resolves.toEqual(stopped(fixture.entry, kind, code));
    expect(storage.puts).toEqual([]);
    expect(await rowsOf(fixture.entry)).toEqual([]);
    expect(tmpLeft()).toEqual([]);
  }

  it.each<[string, (entry: AttachmentPlan) => void]>([
    ['bytes of another hash', (entry) => fs.writeFileSync(blobFile(entry.sha256), Buffer.alloc(entry.size, 1))],
    ['a longer file', (entry) => fs.appendFileSync(blobFile(entry.sha256), 'x')],
    ['a shorter file', (entry) => fs.truncateSync(blobFile(entry.sha256), entry.size - 1)],
    ['a missing blob', (entry) => fs.rmSync(blobFile(entry.sha256))],
    [
      'a symlink',
      (entry) => {
        const target = `${blobFile(entry.sha256)}.real`;
        fs.renameSync(blobFile(entry.sha256), target);
        fs.symlinkSync(target, blobFile(entry.sha256));
      },
    ],
    [
      'a directory',
      (entry) => {
        fs.rmSync(blobFile(entry.sha256));
        fs.mkdirSync(blobFile(entry.sha256));
      },
    ],
  ])('stops on %s', async (_name, damage) => {
    const fixture = prepared();
    damage(fixture.entry);
    await expectRefused(fixture, 'conflict', 'bundle-damaged');
  });

  it('stops on a digest the manifest does not list, or lists with another size', async () => {
    const unlisted = prepared(wideJpeg, {}, { bundle: bundleOf([]) });
    await expectRefused(unlisted, 'conflict', 'bundle-damaged');
    const resized = prepared(wideJpeg, {}, { bundle: bundleOf([{ sha256: sha256(wideJpeg), size: wideJpeg.length + 1 }]) });
    await expectRefused(resized, 'conflict', 'bundle-damaged');
  });

  it('stops when the bundle signal aborts during the copy', async () => {
    const controller = new AbortController();
    const fixture = prepared(big, {}, { bundle: bundleOf([{ sha256: sha256(big), size: big.length }], controller.signal) });
    const hashPrototype = Object.getPrototypeOf(createHash('sha256')) as { update: (data: unknown) => unknown };
    const update = hashPrototype.update;
    let aborted = false;
    jest.spyOn(hashPrototype, 'update').mockImplementation(function (this: unknown, data: unknown) {
      if (Buffer.isBuffer(data) && data[0] === 7) {
        aborted = true;
        controller.abort();
      }
      return update.call(this, data);
    });

    await expectRefused(fixture, 'recovery-required', 'storage-error');
    expect(aborted).toBe(true);
  });

  it.each<[string, TestAttachmentSetup, Partial<AttachmentPlan>]>([
    ['over the size limit', { upload: { maxBytes: 10, allowedMime: ['image/jpeg'] } }, {}],
    ['of a type this target does not allow', { upload: { maxBytes: 1 << 30, allowedMime: ['image/png'] } }, {}],
    ['of a type no upload allows', { upload: { maxBytes: 1 << 30, allowedMime: ['application/x-msdownload'] } }, { effectiveMime: 'application/x-msdownload' }],
  ])('refuses an attachment %s', async (_name, setup, override) => {
    await expectRefused(prepared(wideJpeg, override, setup), 'conflict', 'plan-value-invalid');
  });

  it('creates the tmp directory and leaves nothing in it', async () => {
    tmpDir = path.join(tmpDir, 'not', 'yet');
    const fixture = prepared();
    await expect(fixture.run.run(fixture.step)).resolves.toEqual(applied(fixture.entry));
    await expectStoredOnce(fixture);
  });
});

describe('attachment.store preview (AC-10)', () => {
  it.each<[string, () => Buffer, string, Record<string, unknown>]>([
    ['passthrough', () => smallPng, 'image/png', { mode: 'passthrough', reason: 'within-target-width' }],
    [
      'unsupported',
      () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
      'image/svg+xml',
      { mode: 'unsupported', reason: 'svg' },
    ],
  ])('stores the original and the row when the preview is %s', async (_name, bytes, effectiveMime, display) => {
    const { run, step, entry } = prepared(bytes(), { effectiveMime });
    await expect(run.run(step)).resolves.toEqual(applied(entry));
    const [row] = await rowsOf(entry);
    expect(row.derivatives.display).toMatchObject(display);
    expect([...storage.objects.keys()]).toEqual([entry.blobKey]);
  });

  it('records an unexpected preview failure and still stores the row', async () => {
    const { run, step, entry } = prepared();
    const derivative = await import('src/util/image-display-derivative');
    jest.spyOn(derivative, 'generateAndStoreDisplayDerivative').mockRejectedValue(new Error(`${SECRET} decoder`));
    await expect(run.run(step)).resolves.toEqual(applied(entry));
    const [row] = await rowsOf(entry);
    expect(row.derivatives.display).toMatchObject({ mode: 'failed', reason: 'unknown-error' });
  });
});

describe('attachment.store failures and write scope (AC-13)', () => {
  const countAll = async (): Promise<Record<string, number>> => {
    const collections = await (mongoose.connection.db as NonNullable<typeof mongoose.connection.db>).listCollections().toArray();
    const counts = await Promise.all(collections.map(async ({ name }) => [name, await collectionOf(name).countDocuments({})] as const));
    return Object.fromEntries(counts.filter(([name, count]) => name !== 'attachments' && count > 0).sort(([a], [b]) => a.localeCompare(b)));
  };

  it.each<[string, (entry: AttachmentPlan) => void]>([
    [
      'the original put fails',
      (entry) => {
        storage.hook = (_stage, key) => {
          if (key === entry.blobKey) throw new Error(`${SECRET}: cannot write ${entry.fileName}`);
        };
      },
    ],
    [
      'storage returns another key for the original',
      () => {
        storage.returnedKey = () => `${SECRET}/elsewhere`;
      },
    ],
  ])('reports only codes and ids when %s', async (_name, breakStorage) => {
    const warnings = captureWarnings();
    const { run, step, entry } = prepared();
    breakStorage(entry);

    const result = await run.execute(step);

    expect(result).toEqual(stopped(entry, 'recovery-required', 'storage-error'));
    expect(warnings).toEqual([
      { message: 'import step stopped', data: { index: 0, kind: 'attachment.store', code: 'storage-error', targetId: entry.attachmentId } },
    ]);
    const reported = JSON.stringify([result, warnings]);
    for (const secret of [SECRET, FILE_NAME, 'cannot write', tmpDir, bundleDir]) expect(reported).not.toContain(secret);
    for (const put of storage.puts) expect([entry.blobKey, ...entry.derivativeKeys]).toContain(put.key);
    expect(await rowsOf(entry)).toEqual([]);
    expect(tmpLeft()).toEqual([]);
  });

  it('logs only codes and ids for a damaged bundle', async () => {
    const warnings = captureWarnings();
    const { run, step, entry } = prepared();
    fs.rmSync(blobFile(entry.sha256));
    const result = await run.execute(step);
    expect(warnings).toEqual([
      { message: 'import step stopped', data: { index: 0, kind: 'attachment.store', code: 'bundle-damaged', targetId: entry.attachmentId } },
    ]);
    const reported = JSON.stringify([result, warnings]);
    for (const secret of [FILE_NAME, bundleDir, 'ENOENT']) expect(reported).not.toContain(secret);
  });

  it('never reads storage back and adds rows to the attachment collection only', async () => {
    const fixture = prepared();
    const before = await countAll();

    await expect(fixture.run.run(fixture.step)).resolves.toEqual(applied(fixture.entry));

    expect(await countAll()).toEqual(before);
    await expectStoredOnce(fixture);
  });
});
