import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import {
  encodeBundleRef,
  IMPORT_LIMITS,
  ImportBundleError,
  ImportCheckpointInvalidError,
  type ImportPreparationOptions,
  ImportSourceFailureError,
  prepareImport,
  readManifest,
  readRecords,
  sha256Hex,
} from '@crowi/import-contract';

import type {
  ImportCapabilities,
  ImportCapability,
  ImportCheckpointState,
  ImportCheckResult,
  ImportDiagnostic,
  ImportReadRequest,
  ImportRecord,
  ImportSink,
  JsonValue,
} from '.';

const directories: string[] = [];
let root: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crowi-import-prepare-'));
  directories.push(root);
  out = join(root, 'bundle');
});

afterEach(async () => {
  jest.restoreAllMocks();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const capabilities = (checkpoint: ImportCapabilities['checkpoint'] = 'none'): ImportCapabilities => ({
  pages: { permissions: 'absent', history: 'unavailable' },
  attachments: { permissions: 'absent' },
  consistency: { snapshot: 'best-effort', basis: [] },
  checkpoint,
});

const checkResult = (checkpoint: ImportCapabilities['checkpoint'] = 'none'): ImportCheckResult => ({
  source: { instance: 'inst', dataset: 'ds' },
  capabilities: capabilities(checkpoint),
  diagnostics: [],
});

const diagnostic = (id: string, overrides: Partial<ImportDiagnostic> = {}): ImportDiagnostic => ({
  kind: 'diagnostic',
  id,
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

const page = (id: string, title = id): ImportRecord => ({
  kind: 'page',
  ref: encodeBundleRef('page', id),
  parent: null,
  parentMissing: false,
  title,
  pathCandidate: [id],
  pageKind: 'ordinary',
  creator: null,
  currentRevision: encodeBundleRef('revision', `${id}-0`),
  historyAccess: 'unknown',
  historyAccessEvidence: ['not compared'],
  historyOrder: { kind: 'source-evidence', evidence: ['single revision'] },
});

const revision = (id: string, body = 'hello'): ImportRecord => ({
  kind: 'revision',
  ref: encodeBundleRef('revision', `${id}-0`),
  page: encodeBundleRef('page', id),
  author: null,
  ordinal: 0,
  date: null,
  dateKnown: false,
  current: true,
  body,
  bodySha256: sha256Hex(Buffer.from(body)),
  historicalAccess: null,
});

async function sendPage(sink: ImportSink, id: string): Promise<void> {
  await sink.record(page(id));
  await sink.record(revision(id));
}

type Read = ImportCapability['read'];

const finished = (checkpoint: ImportCapabilities['checkpoint'] = 'none', gaps: string[] = []) => ({
  capabilities: capabilities(checkpoint),
  gaps,
  zeroWork: false,
});

const onePage: Read = async (_request, sink) => {
  await sendPage(sink, 'p1');
  return finished();
};

function fake(read: Read = onePage, overrides: Partial<ImportCapability> = {}): ImportCapability {
  return {
    sourceKind: 'fake',
    adapter: { name: 'fake-adapter', version: '1' },
    contractVersions: ['1.0'],
    inputs: ['api', 'directory'],
    check: async () => checkResult(),
    read,
    ...overrides,
  };
}

function resumable(read: Read, overrides: Partial<ImportCapability> = {}): ImportCapability {
  return fake(read, { check: async () => checkResult('resumable'), ...overrides });
}

const state = (cursor: number, gaps: string[] = [], zeroWork = false): ImportCheckpointState => ({
  identity: 'dataset-v1',
  cursor,
  completedScope: { pages: cursor },
  claims: { capabilities: capabilities('resumable'), gaps, zeroWork },
});

/** Fills in what a test does not care about; `overrides` may break the type on purpose. */
function prepare(overrides: Record<string, unknown> = {}) {
  return prepareImport({
    mode: 'new',
    dir: out,
    importer: fake(),
    input: { kind: 'api', locator: 'https://source.example' },
    credentials: async () => undefined,
    validateCandidate: async () => {},
    ...overrides,
  } as ImportPreparationOptions);
}

const recoverSeal = (overrides: Record<string, unknown> = {}) =>
  prepareImport({ mode: 'recover-seal', dir: out, validateCandidate: async () => {}, ...overrides } as ImportPreparationOptions);

async function recordsOf<K extends 'page' | 'diagnostic' | 'attachment'>(kind: K, dir = out) {
  const { manifest } = await readManifest(dir);
  const descriptor = manifest.streams.find((stream) => stream.kind === kind);
  if (!descriptor) throw new Error('no stream');
  const records: Extract<ImportRecord, { kind: K }>[] = [];
  for await (const record of readRecords(dir, descriptor as typeof descriptor & { kind: K })) records.push(record);
  return records;
}

async function everyByte(dir: string): Promise<string> {
  let text = '';
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    text += entry.isDirectory() ? await everyByte(path) : await readFile(path, 'latin1');
  }
  return text;
}

/** Runs `action` on each fsync, before it happens. */
async function onSync(action: () => void | Promise<void>): Promise<void> {
  const probe = join(root, 'probe');
  await writeFile(probe, '');
  const handle = await open(probe, 'r');
  const prototype = Object.getPrototypeOf(handle) as { sync: () => Promise<void> };
  await handle.close();
  const original = prototype.sync;
  jest.spyOn(prototype, 'sync').mockImplementation(async function (this: unknown) {
    await action();
    await original.call(this);
  });
}

/** Runs `action` once, at the first fsync after the candidate manifest is in the root and before it is published. */
async function beforePublish(action: () => void): Promise<void> {
  let done = false;
  await onSync(() => {
    if (done || !existsSync(join(out, 'manifest.tmp'))) return;
    done = true;
    action();
  });
}

const code = (value: string) => expect.objectContaining({ code: value });

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
  });

describe('source-only request and sink', () => {
  it('only source metadata and sink functions reach fake importer', async () => {
    const seen: { check?: object; read?: object; sink?: object } = {};
    const importer = fake(
      async (request, sink) => {
        seen.read = request;
        seen.sink = sink;
        await sendPage(sink, 'p1');
        return finished();
      },
      {
        check: async (request) => {
          seen.check = request;
          return checkResult();
        },
      },
    );

    await prepare({ importer });

    const common = ['contractVersion', 'credentials', 'input', 'limits', 'selection', 'signal'];
    expect(Object.keys(seen.check as object).sort()).toEqual(common);
    expect(Object.keys(seen.read as object).sort()).toEqual([...common, 'checkpoint', 'source'].sort());
    expect(Object.keys(seen.sink as object).sort()).toEqual(['blob', 'checkpoint', 'diagnostic', 'record']);
    for (const value of Object.values(seen)) expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });
});

describe('rejects malformed descriptors and unsupported contract/input and non-JSON selection before check', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  it.each([
    ['no importer', { importer: undefined }, 'import.bundle.invalid_schema'],
    ['a non-object importer', { importer: 'fake' }, 'import.bundle.invalid_schema'],
    ['a blank source kind', { importer: { ...fake(), sourceKind: '' } }, 'import.bundle.invalid_schema'],
    [
      'an adapter with an unknown field',
      { importer: fake(onePage, { adapter: { name: 'a', version: '1', extra: 1 } as never }) },
      'import.bundle.unknown_field',
    ],
    ['a duplicate contract version', { importer: fake(onePage, { contractVersions: ['1.0', '1.0'] }) }, 'import.bundle.invalid_schema'],
    ['a version with a leading zero', { importer: fake(onePage, { contractVersions: ['01.0'] }) }, 'import.bundle.invalid_schema'],
    ['no supported version', { importer: fake(onePage, { contractVersions: ['2.0'] }) }, 'import.bundle.unsupported_schema_version'],
    ['no inputs', { importer: fake(onePage, { inputs: [] }) }, 'import.bundle.invalid_schema'],
    ['an input the adapter does not take', { input: { kind: 'archive', locator: 'x' } }, 'import.bundle.invalid_schema'],
    ['a locator with NUL', { input: { kind: 'api', locator: 'a\0b' } }, 'import.bundle.invalid_schema'],
    ['a non-JSON selection', { selection: cyclic }, 'import.bundle.invalid_schema'],
    ['an oversized selection', { selection: 'x'.repeat(IMPORT_LIMITS.selectionBytes) }, 'import.bound.exceeded'],
    ['a malformed decision', { decisions: [{ diagnostic: 'd', action: 'ignore', reason: 'r' }] }, 'import.bundle.invalid_schema'],
    ['no credential provider', { credentials: undefined }, 'import.bundle.invalid_schema'],
    ['no validator', { validateCandidate: undefined }, 'import.bundle.invalid_schema'],
    ['a non-function notification', { onProgress: 1 }, 'import.bundle.invalid_schema'],
  ])('rejects %s before check', async (_label, overrides, expected) => {
    const check = jest.fn(async () => checkResult());
    // A case that replaces the descriptor still has its `check` watched.
    const { importer } = overrides as { importer?: unknown };
    if (typeof importer === 'object' && importer) Object.assign(importer, { check });

    await expect(prepare({ importer: fake(onePage, { check }), ...overrides })).rejects.toEqual(code(expected));

    expect(check).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
  });

  it('refuses an output that is the directory input or inside it, under any spelling', async () => {
    const input = join(root, 'source');
    await mkdir(join(input, 'nested'), { recursive: true });
    await symlink(join(input, 'nested'), join(root, 'link'));
    const check = jest.fn(async () => checkResult());
    const importer = fake(onePage, { check });
    const overlapping = [input, join(input, 'bundle'), join(root, 'link', 'bundle'), relative(process.cwd(), join(input, 'bundle'))];
    // A case-insensitive file system resolves the other spelling to the same directory.
    if (existsSync(join(root, 'SOURCE'))) overlapping.push(join(root, 'SOURCE', 'bundle'));

    for (const dir of overlapping) {
      await expect(prepare({ importer, dir, input: { kind: 'directory', locator: input } })).rejects.toEqual(code('import.input.output_overlap'));
    }

    expect(check).not.toHaveBeenCalled();
    expect(await readdir(input)).toEqual(['nested']);
    expect(await readdir(join(input, 'nested'))).toEqual([]);
    await prepare({ importer, dir: join(root, 'source-out'), input: { kind: 'directory', locator: input } });
    expect(existsSync(join(root, 'source-out', 'manifest.json'))).toBe(true);
  });
});

describe('check failure does not open output', () => {
  const blocking = diagnostic('b1', { severity: 'blocking', disposition: 'blocking' });

  it.each<[string, () => unknown, string]>([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
      'import.bundle.incomplete',
    ],
    ['rejects', () => Promise.reject('text'), 'import.bundle.incomplete'],
    ['has no source and a blocking diagnostic', () => ({ ...checkResult(), source: null, diagnostics: [blocking] }), 'import.bundle.incomplete'],
    ['has no source and no diagnostic', () => ({ ...checkResult(), source: null }), 'import.bundle.invalid_schema'],
    ['has an unknown field', () => ({ ...checkResult(), extra: 1 }), 'import.bundle.unknown_field'],
    ['has invalid capabilities', () => ({ ...checkResult(), capabilities: {} }), 'import.bundle.invalid_schema'],
    [
      'blocks with a source failure code',
      () => ({ ...checkResult(), diagnostics: [blocking, { ...blocking, id: 'b2', code: 'import.source.access_denied' }] }),
      'import.source.access_denied',
    ],
  ])('stops before the output is opened when it %s', async (_label, result, expected) => {
    const read = jest.fn(onePage);
    const failures: ImportDiagnostic[] = [];

    await expect(
      prepare({
        importer: fake(read, { check: async () => result() as ImportCheckResult }),
        onFailure: (failure: ImportDiagnostic) => {
          failures.push(failure);
        },
      }),
    ).rejects.toEqual(code(expected));

    expect(read).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
    expect(failures).toEqual([expect.objectContaining({ id: 'core:prepare-failed', code: expected, disposition: 'blocking' })]);
  });

  it.each<[string, () => unknown]>([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['returns a rejecting promise', () => Promise.reject(new Error('boom'))],
    ['returns a resolved thenable', () => Promise.resolve()],
    ['returns a value', () => 1],
  ])('stops when onCheck %s', async (_label, onCheck) => {
    const read = jest.fn(onePage);

    await expect(prepare({ importer: fake(read), onCheck })).rejects.toEqual(code('import.bundle.incomplete'));

    expect(read).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
  });
});

describe('a new extraction', () => {
  it('gives onCheck a copy of the validated result only', async () => {
    const seen: unknown[] = [];
    await prepare({
      onCheck: (result: ImportCheckResult) => {
        seen.push(structuredClone(result));
        result.diagnostics.push(diagnostic('later'));
      },
    });

    expect(seen).toEqual([checkResult()]);
  });

  it('streams records blobs diagnostics and seals with candidate', async () => {
    const bytes = Buffer.from('attachment bytes');
    const progress: unknown[] = [];
    const validating = deferred();
    const release = deferred();
    const importer = fake(async (_request, sink) => {
      await sendPage(sink, 'p1');
      sink.diagnostic(diagnostic('buffered'));
      const descriptor = await sink.blob(
        (async function* () {
          yield bytes.subarray(0, 4);
          yield bytes.subarray(4);
        })(),
      );
      await sink.record({
        kind: 'attachment',
        ref: encodeBundleRef('attachment', 'a1'),
        page: encodeBundleRef('page', 'p1'),
        author: null,
        filename: 'a.txt',
        declaredMime: null,
        ...descriptor,
        accessCoverage: 'partial',
        accessEvidence: [],
      });
      await sink.record(diagnostic('as-record'));
      return { ...finished(), diagnostics: [diagnostic('terminal')] };
    });

    const run = prepare({
      importer,
      onProgress: (value: unknown) => {
        progress.push(value);
      },
      validateCandidate: async ({ dir }: { dir: string }) => {
        expect(existsSync(join(dir, 'manifest.json'))).toBe(false);
        validating.resolve();
        await release.promise;
      },
    });
    await validating.promise;
    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
    release.resolve();
    const sealed = await run;

    const { manifest, bundleDigest } = await readManifest(out);
    expect(sealed).toEqual({ manifest, bundleDigest });
    expect(manifest.source).toEqual({
      kind: 'fake',
      instance: 'inst',
      dataset: 'ds',
      adapter: { name: 'fake-adapter', version: '1' },
      contractVersion: '1.0',
    });
    expect(manifest.blobs).toEqual([{ sha256: sha256Hex(bytes), size: bytes.length }]);
    expect((await recordsOf('diagnostic')).map((record) => record.id)).toEqual(['buffered', 'as-record', 'terminal']);
    expect(progress[progress.length - 1]).toEqual({ records: 6, blobs: 1 });
  });
});

describe('checkpoint ack covers flushed diagnostic and prior blob/record/state', () => {
  async function saved() {
    const text = await readFile(join(out, '.preparing', 'checkpoint.json'), 'utf8');
    return JSON.parse(text).payload;
  }

  it('covers the flushed diagnostic and the earlier blob, record and state', async () => {
    let atAck: Record<string, unknown> | undefined;
    const importer = resumable(async (_request, sink) => {
      await sendPage(sink, 'p1');
      await sink.blob(
        (async function* () {
          yield Buffer.from('blob');
        })(),
      );
      sink.diagnostic(diagnostic('before-barrier'));
      const ack = await sink.checkpoint(state(1));
      atAck = { ack, payload: await saved(), stream: await readFile(join(out, 'records', 'diagnostic.ndjson'), 'utf8') };
      return finished('resumable');
    });

    await prepare({ importer });

    expect(atAck).toMatchObject({
      ack: { acknowledgedCheckpoints: 1, counts: { page: 1, revision: 1, diagnostic: 1 } },
      payload: { checkpoint: { state: state(1) }, blobs: [{ size: 4 }] },
    });
    expect(atAck?.stream).toContain('before-barrier');
  });

  it('waits for fsync and returns no ack when it fails', async () => {
    let acknowledged = false;
    let failing = false;
    const release = deferred();
    const syncing = deferred();
    await onSync(async () => {
      if (!failing) return;
      syncing.resolve();
      await release.promise;
      throw new Error('disk');
    });
    const importer = resumable(async (_request, sink) => {
      await sendPage(sink, 'p1');
      failing = true;
      await sink.checkpoint(state(1));
      acknowledged = true;
      return finished('resumable');
    });

    const run = prepare({ importer });
    run.catch(() => {});
    await syncing.promise;
    expect(acknowledged).toBe(false);
    release.resolve();

    await expect(run).rejects.toEqual(code('import.bundle.io'));
    expect(acknowledged).toBe(false);
    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
  });
});

/** Stops after a durable barrier at p1, with p2 written but not checkpointed. */
async function interrupted(gaps: string[] = [], zeroWork = false): Promise<void> {
  const importer = resumable(async (_request, sink) => {
    await sendPage(sink, 'p1');
    await sink.checkpoint(state(1, gaps, zeroWork));
    await sendPage(sink, 'p2');
    sink.diagnostic(diagnostic('tail'));
    await sink.blob(
      (async function* () {
        yield Buffer.from('tail blob');
      })(),
    );
    throw new Error('connection lost');
  });
  await expect(prepare({ importer, selection: { space: 'a' } })).rejects.toEqual(code('import.bundle.incomplete'));
  expect(existsSync(join(out, 'manifest.json'))).toBe(false);
}

const resume = (importer: ImportCapability, overrides: Record<string, unknown> = {}) =>
  prepare({ mode: 'resume', importer, selection: { space: 'a' }, ...overrides });

describe('resume', () => {
  const rest: Read = async (request, sink) => {
    const { claims } = request.checkpoint?.state as unknown as ImportCheckpointState;
    await sendPage(sink, 'p2');
    await sink.checkpoint(state(2, [...claims.gaps]));
    return finished('resumable', [...claims.gaps]);
  };

  it('resumes checkpoint prefix and cumulative claims without duplicate tail', async () => {
    await interrupted(['gap-1']);
    let received: ImportReadRequest['checkpoint'] | undefined;

    const sealed = await resume(
      resumable((request, sink) => {
        received = request.checkpoint;
        return rest(request, sink);
      }),
    );

    expect(received?.state).toEqual(state(1, ['gap-1']));
    expect((await recordsOf('page')).map((record) => record.title)).toEqual(['p1', 'p2']);
    expect(await recordsOf('diagnostic')).toEqual([]);
    expect(sealed.manifest.blobs).toEqual([]);
    expect(sealed.manifest.extraction.consistency.gaps).toEqual(['gap-1']);
    expect(sealed.manifest.extraction.acknowledgedCheckpoints).toBe(2);
  });

  it.each([
    ['drops an earlier gap', { gaps: [] as string[], zeroWork: false }],
    ['claims zero work after work was done', { gaps: ['gap-1'], zeroWork: true }],
  ])('refuses a result that %s', async (_label, result) => {
    await interrupted(['gap-1']);

    await expect(resume(resumable(async () => ({ ...finished('resumable'), ...result })))).rejects.toEqual(code('import.bundle.incomplete'));
    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
  });

  describe('refuses resume identity mismatch and corrupt checkpoint', () => {
    it.each<[string, Partial<ImportCapability>, Record<string, unknown>]>([
      ['another selection', {}, { selection: { space: 'b' } }],
      ['another instance', { check: async () => ({ ...checkResult('resumable'), source: { instance: 'other', dataset: 'ds' } }) }, {}],
      ['another dataset', { check: async () => ({ ...checkResult('resumable'), source: { instance: 'inst', dataset: 'other' } }) }, {}],
      ['another adapter name', { adapter: { name: 'other', version: '1' } }, {}],
      ['another adapter version', { adapter: { name: 'fake-adapter', version: '2' } }, {}],
    ])('refuses identity mismatch: %s', async (_label, overrides, options) => {
      await interrupted();
      const read = jest.fn(rest);

      await expect(resume(resumable(read, overrides), options)).rejects.toEqual(code('import.checkpoint.mismatch'));
      expect(read).not.toHaveBeenCalled();
    });

    it('refuses an unsupported contract and a corrupt checkpoint without reading', async () => {
      await interrupted();
      const read = jest.fn(rest);
      await expect(resume(resumable(read, { contractVersions: ['2.0'] }))).rejects.toEqual(code('import.bundle.unsupported_schema_version'));

      const checkpoint = join(out, '.preparing', 'checkpoint.json');
      const original = await readFile(checkpoint, 'utf8');
      await writeFile(checkpoint, original.replace('"cursor":1', '"cursor":2'));
      await expect(resume(resumable(read))).rejects.toEqual(code('import.checkpoint.invalid'));

      await writeFile(checkpoint, original);
      await writeFile(join(out, 'records', 'page.ndjson'), '');
      await expect(resume(resumable(read))).rejects.toEqual(code('import.checkpoint.invalid'));
      expect(read).not.toHaveBeenCalled();
    });
  });

  it('rejects none or invalid source cursor and accepts rotated credential for same scope', async () => {
    await interrupted();
    const read = jest.fn(rest);
    await expect(resume(fake(read))).rejects.toEqual(code('import.checkpoint.unsupported'));
    expect(read).not.toHaveBeenCalled();

    const scoped = (token: string, scope: string): ImportCapability =>
      resumable(async (request, sink) => {
        const supplied = await request.credentials('token');
        if (scope !== 'scope-a') throw new ImportCheckpointInvalidError();
        expect(supplied).toBe(token);
        return rest(request, sink);
      }, {});
    const failures: ImportDiagnostic[] = [];
    await expect(
      resume(scoped('old-token', 'scope-b'), {
        credentials: async () => 'old-token',
        onFailure: (failure: ImportDiagnostic) => {
          failures.push(failure);
        },
      }),
    ).rejects.toEqual(code('import.checkpoint.invalid'));
    expect(failures.map((failure) => failure.code)).toEqual(['import.checkpoint.invalid']);

    // Another copy of the class is recognised by its code alone.
    const copy = resumable(async () => {
      throw Object.assign(new Error('other copy'), { code: 'import.checkpoint.invalid' });
    });
    await expect(resume(copy)).rejects.toEqual(code('import.checkpoint.invalid'));

    await resume(scoped('new-token', 'scope-a'), { credentials: async () => 'new-token' });
    expect((await recordsOf('page')).map((record) => record.title)).toEqual(['p1', 'p2']);
  });

  it('refuses a published or candidate root before the source is touched', async () => {
    await prepare();
    const check = jest.fn(async () => checkResult('resumable'));
    await expect(resume(resumable(rest, { check }))).rejects.toEqual(code('import.bundle.state'));
    expect(check).not.toHaveBeenCalled();

    await rm(join(out, 'manifest.json'));
    await symlink(join(root, 'elsewhere'), join(out, 'manifest.tmp'));
    await expect(resume(resumable(rest, { check }))).rejects.toEqual(code('import.bundle.layout'));
    expect(check).not.toHaveBeenCalled();
  });
});

describe('recover-seal', () => {
  it('recovers validated candidate with no source call', async () => {
    const controller = new AbortController();
    await beforePublish(() => controller.abort());
    await expect(prepare({ signal: controller.signal })).rejects.toEqual(code('import.bundle.aborted'));
    jest.restoreAllMocks();
    expect(existsSync(join(out, 'manifest.tmp'))).toBe(true);

    const check = jest.fn(async () => checkResult('resumable'));
    await expect(resume(resumable(onePage, { check }))).rejects.toEqual(code('import.bundle.state'));
    await expect(
      recoverSeal({
        validateCandidate: async () => {
          throw new Error('not complete');
        },
      }),
    ).rejects.toEqual(code('import.bundle.incomplete'));

    const sealed = await recoverSeal({ importer: resumable(onePage, { check }) });
    expect(check).not.toHaveBeenCalled();
    expect(sealed.bundleDigest).toBe((await readManifest(out)).bundleDigest);
    await expect(recoverSeal()).rejects.toEqual(code('import.bundle.state'));
  });
});

describe('late and overlapping calls', () => {
  const twoPages = (holder: { sink?: ImportSink }): ImportCapability =>
    resumable(async (request, sink) => {
      holder.sink = sink;
      if (!request.checkpoint) {
        await sendPage(sink, 'p1');
        await sink.checkpoint(state(1));
      }
      await sendPage(sink, 'p2');
      return finished('resumable');
    });
  const late = (holder: { sink?: ImportSink }) => {
    holder.sink?.record(page('late')).catch(() => {});
  };

  describe('removes the candidate manifest after a late call', () => {
    it('leaves nothing to recover or resume when the candidate was already written', async () => {
      const holder: { sink?: ImportSink } = {};
      await beforePublish(() => late(holder));

      await expect(prepare({ importer: twoPages(holder) })).rejects.toEqual(code('import.bundle.state'));
      jest.restoreAllMocks();

      expect(existsSync(join(out, 'manifest.tmp'))).toBe(false);
      expect(existsSync(join(out, 'manifest.json'))).toBe(false);
      await expect(recoverSeal()).rejects.toEqual(code('import.bundle.unsealed'));
      await expect(prepare({ mode: 'resume', importer: twoPages(holder) })).rejects.toEqual(code('import.checkpoint.invalid'));
    });

    it('keeps the checkpoint when the late call comes before the candidate is written', async () => {
      const holder: { sink?: ImportSink } = {};
      await expect(prepare({ importer: twoPages(holder), validateCandidate: async () => late(holder) })).rejects.toEqual(code('import.bundle.state'));
      expect(existsSync(join(out, 'manifest.tmp'))).toBe(false);

      await prepare({ mode: 'resume', importer: twoPages(holder) });

      expect((await recordsOf('page')).map((record) => record.title)).toEqual(['p1', 'p2']);
    });

    it('reports an I/O failure when the candidate cannot be removed durably', async () => {
      const holder: { sink?: ImportSink } = {};
      let sent = false;
      await onSync(() => {
        const candidate = existsSync(join(out, 'manifest.tmp'));
        if (!sent && candidate) {
          sent = true;
          late(holder);
        } else if (sent && !candidate) {
          // The fsync of the root that follows the removal.
          throw new Error('disk');
        }
      });
      const reported: ImportDiagnostic[] = [];

      await expect(
        prepare({
          importer: twoPages(holder),
          onFailure: (failure: ImportDiagnostic) => {
            reported.push(failure);
          },
        }),
      ).rejects.toEqual(code('import.bundle.io'));

      expect(reported.map((failure) => failure.code)).toEqual(['import.bundle.io']);
      expect(existsSync(join(out, 'manifest.json'))).toBe(false);
    });
  });

  describe('failure latch prevents caught failure from sealing', () => {
    type Violation = (sink: ImportSink, request: ImportReadRequest) => Promise<unknown> | unknown;
    it.each<[string, Violation, string]>([
      [
        'a record the writer refuses, caught by the adapter',
        (sink) => sink.record(revision('unknown', 'x')).then(() => sink.record(revision('unknown'))),
        'import.revision.order',
      ],
      ['an invalid record, caught by the adapter', (sink) => sink.record({ kind: 'page' } as ImportRecord), 'import.bundle.invalid_schema'],
      ['two concurrent calls', (sink) => Promise.allSettled([sink.record(page('a')), sink.record(page('b'))]), 'import.bundle.state'],
      [
        'a diagnostic while a call is pending',
        (sink) => {
          const pending = sink.record(page('a'));
          expect(() => sink.diagnostic(diagnostic('d'))).toThrow(ImportBundleError);
          return pending;
        },
        'import.bundle.state',
      ],
      [
        'an unsettled call left behind',
        (sink) => {
          void sink.record(page('a'));
        },
        'import.bundle.state',
      ],
      [
        'a credential request still pending at the return',
        (_sink, request) => {
          void request.credentials('token').catch(() => {});
        },
        'import.bundle.state',
      ],
      [
        'an unawaited failing call',
        (sink) => {
          void sink.record({ kind: 'nothing' } as unknown as ImportRecord);
        },
        'import.bundle.invalid_schema',
      ],
    ])('after %s', async (_label, violate, expected) => {
      const calls: unknown[] = [];
      const importer = fake(async (request, sink) => {
        try {
          await violate(sink, request);
        } catch {
          // The adapter swallows it and carries on.
          await sink.record(page('after')).catch((error) => calls.push(error));
        }
        return finished();
      });

      await expect(prepare({ importer, credentials: () => new Promise(() => {}) })).rejects.toEqual(code(expected));

      for (const error of calls) expect(error).toEqual(code(expected));
      expect(existsSync(join(out, 'manifest.json'))).toBe(false);
    });

    it.each([
      ['terminal diagnostic write', 'terminal'],
      ['wait before the seal starts', 'progress'],
    ])('a call during the %s stops the seal', async (_label, when) => {
      const holder: { sink?: ImportSink } = {};
      let returned = false;
      const validateCandidate = jest.fn(async () => {});
      const importer = fake(async (_request, sink) => {
        holder.sink = sink;
        await sendPage(sink, 'p1');
        returned = true;
        if (when === 'progress') setImmediate(() => late(holder));
        return { ...finished(), diagnostics: [diagnostic('t1'), diagnostic('t2')] };
      });

      await expect(
        prepare({
          importer,
          validateCandidate,
          onProgress: () => {
            if (when === 'terminal' && returned) {
              returned = false;
              late(holder);
            }
          },
        }),
      ).rejects.toEqual(code('import.bundle.state'));

      expect(validateCandidate).not.toHaveBeenCalled();
      expect(existsSync(join(out, 'manifest.tmp'))).toBe(false);
    });

    it('refuses a synchronous diagnostic sent after the read settled', async () => {
      const holder: { sink?: ImportSink } = {};
      const thrown: unknown[] = [];
      const importer = fake(async (_request, sink) => {
        holder.sink = sink;
        await sendPage(sink, 'p1');
        return finished();
      });

      await expect(
        prepare({
          importer,
          validateCandidate: async () => {
            try {
              holder.sink?.diagnostic(diagnostic('late'));
            } catch (error) {
              thrown.push(error);
            }
          },
        }),
      ).rejects.toEqual(code('import.bundle.state'));

      expect(thrown).toEqual([code('import.bundle.state')]);
    });

    it.each<[string, () => unknown]>([
      [
        'throws',
        () => {
          throw new Error('boom');
        },
      ],
      ['is async and rejects', async () => Promise.reject(new Error('boom'))],
      ['returns a thenable', () => Promise.resolve()],
    ])('stops when onProgress %s', async (_label, onProgress) => {
      await expect(prepare({ onProgress })).rejects.toEqual(code('import.bundle.incomplete'));
      expect(existsSync(join(out, 'manifest.json'))).toBe(false);
    });
  });
});

describe('abort before check during read and at seal boundary', () => {
  it('aborts before check', async () => {
    const controller = new AbortController();
    controller.abort();
    const check = jest.fn(async () => checkResult());

    await expect(prepare({ signal: controller.signal, importer: fake(onePage, { check }) })).rejects.toEqual(code('import.bundle.aborted'));

    expect(check).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
  });

  it('returns without waiting for a reader that never settles, and refuses its later calls', async () => {
    const controller = new AbortController();
    const reading = deferred<ImportSink>();
    const importer = fake(async (_request, sink) => {
      reading.resolve(sink);
      return new Promise(() => {});
    });
    const run = prepare({ signal: controller.signal, importer });
    run.catch(() => {});
    const sink = await reading.promise;
    controller.abort();

    await expect(run).rejects.toEqual(code('import.bundle.aborted'));
    await expect(sink.record(page('late'))).rejects.toEqual(code('import.bundle.aborted'));
    expect(() => sink.diagnostic(diagnostic('late'))).toThrow(ImportBundleError);
  });

  it('closes the blob iterator and removes the listener when cancelled', async () => {
    const controller = new AbortController();
    const removed = jest.spyOn(controller.signal, 'removeEventListener');
    const pulling = deferred();
    const closed = deferred();
    const importer = fake(async (request, sink) => {
      await sink.blob(
        (async function* () {
          try {
            yield Buffer.from('first');
            pulling.resolve();
            await untilAborted(request.signal);
          } finally {
            closed.resolve();
          }
        })(),
      );
      return finished();
    });
    const run = prepare({ signal: controller.signal, importer });
    run.catch(() => {});
    await pulling.promise;
    controller.abort();

    await expect(run).rejects.toEqual(code('import.bundle.aborted'));
    await closed.promise;
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(await readdir(join(out, 'blobs', 'sha256'))).toEqual([]);
  });

  it('destroys a blob stream that still has a read pending', async () => {
    const controller = new AbortController();
    const pending = deferred();
    const destroy = jest.fn();
    let pulls = 0;
    const source = {
      destroy,
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: () => {
          if (pulls++ === 0) return Promise.resolve({ done: false, value: Buffer.from('first') });
          pending.resolve();
          return new Promise(() => {});
        },
      }),
    };
    const importer = fake(async (_request, sink) => {
      await sink.blob(source);
      return finished();
    });
    const run = prepare({ signal: controller.signal, importer });
    run.catch(() => {});
    await pending.promise;
    controller.abort();

    await expect(run).rejects.toEqual(code('import.bundle.aborted'));
    expect(destroy).toHaveBeenCalled();
  });

  it('aborts while the candidate is validated', async () => {
    const controller = new AbortController();
    const validateCandidate = async () => {
      controller.abort();
    };
    await expect(prepare({ signal: controller.signal, validateCandidate })).rejects.toEqual(code('import.bundle.aborted'));
    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
  });

  it.each([
    ['an abort', false],
    ['a sync failure', true],
  ])('keeps a published bundle after %s', async (_label, fails) => {
    const controller = new AbortController();
    let done = false;
    await onSync(() => {
      if (done || !existsSync(join(out, 'manifest.json'))) return;
      done = true;
      if (fails) throw new Error('disk');
      controller.abort();
    });

    const run = prepare({ signal: controller.signal });
    if (fails) await expect(run).rejects.toEqual(code('import.bundle.seal_uncertain'));
    else await expect(run).resolves.toBeDefined();

    expect(existsSync(join(out, 'manifest.json'))).toBe(true);
  });
});

describe('read throws after durable barrier', () => {
  it('leaves a resumable prefix', async () => {
    await interrupted();
    const failure = resumable(async () => {
      throw new TypeError('raw detail');
    });
    await expect(resume(failure)).rejects.toEqual(expect.objectContaining({ code: 'import.bundle.incomplete', message: 'The extraction is not complete.' }));
    await resume(resumable(async () => finished('resumable')));
    expect((await recordsOf('page')).map((record) => record.title)).toEqual(['p1']);
  });

  const failures: [string, () => ImportCapability, string][] = [
    [
      'check throws',
      () =>
        fake(onePage, {
          check: async () => {
            throw new ImportSourceFailureError('import.source.unavailable');
          },
        }),
      'import.source.unavailable',
    ],
    [
      'read throws',
      () =>
        fake(async () => {
          throw new ImportSourceFailureError('import.source.changed');
        }),
      'import.source.changed',
    ],
    [
      'a blob stream fails',
      () =>
        fake(async (_request, sink) => {
          await sink
            .blob(
              (async function* () {
                yield Buffer.from('a');
                throw new ImportSourceFailureError('import.source.read_failed');
              })(),
            )
            .catch(() => {});
          return finished();
        }),
      'import.source.read_failed',
    ],
    [
      'another copy of the class is thrown',
      () =>
        fake(async () => {
          throw Object.assign(new Error('detail'), { code: 'import.source.access_denied' });
        }),
      'import.source.access_denied',
    ],
    [
      'the code is not allowed',
      () =>
        fake(async () => {
          throw Object.assign(new Error('detail'), { code: 'import.bundle.io' });
        }),
      'import.bundle.incomplete',
    ],
  ];

  it.each(failures)('keeps the fixed code when %s', async (_label, importer, expected) => {
    const reported: ImportDiagnostic[] = [];
    await expect(
      prepare({
        importer: importer(),
        onFailure: (failure: ImportDiagnostic) => {
          reported.push(failure);
        },
      }),
    ).rejects.toEqual(code(expected));
    expect(reported.map((failure) => failure.code)).toEqual([expected]);
  });

  it('does not let a failing onFailure change the error', async () => {
    const onFailure = async () => Promise.reject(new Error('later'));
    await expect(prepare({ signal: {} as AbortSignal, onFailure })).rejects.toEqual(code('import.bundle.invalid_schema'));
  });
});

describe('completion', () => {
  it('final claims and explicit decisions reach required validator', async () => {
    const limitation = diagnostic('order', {
      code: 'import.fake.history_order',
      severity: 'blocking',
      sourceRef: encodeBundleRef('page', 'p1'),
      scope: 'entity',
      subject: 'history-order',
      information: 'transformed',
      conversion: { kind: 'static', policy: 'ordered by id' },
      disposition: 'blocking',
      decisionScope: 'extraction-loss',
    });
    const decisions = [{ diagnostic: 'order', action: 'accept-ordering-conversion' as const, reason: 'accepted' }];
    const final: ImportCapabilities = { ...capabilities(), pages: { permissions: 'partial', history: 'current-only' } };
    let candidate: unknown;

    await prepare({
      decisions,
      importer: fake(async (_request, sink) => {
        await sendPage(sink, 'p1');
        return { capabilities: final, gaps: ['order'], zeroWork: false, diagnostics: [limitation] };
      }),
      validateCandidate: async ({ manifest }: { manifest: unknown }) => {
        candidate = structuredClone(manifest);
      },
    });

    expect(candidate).toMatchObject({ capabilities: final, extraction: { decisions, zeroWork: false, consistency: { gaps: ['order'] } } });
    expect(await recordsOf('diagnostic')).toEqual([limitation]);
  });

  it('does not seal what the validator refuses, and keeps the blocking diagnostic', async () => {
    const failures: ImportDiagnostic[] = [];
    await expect(
      prepare({
        importer: fake(async (_request, sink) => {
          sink.diagnostic(diagnostic('blocker', { severity: 'blocking', disposition: 'blocking' }));
          return { ...finished(), zeroWork: true };
        }),
        validateCandidate: async () => {
          throw new Error('unapproved blocking diagnostic');
        },
        onFailure: (failure: ImportDiagnostic) => {
          failures.push(failure);
        },
      }),
    ).rejects.toEqual(code('import.bundle.incomplete'));

    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
    expect(await readFile(join(out, 'records', 'diagnostic.ndjson'), 'utf8')).toContain('blocker');
    expect(failures.map((failure) => failure.disposition)).toEqual(['blocking']);
  });

  it.each<[string, unknown, string]>([
    ['another checkpoint support', finished('resumable'), 'import.bundle.incomplete'],
    ['an unknown field', { ...finished(), done: true }, 'import.bundle.unknown_field'],
    ['a non-boolean zeroWork', { ...finished(), zeroWork: 'no' }, 'import.bundle.invalid_schema'],
  ])('rejects invalid completion metadata: %s', async (_label, result, expected) => {
    await expect(prepare({ importer: fake(async () => result as never) })).rejects.toEqual(code(expected));
    expect(existsSync(join(out, 'manifest.json'))).toBe(false);
  });

  it('rejects a resumable extraction with data and no acknowledged checkpoint', async () => {
    const importer = resumable(async (_request, sink) => {
      await sendPage(sink, 'p1');
      return finished('resumable');
    });
    await expect(prepare({ importer })).rejects.toEqual(code('import.bundle.incomplete'));
  });
});

describe('credentials', () => {
  it('named credential requests are lazy and revoked', async () => {
    const provider = jest.fn(async (name: string) => (name === 'token' ? 'value-1' : undefined));
    let kept: ImportReadRequest['credentials'] | undefined;
    const seen: unknown[] = [];
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => jest.spyOn(console, level));
    const importer = fake(
      async (request, sink) => {
        kept = request.credentials;
        seen.push(await request.credentials('token'), await request.credentials('absent'));
        await sendPage(sink, 'p1');
        return finished();
      },
      {
        check: async (request) => {
          seen.push(await request.credentials('token'));
          return checkResult();
        },
      },
    );

    await prepare({ importer, credentials: provider });

    expect(seen).toEqual(['value-1', 'value-1', undefined]);
    expect(provider.mock.calls.map(([name]) => name)).toEqual(['token', 'absent']);
    await expect(kept?.('token')).rejects.toEqual(code('import.bundle.state'));
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });

  it('asks nothing of the provider when the adapter does not', async () => {
    const provider = jest.fn(async () => 'value');
    await prepare({ credentials: provider });
    expect(provider).not.toHaveBeenCalled();
  });

  it('turns a provider rejection into a fixed error even when the adapter catches it', async () => {
    const importer = fake(async (request) => {
      await request.credentials('token').catch(() => {});
      return finished();
    });
    const credentials = async () => Promise.reject(new Error('vault said hunter2'));

    await expect(prepare({ importer, credentials })).rejects.toEqual(
      expect.objectContaining({ code: 'import.bundle.incomplete', message: 'The extraction is not complete.' }),
    );
  });

  it('does not hand on a value that arrives after the abort', async () => {
    const controller = new AbortController();
    const value = deferred<string>();
    const asked = deferred();
    const received: unknown[] = [];
    const importer = fake(async (request) => {
      const pending = request.credentials('token');
      pending.then(
        (supplied) => received.push(supplied),
        (error) => received.push(error.code),
      );
      asked.resolve();
      await pending;
      return finished();
    });
    const run = prepare({ importer, signal: controller.signal, credentials: () => value.promise });
    run.catch(() => {});
    await asked.promise;
    controller.abort();
    await expect(run).rejects.toEqual(code('import.bundle.aborted'));
    value.resolve('secret');
    await new Promise((done) => setImmediate(done));

    expect(received).toEqual(['import.bundle.state']);
  });

  describe('rejects known credential in persisted values and reports', () => {
    const SECRET = 'S3cr3t-Value';

    /** A run whose adapter fetched `secret` and then leaks it through `leak`. */
    async function leaking(
      secret: string,
      leak: (sink: ImportSink, request: ImportReadRequest) => Promise<unknown> | unknown,
      overrides: Record<string, unknown> = {},
      check: Partial<ImportCheckResult> = {},
    ) {
      const reported: unknown[] = [];
      const importer = resumable(
        async (request, sink) => {
          await request.credentials('token');
          await leak(sink, request);
          return finished('resumable');
        },
        {
          check: async (request) => {
            await request.credentials('token');
            return { ...checkResult('resumable'), ...check };
          },
        },
      );
      const run = prepare({
        importer,
        credentials: async () => secret,
        onFailure: (failure: ImportDiagnostic) => {
          reported.push(failure);
        },
        ...overrides,
      });
      const error = await run.then(
        () => undefined,
        (failure: ImportBundleError) => failure,
      );
      expect(error?.code).toBe('import.bundle.invalid_schema');
      expect(JSON.stringify([error, error?.context, reported])).not.toContain(secret);
      expect(existsSync(join(out, 'manifest.json'))).toBe(false);
      if (existsSync(out)) expect(await everyByte(out)).not.toContain(secret);
    }

    const bodyLeak = (text: string) => async (sink: ImportSink) => {
      await sink.record(page('p1'));
      await sink.record(revision('p1', `see ${text} here`));
    };

    it.each<[string, (sink: ImportSink) => Promise<unknown> | unknown]>([
      ['a record body', bodyLeak(SECRET)],
      ['a record title', (sink) => sink.record(page('p1', SECRET))],
      ['a source reference', (sink) => sink.record(page(SECRET))],
      ['a sync diagnostic', (sink) => sink.diagnostic(diagnostic('d', { message: SECRET }))],
      ['a checkpoint value', (sink) => sink.checkpoint({ ...state(1), cursor: SECRET as never })],
      ['a checkpoint key', (sink) => sink.checkpoint({ ...state(1), extensions: { [SECRET]: true } })],
    ])('refuses a known credential in %s', async (_label, leak) => {
      await leaking(SECRET, leak);
    });

    it('refuses a known credential in the terminal diagnostics', async () => {
      const importer = fake(async (request) => {
        await request.credentials('token');
        return { ...finished(), diagnostics: [diagnostic('d', { message: SECRET })] };
      });
      await expect(prepare({ importer, credentials: async () => SECRET })).rejects.toEqual(code('import.bundle.invalid_schema'));
      expect(await everyByte(out)).not.toContain(SECRET);
    });

    it.each<[string, Record<string, unknown>, Partial<ImportCheckResult>]>([
      ['the selection', { selection: { token: SECRET } }, {}],
      ['a decision', { decisions: [{ diagnostic: 'd', action: 'exclude-from-selection', reason: SECRET }] }, {}],
      ['the source metadata', {}, { source: { instance: SECRET, dataset: 'ds' } }],
      ['a check diagnostic', {}, { diagnostics: [diagnostic('d', { message: SECRET })] }],
    ])('refuses a known credential in %s', async (_label, options, check) => {
      const onCheck = jest.fn();
      await leaking(SECRET, () => {}, { ...options, onCheck }, check);
      expect(onCheck).not.toHaveBeenCalled();
    });

    it.each([
      ['the encodeURIComponent form', 'p@ss w/rd', encodeURIComponent('p@ss w/rd')],
      ['a canonical ref of x!y', 'x!y', encodeBundleRef('page', 'x!y')],
      ['a canonical ref of tok!en/part', 'tok!en/part', encodeBundleRef('person', 'tok!en/part')],
      ['a sourceId segment of p@ss!word', 'p@ss!word', `id=${encodeBundleRef('page', 'p@ss!word').slice('page/'.length)}`],
    ])('refuses %s', async (_label, secret, written) => {
      await leaking(secret, bodyLeak(written));
    });

    it('refuses an all-digit credential written as a number', async () => {
      await leaking('123456789', (sink) => sink.checkpoint({ ...state(1), extensions: { n: 123456789 } }));
      await rm(out, { recursive: true, force: true });
      await leaking('123456789', (sink) =>
        sink.record(
          diagnostic('d', {
            sourceRef: encodeBundleRef('revision', 'r'),
            scope: 'entity',
            location: { start: 123456789, end: 123456790, unit: 'utf16' },
          }),
        ),
      );
    });

    it.each([
      ['between two chunks', 3],
      ['across an I/O chunk boundary', IMPORT_LIMITS.ioChunkBytes - 3],
    ])('refuses a credential split %s of a blob', async (_label, at) => {
      const content = Buffer.concat([Buffer.alloc(at, 'a'), Buffer.from(SECRET), Buffer.from('b')]);
      await leaking(SECRET, (sink) =>
        sink.blob(
          (async function* () {
            if (at > IMPORT_LIMITS.ioChunkBytes / 2) yield content;
            else {
              yield content.subarray(0, at + 4);
              yield content.subarray(at + 4);
            }
          })(),
        ),
      );
      expect(await readdir(join(out, 'blobs', 'sha256'))).toEqual([]);
    });

    it('stores the bytes it checked, not what the adapter writes into its buffer afterwards', async () => {
      const buffer = Buffer.alloc(IMPORT_LIMITS.ioChunkBytes * 3, 'a');
      const original = Buffer.from(buffer);
      const importer = fake(async (request, sink) => {
        await request.credentials('token');
        await sink.blob(
          (async function* () {
            setImmediate(() => buffer.fill(SECRET));
            yield buffer;
          })(),
        );
        return finished();
      });

      const sealed = await prepare({ importer, credentials: async () => SECRET });

      expect(sealed.manifest.blobs).toEqual([{ sha256: sha256Hex(original), size: original.length }]);
    });

    it('keeps a raw exception out of the error and the report', async () => {
      const reported: unknown[] = [];
      const logged = (['log', 'warn', 'error'] as const).map((level) => jest.spyOn(console, level));
      const importer = fake(async (request) => {
        throw Object.assign(new Error(`401 for ${await request.credentials('token')}`), { cause: SECRET });
      });

      const error = await prepare({
        importer,
        credentials: async () => SECRET,
        onFailure: (failure: ImportDiagnostic) => {
          reported.push(failure);
        },
      }).then(
        () => undefined,
        (failure: Error & { cause?: unknown }) => failure,
      );

      expect(JSON.stringify([error?.message, error?.stack, error?.cause ?? null, reported])).not.toContain(SECRET);
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    });
  });
});

describe('bounded queues and streaming', () => {
  const rejects = async (read: Read, expected: string) => {
    await expect(prepare({ importer: fake(read) })).rejects.toEqual(code(expected));
  };

  it('limits the diagnostic buffer', async () => {
    let sent = 0;
    await rejects(async (_request, sink) => {
      for (; sent < 5_000; sent++) sink.diagnostic(diagnostic(`d${sent}`));
      return finished();
    }, 'import.bound.exceeded');
    expect(sent).toBeLessThan(5_000);
  });

  it('limits the checkpoint state and the result', async () => {
    const importer = resumable(async (_request, sink) => {
      await sink.checkpoint({ ...state(1), cursor: 'x'.repeat(IMPORT_LIMITS.checkpointStateBytes) });
      return finished('resumable');
    });
    await expect(prepare({ importer })).rejects.toEqual(code('import.bound.exceeded'));
    await rm(out, { recursive: true, force: true });
    await rejects(async () => ({ ...finished(), gaps: new Array(IMPORT_LIMITS.manifestJsonNodes).fill('g') }), 'import.bound.exceeded');
  });

  it.each([
    ['more than 32 names', 33, 'v'],
    ['more bytes than a selection', 2, 'v'.repeat(IMPORT_LIMITS.selectionBytes)],
  ])('limits credentials: %s', async (_label, names, value) => {
    const importer = fake(async (request) => {
      for (let i = 0; i < names; i++) await request.credentials(`name-${i}`);
      return finished();
    });
    await expect(prepare({ importer, credentials: async (name: string) => `${name}${value}` })).rejects.toEqual(code('import.bound.exceeded'));
  });

  it.each<[string, () => unknown, string]>([
    ['a non-bytes chunk', () => 'text', 'import.bundle.invalid_schema'],
    ['a single oversized chunk', () => Buffer.alloc(IMPORT_LIMITS.blobBytes + 1), 'import.bound.exceeded'],
  ])('refuses %s before the writer gets it', async (_label, chunk, expected) => {
    await rejects(async (_request, sink) => {
      await sink.blob(
        (async function* () {
          yield chunk() as Uint8Array;
        })(),
      );
      return finished();
    }, expected);
    expect(await readdir(join(out, 'blobs', 'sha256'))).toEqual([]);
  });

  it('pulls a large blob one chunk at a time and stops at the limit', async () => {
    const chunk = Buffer.alloc(1024 * 1024);
    const behind: number[] = [];
    let pulled = 0;
    let closed = false;
    await rejects(async (_request, sink) => {
      await sink.blob(
        (async function* () {
          try {
            for (;;) {
              behind.push(pulled * chunk.length - (await stat(join(out, '.preparing', 'blob.tmp'))).size);
              pulled += 1;
              yield chunk;
            }
          } finally {
            closed = true;
          }
        })(),
      );
      return finished();
    }, 'import.bound.exceeded');

    expect(pulled).toBe(IMPORT_LIMITS.blobBytes / chunk.length + 1);
    expect(Math.max(...behind)).toBe(0);
    expect(closed).toBe(true);
  });

  it('takes the record as it was when the call was made', async () => {
    await prepare({
      importer: fake(async (_request, sink) => {
        const record = page('p1') as Extract<ImportRecord, { kind: 'page' }>;
        const pending = sink.record(record);
        record.title = 'changed';
        await pending;
        await sink.record(revision('p1'));
        return finished();
      }),
    });

    expect((await recordsOf('page')).map((value) => value.title)).toEqual(['p1']);
  });

  it('ignores a selection the adapter changes', async () => {
    const selection = { space: 'a' };
    const sealed = await prepare({
      selection,
      importer: fake(async (request, sink) => {
        (request.selection as { [key: string]: JsonValue }).space = 'b';
        selection.space = 'c';
        await sendPage(sink, 'p1');
        return finished();
      }),
    });

    expect(sealed.manifest.extraction.selection).toEqual({ space: 'a' });
  });
});
