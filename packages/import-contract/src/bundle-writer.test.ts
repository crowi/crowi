import { existsSync } from 'node:fs';
import { open, readdir, readFile, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as bundleFiles from './bundle-files';
import { readManifest, readRecords, verifyBundleFiles } from './bundle-files';
import { BundleWriter, ManifestBudget } from './bundle-writer';
import { canonicalJson, type JsonValue } from './canonical-json';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';
import { blobPath, STREAM_KINDS, streamPath } from './source-ref';
import {
  accept,
  attachment,
  checkpoint,
  chunks,
  completion,
  input,
  link,
  page,
  person,
  revision,
  sealSample,
  sha,
  source,
  temporaryDirectories,
} from './test-fixtures';

const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises');
const fs: typeof import('node:fs') = require('node:fs');

const temporary = temporaryDirectories();
const code = (expected: string) => expect.objectContaining({ code: expected });
const newDir = async () => join(await temporary(), 'bundle');

type FileHandlePrototype = { write: (...args: unknown[]) => Promise<{ bytesWritten: number }>; sync: () => Promise<void> };
let handlePrototype: FileHandlePrototype;

beforeAll(async () => {
  const handle = await open(join(tmpdir(), `import-contract-proto-${process.pid}`), 'w');
  handlePrototype = Object.getPrototypeOf(handle);
  await handle.close();
});

afterEach(() => jest.restoreAllMocks());

/** A promise that stays pending until released, with a signal for when it was reached. */
function gate() {
  let release!: () => void;
  let enter!: () => void;
  const released = new Promise<void>((done) => (release = done));
  const reached = new Promise<void>((done) => (enter = done));
  return { release, reached, wait: () => (enter(), released) };
}

const published = (dir: string) => existsSync(join(dir, 'manifest.json'));

async function withWork(dir: string, signal?: AbortSignal) {
  const writer = await BundleWriter.open(dir, input(), { signal });
  await writer.record(page());
  await writer.record(revision());
  await writer.checkpoint(checkpoint());
  return writer;
}

describe('writing and sealing', () => {
  it('writes every stream, shares duplicate blobs and publishes the bytes the validator saw', async () => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    const first = await writer.blob(chunks('same', ' bytes'));
    const second = await writer.blob(chunks('same bytes'));
    expect(second).toEqual(first);
    await writer.record(attachment(first, 'a.png', 'a'));
    await writer.record(attachment(second, 'B.PNG', 'b'));
    await writer.checkpoint(checkpoint());
    let seen: { digest: string; manifest: unknown; frozen: boolean } | undefined;
    const sealed = await writer.seal(completion(), async ({ manifest, bundleDigest }) => {
      seen = { digest: bundleDigest, manifest, frozen: Object.isFrozen(manifest.extraction) };
    });
    const read = await readManifest(dir);
    expect(seen?.frozen).toBe(true);
    expect(seen?.digest).toBe(sha(await readFile(join(dir, 'manifest.json'))));
    expect(read.bundleDigest).toBe(seen?.digest);
    expect(sealed.bundleDigest).toBe(seen?.digest);
    expect(read.manifest).toEqual(seen?.manifest);
    expect(read.manifest.blobs).toEqual([first]);
    expect(read.manifest.extraction.acknowledgedCheckpoints).toBe(1);
    expect(existsSync(join(dir, '.preparing'))).toBe(false);
    const names: string[] = [];
    for await (const record of readRecords(dir, read.manifest.streams[6] as never)) names.push((record as { filename: string }).filename);
    expect(names).toEqual(['a.png', 'B.PNG']);
  });

  it('seals a bundle with a record in every stream', async () => {
    const dir = await newDir();
    const { manifest } = await sealSample(dir);
    expect(manifest.streams.map((s) => s.count)).toEqual(STREAM_KINDS.map(() => 1));
    await expect(verifyBundleFiles(dir, manifest, { preparing: false })).resolves.toBeUndefined();
  });

  it('refuses an attachment whose blob was not saved and stays failed', async () => {
    const writer = await BundleWriter.open(await newDir(), input());
    await expect(writer.record(attachment({ sha256: sha('nothing'), size: 7 }))).rejects.toEqual(code('import.bundle.state'));
    await expect(writer.record(person())).rejects.toEqual(code('import.bundle.state'));
    await expect(writer.seal(completion(), accept)).rejects.toEqual(code('import.bundle.state'));
  });

  it.each([
    ['revision order', [revision('p1', 1)], 'import.revision.order'],
    ['link order', [revision(), link('p1-0', 4, 6), link('p1-0', 0, 2)], 'import.link.order'],
  ])('refuses a record out of %s and stays failed', async (_name, records, expected) => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    let failure: unknown;
    for (const record of records) await writer.record(record).catch((error) => (failure = error));
    expect(failure).toEqual(code(expected));
    await expect(writer.record(person())).rejects.toEqual(code('import.bundle.state'));
    expect(published(dir)).toBe(false);
  });

  it.each<[string, unknown[], object]>([
    [
      'a too-large evidence array',
      new Array(IMPORT_LIMITS.jsonNodes + 1).fill(1),
      { code: 'import.bound.exceeded', context: { limit: IMPORT_LIMITS.jsonNodes } },
    ],
    ['many type errors', new Array(1000).fill(1), { code: 'import.bundle.invalid_schema', context: { field: 'historyAccessEvidence' } }],
  ])('refuses a record with %s with a single safe error', async (_name, historyAccessEvidence, expected) => {
    const writer = await BundleWriter.open(await newDir(), input());
    await expect(writer.record({ ...page(), historyAccessEvidence } as never)).rejects.toEqual(expect.objectContaining(expected));
  });

  it('reports a cancel during open as aborted without publishing', async () => {
    const original = handlePrototype.sync;
    const controller = new AbortController();
    jest.spyOn(handlePrototype, 'sync').mockImplementation(function (this: unknown) {
      controller.abort();
      return original.call(this);
    });
    const dir = await newDir();
    await expect(BundleWriter.open(dir, input(), { signal: controller.signal })).rejects.toEqual(code('import.bundle.aborted'));
    expect(published(dir)).toBe(false);
  });

  it('completes short writes', async () => {
    const original = handlePrototype.write;
    jest.spyOn(handlePrototype, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const [buffer, offset, length, position] = args as [Uint8Array, number, number, null];
      return original.call(this, buffer, offset, Math.min(length, 7), position);
    });
    const dir = await newDir();
    const { manifest } = await sealSample(dir);
    jest.restoreAllMocks();
    await expect(verifyBundleFiles(dir, manifest, { preparing: false })).resolves.toBeUndefined();
  });

  it.each<[string, () => Promise<void>, string]>([
    ['an unknown exception', async () => Promise.reject(new Error('body text leaked')), 'import.bundle.incomplete'],
    ['its own bundle error', async () => Promise.reject(new ImportBundleError('import.ref.invalid')), 'import.ref.invalid'],
  ])('does not publish when the validator throws %s', async (_name, validator, expected) => {
    const dir = await newDir();
    const writer = await withWork(dir);
    const error = await writer.seal(completion(), validator).catch((e) => e);
    expect(error).toEqual(code(expected));
    expect(String(error.stack)).not.toContain('body text');
    expect(published(dir)).toBe(false);
  });

  it('refuses an incomplete completion', async () => {
    const dir = await newDir();
    const writer = await withWork(dir);
    await expect(writer.seal(completion({ zeroWork: true }), accept)).rejects.toEqual(code('import.bundle.incomplete'));
    expect(published(dir)).toBe(false);
  });

  it('leaves the bundle unsealed when closing a stream fails', async () => {
    const openFile = fsPromises.open;
    let failing = false;
    jest.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      const close = handle.close;
      handle.close = async () => {
        await close.call(handle);
        if (failing) throw new Error('disk');
      };
      return handle;
    });
    const dir = await newDir();
    const writer = await withWork(dir);
    failing = true;
    await expect(writer.seal(completion(), accept)).rejects.toEqual(code('import.bundle.io'));
    expect(published(dir)).toBe(false);
  });

  it.each<[string, () => void]>([
    ['a stream sync', () => jest.spyOn(handlePrototype, 'sync').mockRejectedValue(new Error('disk'))],
    ['the rename to manifest.tmp', () => jest.spyOn(fsPromises, 'rename').mockRejectedValue(new Error('disk'))],
    [
      'the publishing rename',
      () =>
        jest.spyOn(fs, 'renameSync').mockImplementation(() => {
          throw new Error('disk');
        }),
    ],
  ])('leaves the bundle unsealed when %s fails', async (_name, inject) => {
    const dir = await newDir();
    const writer = await withWork(dir);
    inject();
    await expect(writer.seal(completion(), accept)).rejects.toEqual(code('import.bundle.io'));
    expect(published(dir)).toBe(false);
  });
});

describe('checkpoints and resume', () => {
  async function interrupted() {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    await writer.record(page());
    await writer.record(revision('p1', 0, false));
    await writer.record(link('p1-0', 0, 5, 'hello'));
    const descriptor = await writer.blob(chunks('kept'));
    await writer.record(attachment(descriptor));
    const ack = await writer.checkpoint(checkpoint(100));
    await writer.record(revision('p1', 1, true));
    const tail = await writer.blob(chunks('discarded'));
    await writer.abort();
    await writeFile(join(dir, '.preparing', 'blob.tmp'), 'partial', { mode: 0o600 });
    return { dir, ack, descriptor, tail };
  }

  it('acknowledges the counts only after the barrier', async () => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    await writer.record(person());
    const events: string[] = [];
    const sync = handlePrototype.sync;
    const rename = fsPromises.rename;
    jest.spyOn(handlePrototype, 'sync').mockImplementation(async function (this: unknown) {
      events.push('sync');
      await sync.call(this);
    });
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      events.push('rename');
      await rename(from, to);
    });
    const ack = await writer.checkpoint(checkpoint());
    events.push('ack');
    expect(ack).toMatchObject({ acknowledgedCheckpoints: 1, counts: { person: 1, page: 0 } });
    const renamed = events.indexOf('rename');
    expect(events.slice(0, renamed).filter((e) => e === 'sync').length).toBeGreaterThanOrEqual(STREAM_KINDS.length);
    expect(events.slice(renamed + 1, -1)).toContain('sync');
    expect(events.at(-1)).toBe('ack');
    await writer.abort();
  });

  it('returns to the last checkpoint, removing what came after it, and continues to a seal', async () => {
    const { dir, ack, descriptor, tail } = await interrupted();
    const writer = await BundleWriter.open(dir, input({ startedAt: '2026-05-05T00:00:00.000Z' }), { resume: true });
    expect(writer.resumedCheckpoint).toEqual(checkpoint(100));
    expect(existsSync(join(dir, blobPath(descriptor.sha256)))).toBe(true);
    expect(existsSync(join(dir, blobPath(tail.sha256)))).toBe(false);
    expect(await readdir(join(dir, '.preparing'))).toEqual(['checkpoint.json']);
    // The restored order state continues the open page group.
    await writer.record(link('p1-0', 6, 11, 'world'));
    await writer.record(revision('p1', 1, true));
    const next = await writer.checkpoint(checkpoint(200));
    expect(next.acknowledgedCheckpoints).toBe(ack.acknowledgedCheckpoints + 1);
    expect(next.counts).toMatchObject({ revision: 2, link: 2, attachment: 1 });
    const sealed = await writer.seal(completion(), accept);
    expect(sealed.manifest.extraction.startedAt).toBe('2026-01-01T00:00:00.000Z');
    await expect(verifyBundleFiles(dir, sealed.manifest, { preparing: false })).resolves.toBeUndefined();
  });

  it('takes the checkpoint on disk even when its acknowledgement never arrived', async () => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    await writer.checkpoint(checkpoint(1));
    await writer.record(person());
    const sync = handlePrototype.sync;
    let replaced = false;
    const rename = fsPromises.rename;
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      replaced = true;
    });
    jest.spyOn(handlePrototype, 'sync').mockImplementation(async function (this: unknown) {
      if (replaced) throw new Error('lost');
      await sync.call(this);
    });
    await expect(writer.checkpoint(checkpoint(2))).rejects.toEqual(code('import.bundle.io'));
    jest.restoreAllMocks();
    const resumed = await BundleWriter.open(dir, input(), { resume: true });
    expect(resumed.resumedCheckpoint).toEqual(checkpoint(2));
    await resumed.abort();
  });

  it('keeps the previous checkpoint when the replacement fails', async () => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input());
    await writer.checkpoint(checkpoint(1));
    await writer.record(person());
    jest.spyOn(fsPromises, 'rename').mockRejectedValue(new Error('disk'));
    await expect(writer.checkpoint(checkpoint(2))).rejects.toEqual(code('import.bundle.io'));
    jest.restoreAllMocks();
    const resumed = await BundleWriter.open(dir, input(), { resume: true });
    expect(resumed.resumedCheckpoint).toEqual(checkpoint(1));
    expect(await readFile(join(dir, streamPath('person')), 'utf8')).toBe('');
    await resumed.abort();
  });

  it.each([
    ['another selection', { selection: { all: false } }],
    ['another adapter version', { source: { ...source, adapter: { ...source.adapter, version: '2' } } }],
    ['another dataset', { source: { ...source, dataset: 'other' } }],
    ['other extensions', { extensions: { 'a.b': 1 } }],
  ])('refuses to resume %s', async (_name, difference) => {
    const { dir } = await interrupted();
    await expect(BundleWriter.open(dir, input(difference), { resume: true })).rejects.toEqual(code('import.checkpoint.mismatch'));
  });

  it('refuses to resume without checkpoint support, another contract version or a checkpoint', async () => {
    const { dir } = await interrupted();
    await expect(BundleWriter.open(dir, input({ checkpointSupport: 'none' }), { resume: true })).rejects.toEqual(code('import.checkpoint.unsupported'));
    const wrong = input({ source: { ...source, contractVersion: '2.0' as '1.0' } });
    await expect(BundleWriter.open(dir, wrong, { resume: true })).rejects.toEqual(code('import.bundle.invalid_schema'));
    const fresh = await newDir();
    await (await BundleWriter.open(fresh, input())).abort();
    await expect(BundleWriter.open(fresh, input(), { resume: true })).rejects.toEqual(code('import.checkpoint.invalid'));
    await expect(BundleWriter.open(fresh, input())).rejects.toEqual(code('import.bundle.layout'));
  });

  it('refuses a damaged checkpoint without truncating or returning anything', async () => {
    const { dir, tail } = await interrupted();
    const path = join(dir, '.preparing', 'checkpoint.json');
    const text = await readFile(path, 'utf8');
    expect(text).toContain('"cursor":100');
    await writeFile(path, text.replace('"cursor":100', '"cursor":200'));
    const before = await readFile(join(dir, streamPath('revision')));
    await expect(BundleWriter.open(dir, input(), { resume: true })).rejects.toEqual(code('import.checkpoint.invalid'));
    expect(await readFile(join(dir, streamPath('revision')))).toEqual(before);
    expect(existsSync(join(dir, blobPath(tail.sha256)))).toBe(true);
  });

  it('refuses a prefix that no longer matches, before removing anything', async () => {
    const { dir, tail } = await interrupted();
    const path = join(dir, streamPath('page'));
    await writeFile(path, (await readFile(path, 'utf8')).replace('"p1"', '"p2"'));
    await expect(BundleWriter.open(dir, input(), { resume: true })).rejects.toEqual(code('import.checkpoint.invalid'));
    expect(existsSync(join(dir, blobPath(tail.sha256)))).toBe(true);
  });

  it('refuses a checkpoint file above its limit', async () => {
    const { dir } = await interrupted();
    await truncate(join(dir, '.preparing', 'checkpoint.json'), IMPORT_LIMITS.checkpointFileBytes + 1);
    await expect(BundleWriter.open(dir, input(), { resume: true })).rejects.toEqual(code('import.checkpoint.invalid'));
  });

  async function stoppedBeforePublishing() {
    const dir = await newDir();
    const writer = await withWork(dir);
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk');
    });
    await expect(writer.seal(completion(), accept)).rejects.toEqual(code('import.bundle.io'));
    jest.restoreAllMocks();
    // The working files, checkpoint included, are already gone.
    expect(existsSync(join(dir, '.preparing'))).toBe(false);
    expect(existsSync(join(dir, 'manifest.tmp'))).toBe(true);
    return dir;
  }

  it('publishes with recoverSeal after a stop between manifest.tmp and the rename', async () => {
    const dir = await stoppedBeforePublishing();
    await expect(BundleWriter.open(dir, input(), { resume: true })).rejects.toEqual(code('import.checkpoint.unsupported'));
    let digest = '';
    const sealed = await BundleWriter.recoverSeal(dir, async (candidate) => {
      digest = candidate.bundleDigest;
    });
    expect(sealed.bundleDigest).toBe(digest);
    expect((await readManifest(dir)).bundleDigest).toBe(digest);
    await expect(BundleWriter.recoverSeal(dir, accept)).rejects.toEqual(code('import.bundle.state'));
  });

  it('stays unsealed when recoverSeal fails its checks again', async () => {
    const dir = await stoppedBeforePublishing();
    await expect(
      BundleWriter.recoverSeal(dir, async () => {
        throw new Error('still wrong');
      }),
    ).rejects.toEqual(code('import.bundle.incomplete'));
    await expect(BundleWriter.recoverSeal(dir, accept, AbortSignal.abort())).rejects.toEqual(code('import.bundle.aborted'));
    expect(published(dir)).toBe(false);
  });
});

describe('cancel, concurrency and errors', () => {
  type Cancel = (writer: BundleWriter, controller: AbortController) => Promise<unknown>;
  const cancellations: [string, Cancel, string][] = [
    ['abort()', (writer) => writer.abort(), 'import.bundle.aborted'],
    ['the signal', async (_writer, controller) => controller.abort(), 'import.bundle.aborted'],
    ['an overlapping record', (writer) => writer.record(person()).catch(() => {}), 'import.bundle.state'],
  ];

  describe.each(cancellations)('%s', (_name, cancel, expected) => {
    async function cancelDuring(arrange: (held: ReturnType<typeof gate>) => void, validator = accept) {
      const dir = await newDir();
      const controller = new AbortController();
      const writer = await withWork(dir, controller.signal);
      const held = gate();
      arrange(held);
      const sealing = writer.seal(completion(), validator === accept ? accept : validator);
      const outcome = expect(sealing).rejects.toEqual(code(expected));
      await held.reached;
      const cancelled = cancel(writer, controller);
      held.release();
      await outcome;
      await cancelled;
      expect(published(dir)).toBe(false);
      await writer.abort();
      await writer.abort();
    }

    it('during the physical check', async () => {
      await cancelDuring((held) => {
        const original = bundleFiles.verifyBundleFiles;
        jest.spyOn(bundleFiles, 'verifyBundleFiles').mockImplementation(async (dir, manifest) => {
          await held.wait();
          await original(dir, manifest, { preparing: true });
        });
      });
    });

    it('during the candidate validator, even if it then resolves', async () => {
      const held = gate();
      const dir = await newDir();
      const controller = new AbortController();
      const writer = await withWork(dir, controller.signal);
      const outcome = expect(writer.seal(completion(), () => held.wait())).rejects.toEqual(code(expected));
      await held.reached;
      const cancelled = cancel(writer, controller);
      held.release();
      await outcome;
      await cancelled;
      expect(published(dir)).toBe(false);
    });

    it('just before publishing', async () => {
      await cancelDuring((held) => {
        const rmdir = fsPromises.rmdir;
        jest.spyOn(fsPromises, 'rmdir').mockImplementation(async (path) => {
          await held.wait();
          await rmdir(path);
        });
      });
    });
  });

  it('stays sealed when cancelled after the publishing rename', async () => {
    const dir = await newDir();
    const controller = new AbortController();
    const writer = await withWork(dir, controller.signal);
    const held = gate();
    const sync = handlePrototype.sync;
    const renameSync = fs.renameSync;
    let renamed = false;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      renamed = true;
    });
    jest.spyOn(handlePrototype, 'sync').mockImplementation(async function (this: unknown) {
      if (renamed) await held.wait();
      await sync.call(this);
    });
    const sealing = writer.seal(completion(), accept);
    await held.reached;
    controller.abort();
    const aborting = writer.abort();
    await expect(writer.record(person())).rejects.toEqual(code('import.bundle.state'));
    held.release();
    const sealed = await sealing;
    await aborting;
    jest.restoreAllMocks();
    expect((await readManifest(dir)).bundleDigest).toBe(sealed.bundleDigest);
    await expect(writer.record(person())).rejects.toEqual(code('import.bundle.state'));
  });

  it('reports an uncertain seal when the sync after publishing fails', async () => {
    const dir = await newDir();
    const writer = await withWork(dir);
    const sync = handlePrototype.sync;
    jest.spyOn(handlePrototype, 'sync').mockImplementation(async function (this: unknown) {
      if (published(dir)) throw new Error(`disk at ${dir}`);
      await sync.call(this);
    });
    const error = await writer.seal(completion(), accept).catch((e) => e);
    expect(error).toEqual(code('import.bundle.seal_uncertain'));
    expect(error.context).toEqual({});
    expect(error.message).not.toContain(dir);
    expect(published(dir)).toBe(true);
  });

  it('cancels a blob whose source never yields', async () => {
    const writer = await BundleWriter.open(await newDir(), input());
    const controller = gate();
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await controller.wait();
          return { done: true as const, value: undefined };
        },
      }),
    };
    const outcome = expect(writer.blob(source)).rejects.toEqual(code('import.bundle.aborted'));
    await controller.reached;
    await writer.abort();
    await outcome;
    controller.release();
  });

  it('refuses to open with an aborted signal', async () => {
    const dir = await newDir();
    await expect(BundleWriter.open(dir, input(), { signal: AbortSignal.abort() })).rejects.toEqual(code('import.bundle.aborted'));
    expect(existsSync(dir)).toBe(false);
  });

  it('never carries secrets from I/O or schema failures', async () => {
    const secret = 'hunter2-secret';
    const writer = await BundleWriter.open(await newDir(), input());
    jest.spyOn(handlePrototype, 'write').mockRejectedValue(new Error(`EIO ${secret}`));
    const io = await writer.record(person()).catch((e) => e);
    jest.restoreAllMocks();
    const second = await BundleWriter.open(await newDir(), input());
    const schema = await second.record({ ...revision(), body: secret, extra: secret } as never).catch((e) => e);
    for (const error of [io, schema]) {
      expect(error).toBeInstanceOf(ImportBundleError);
      expect(JSON.stringify([error.message, error.context, String(error.stack), error.cause])).not.toContain(secret);
    }
    expect(io.code).toBe('import.bundle.io');
    expect(schema.code).toBe('import.bundle.unknown_field');
  });

  it.each([
    ['import.source.invalid_selection', 'The source selection is invalid.'],
    ['import.source.no_pages', 'The selection has no pages. Review what is selected.'],
    ['import.source.unavailable', 'The source is not usable.'],
    ['import.source.read_failed', 'The source could not be read.'],
    ['import.source.unsupported_entry', 'The source has an unsupported entry.'],
    ['import.source.invalid_encoding', 'A source name or text has an invalid encoding.'],
    ['import.source.changed', 'The source changed during reading.'],
    ['import.source.access_denied', 'The source refused access. Check the credentials and what they may read.'],
    ['import.source.invalid_response', 'The source returned an unexpected response.'],
    ['import.source.result_limit', 'The source cannot return everything selected. Select a smaller part.'],
    ['import.source.credential_in_content', 'A source URL contains credentials. Remove them from the source.'],
    ['import.input.output_overlap', 'The output directory must be outside the input directory.'],
  ] as const)('gives %s its fixed message', (errorCode, message) => {
    expect(new ImportBundleError(errorCode)).toMatchObject({ code: errorCode, message, context: {} });
  });
});

describe('streaming and budgets', () => {
  it('writes and checks thousands of revisions one at a time', async () => {
    const dir = await newDir();
    const writer = await BundleWriter.open(dir, input({ checkpointSupport: 'none' }));
    const count = 3000;
    for (let i = 0; i < count; i++) {
      await writer.record(revision(`p${i}`, 0, true, `${i} ${'x'.repeat(4000)}`));
    }
    const done = completion();
    done.capabilities.checkpoint = 'none';
    const { manifest } = await writer.seal(done, accept);
    const stream = manifest.streams.find((s) => s.kind === 'revision')!;
    expect(stream.count).toBe(count);
    expect(stream.size).toBeGreaterThan(IMPORT_LIMITS.lineBytes);
  });

  it('refuses a checkpoint state above its limit', async () => {
    const writer = await BundleWriter.open(await newDir(), input());
    const state = 'a'.repeat(IMPORT_LIMITS.checkpointStateBytes);
    await expect(writer.checkpoint({ version: 1, adapter: source.adapter, state })).rejects.toEqual(code('import.bound.exceeded'));
  });

  it('pulls a blob chunk by chunk and closes the source when it stops early', async () => {
    let pulled = 0;
    let closed = false;
    const chunk = Buffer.alloc(IMPORT_LIMITS.blobBytes / 2);
    async function* endless() {
      try {
        for (;;) {
          pulled += 1;
          yield chunk;
        }
      } finally {
        closed = true;
      }
    }
    const writer = await BundleWriter.open(await newDir(), input());
    await expect(writer.blob(endless())).rejects.toEqual(code('import.bound.exceeded'));
    expect(pulled).toBe(3);
    expect(closed).toBe(true);
  });

  it('stops the manifest budget only at the manifest byte or node limit', () => {
    const budget = new ManifestBudget();
    let added = 0;
    const size = canonicalJson({ sha256: sha('0'), size: 1 } as JsonValue, 1000).length + 1;
    expect(() => {
      for (; added < 100_000; added++) budget.addBlob({ sha256: sha(String(added)), size: 1 });
    }).toThrow(code('import.bound.exceeded'));
    // Far above jsonNodes / 5 descriptors, stopping where 4 MiB is reached.
    expect(added).toBe(Math.floor(IMPORT_LIMITS.manifestBytes / size));
    expect(added).toBeGreaterThan(IMPORT_LIMITS.jsonNodes / 5);
    const nodes = new ManifestBudget(0, IMPORT_LIMITS.manifestJsonNodes - 4);
    expect(() => nodes.addBlob({ sha256: sha('a'), size: 1 })).toThrow(expect.objectContaining({ context: { limit: IMPORT_LIMITS.manifestJsonNodes } }));
  });
});
