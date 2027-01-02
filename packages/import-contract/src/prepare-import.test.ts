import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withoutFsync } from './__fixtures__/build-bundles';
import { validateBundleCandidate } from './bundle-validator';
import type { BundleCandidateValidator } from './bundle-writer';
import { ImportBundleError } from './errors';
import { type ImportCapability, type ImportReadRequest, type ImportSink, ImportSourceFailureError } from './importer';
import { inspectImporter, type ImportPreparationOptions, prepareImport } from './prepare-import';
import { createImportTrialCollector, type ImportTrialCollector } from './trial-report';

const importer = (overrides: Record<string, unknown> = {}): ImportCapability =>
  ({
    sourceKind: 'fake',
    adapter: { name: 'fake-adapter', version: '1' },
    contractVersions: ['1.0'],
    inputs: ['directory'],
    check: async () => Promise.reject(new Error('not called')),
    read: async () => Promise.reject(new Error('not called')),
    ...overrides,
  }) as ImportCapability;

const prepareWith = (descriptor: unknown) =>
  prepareImport({
    mode: 'new',
    dir: '/nonexistent/bundle',
    importer: descriptor as ImportCapability,
    input: { kind: 'directory', locator: '/nonexistent/input' },
    credentials: async () => undefined,
    validateCandidate: async () => {},
  });

const codeOf = (code: string) => new ImportBundleError(code as ImportBundleError['code']);

describe('inspectImporter', () => {
  test('returns the metadata of a descriptor of this version', () => {
    expect(inspectImporter(importer({ inputs: ['api', 'directory'] }))).toMatchObject({
      compatible: true,
      sourceKind: 'fake',
      adapter: { name: 'fake-adapter', version: '1' },
      contractVersions: ['1.0'],
      inputs: ['api', 'directory'],
    });
  });

  test('a descriptor of another version is reported, and prepareImport refuses it', async () => {
    const other = importer({ contractVersions: ['2.0'] });
    expect(inspectImporter(other)).toMatchObject({ compatible: false, contractVersions: ['2.0'] });
    await expect(prepareWith(other)).rejects.toEqual(codeOf('import.bundle.unsupported_schema_version'));
  });

  test.each<[string, unknown]>([
    ['not an object', 'fake'],
    ['no check', importer({ check: undefined })],
    ['no read', importer({ read: 1 })],
    ['a blank source kind', importer({ sourceKind: '' })],
    ['no contract version', importer({ contractVersions: [] })],
    ['a duplicate contract version', importer({ contractVersions: ['1.0', '1.0'] })],
    ['a version with a leading zero', importer({ contractVersions: ['01.0'] })],
    ['no input kind', importer({ inputs: [] })],
    ['an unknown input kind', importer({ inputs: ['ftp'] })],
  ])('refuses %s', async (_name, descriptor) => {
    expect(() => inspectImporter(descriptor)).toThrow(expect.objectContaining({ code: 'import.bundle.invalid_schema' }));
    await expect(prepareWith(descriptor)).rejects.toEqual(codeOf('import.bundle.invalid_schema'));
  });

  test('an undefined field of the adapter keeps its own code', async () => {
    const descriptor = importer({ adapter: { name: 'a', version: '1', extra: 1 } });
    expect(() => inspectImporter(descriptor)).toThrow(expect.objectContaining({ code: 'import.bundle.unknown_field' }));
    await expect(prepareWith(descriptor)).rejects.toEqual(codeOf('import.bundle.unknown_field'));
  });
});

describe('the observation of a preparation', () => {
  const roots: string[] = [];
  const directory = async () => {
    const root = await mkdtemp(join(tmpdir(), 'prepare-trial-'));
    roots.push(root);
    return join(root, 'bundle');
  };
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  const capabilities = {
    pages: { permissions: 'complete', history: 'available' },
    attachments: { permissions: 'complete' },
    consistency: { snapshot: 'point-in-time', basis: ['copy'] },
    checkpoint: 'none',
  };
  const note = (id: string, code: string) => ({
    kind: 'diagnostic' as const,
    id,
    code,
    message: 'note',
    severity: 'info' as const,
    information: 'none' as const,
    subject: 'other' as const,
    scope: 'selection' as const,
    disposition: 'info' as const,
    decisionScope: 'none' as const,
  });
  const checked = { source: { instance: 'i', dataset: 'd' }, capabilities, diagnostics: [] };
  const finished = { capabilities, gaps: [], zeroWork: false };

  const fake = (overrides: { check?: (request: any) => Promise<unknown>; read?: (request: ImportReadRequest, sink: ImportSink) => Promise<unknown> } = {}) =>
    ({
      sourceKind: 'fake',
      adapter: { name: 'fake-adapter', version: '1' },
      contractVersions: ['1.0'],
      inputs: ['api'],
      observation: { diagnostics: ['import.fake.note'], kinds: { block: ['p'] }, requests: ['list'] },
      check: overrides.check ?? (async () => checked),
      read: overrides.read ?? (async () => finished),
    }) as unknown as ImportCapability;

  const run = async (
    importer: ImportCapability,
    overrides: Record<string, unknown> = {},
    validateCandidate: BundleCandidateValidator = async () => {},
  ): Promise<{ trial: ImportTrialCollector; failure: ImportBundleError | null }> => {
    const trial = createImportTrialCollector();
    trial.allowDeclarations();
    const options = {
      mode: 'new',
      dir: await directory(),
      importer,
      input: { kind: 'api', locator: 'https://api.example.test/' },
      credentials: async () => 'token-99',
      validateCandidate,
      trial,
      ...overrides,
    } as unknown as ImportPreparationOptions;
    try {
      await withoutFsync(() => prepareImport(options));
      return { trial, failure: null };
    } catch (error) {
      return { trial, failure: error as ImportBundleError };
    }
  };

  test('without a trial the request of check and read has the same keys as before', async () => {
    const keys: string[][] = [];
    const importer = fake({
      check: async (request) => {
        keys.push(Object.keys(request));
        return checked;
      },
      read: async (request) => {
        keys.push(Object.keys(request));
        return finished;
      },
    });
    await run(importer, { trial: undefined });
    const common = ['input', 'selection', 'contractVersion', 'credentials', 'signal', 'limits'];
    expect(keys).toEqual([common, [...common, 'source', 'checkpoint']]);
    keys.length = 0;
    await run(importer);
    expect(keys.map((list) => list.includes('observe'))).toEqual([true, true]);
  });

  test('records the stages, the counts and the codes of a run', async () => {
    const stored: Array<(event: unknown) => void> = [];
    const { trial, failure } = await run(
      fake({
        check: async ({ observe }) => {
          stored.push(observe);
          observe({ type: 'phase', phase: 'list' });
          return { ...checked, diagnostics: [note('c1', 'import.fake.note'), note('c2', 'import.fake.secret')] };
        },
        read: async (request, sink) => {
          // The channel of `check` is closed by now.
          stored[0]({ type: 'phase', phase: 'verify' });
          request.observe?.({ type: 'phase', phase: 'content' });
          request.observe?.({ type: 'convert', category: 'block', kind: 'p', result: 'converted' });
          await sink.record(note('r1', 'import.fake.note'));
          await sink.blob(
            (async function* () {
              yield new Uint8Array([1]);
            })(),
          );
          sink.diagnostic(note('r2', 'import.fake.note'));
          return { ...finished, diagnostics: [note('r3', 'import.fake.note')] };
        },
      }),
    );
    expect(failure).toBeNull();
    const snapshot = trial.snapshot();
    expect(snapshot.stage).toBe('done');
    expect(snapshot.stages.map((s) => s.stage).sort()).toEqual(['check', 'done', 'read', 'seal', 'setup', 'validate']);
    expect(snapshot.phases.map((p) => p.phase)).toEqual(['content', 'list']);
    expect(snapshot.records.diagnostic).toBe(3);
    expect(snapshot.blobs).toBe(1);
    expect(snapshot.diagnostics).toEqual([{ code: 'import.fake.note', count: 3 }]);
    expect(snapshot.checkDiagnostics).toEqual([
      { code: 'import.fake.note', count: 1 },
      { code: 'other', count: 1 },
    ]);
    expect(snapshot.conversions).toEqual([{ category: 'block', kind: 'p', result: 'converted', count: 1 }]);
    expect(snapshot.crash).toBeNull();
  });

  test('stops at the stage that failed', async () => {
    const blocking = await run(
      fake({
        check: async () => ({
          ...checked,
          source: null,
          diagnostics: [{ ...note('b', 'import.source.access_denied'), disposition: 'blocking', severity: 'blocking' }],
        }),
      }),
    );
    expect(blocking.trial.snapshot().stage).toBe('check');

    const occupied = await directory();
    await writeFile(occupied, 'a file');
    expect((await run(fake(), { dir: occupied })).trial.snapshot().stage).toBe('check');

    expect((await run(fake(), { mode: 'resume' })).trial.snapshot().stage).toBe('check');

    const dir = await directory();
    const physical = await run(
      fake({
        read: async () => {
          await writeFile(join(dir, 'stray'), 'x');
          return finished;
        },
      }),
      { dir },
    );
    expect(physical.failure).not.toBeNull();
    expect(physical.trial.snapshot().stage).toBe('validate');

    const refused = await run(fake(), {}, async () => {
      throw new ImportBundleError('import.bundle.incomplete');
    });
    expect(refused.trial.snapshot().stage).toBe('validate');
  });

  test('records the stages of --recover-seal', async () => {
    const dir = await directory();
    await run(fake(), { dir }, validateBundleCandidate);
    await rename(join(dir, 'manifest.json'), join(dir, 'manifest.tmp'));
    const refused = await run(fake(), { mode: 'recover-seal', dir }, async () => {
      throw new ImportBundleError('import.bundle.incomplete');
    });
    expect(refused.trial.snapshot().stage).toBe('validate');
    const recovered = await run(fake(), { mode: 'recover-seal', dir }, validateBundleCandidate);
    expect(recovered.failure).toBeNull();
    expect(recovered.trial.snapshot().stages.map((s) => s.stage)).toEqual(['done', 'seal', 'setup', 'validate']);
  });

  test.each<[string, Parameters<typeof fake>[0]]>([
    [
      'check',
      {
        check: async () => {
          throw new TypeError('boom');
        },
      },
    ],
    [
      'read',
      {
        read: async () => {
          throw new TypeError('boom');
        },
      },
    ],
    [
      'the iterator of a blob',
      {
        read: async (_request, sink) => {
          await sink.blob(
            (async function* (): AsyncGenerator<Uint8Array> {
              throw new TypeError('boom');
            })(),
          );
          return finished;
        },
      },
    ],
  ])('notes the crash of %s', async (_name, overrides) => {
    const { trial, failure } = await run(fake(overrides));
    expect(failure).toMatchObject({ code: 'import.bundle.incomplete' });
    expect(trial.snapshot().crash).toMatchObject({ error: 'TypeError' });
  });

  test('notes no crash for a source failure, an SDK failure or an interruption', async () => {
    const failing = await run(
      fake({
        read: async () => {
          throw new ImportSourceFailureError('import.source.changed');
        },
      }),
    );
    expect(failing.trial.snapshot().crash).toBeNull();

    const earlier = await run(
      fake({
        read: async (_request, sink) => {
          await sink.record({ kind: 'page' } as never).catch(() => {});
          throw new TypeError('after');
        },
      }),
    );
    expect(earlier.failure).toMatchObject({ code: 'import.bundle.invalid_schema' });
    expect(earlier.trial.snapshot().crash).toBeNull();

    const abort = new AbortController();
    const interrupted = await run(
      fake({
        read: async () => {
          abort.abort();
          throw new TypeError('aborted');
        },
      }),
      { signal: abort.signal },
    );
    expect(interrupted.failure).toMatchObject({ code: 'import.bundle.aborted' });
    expect(interrupted.trial.snapshot().crash).toBeNull();
  });

  test('drops the names that hold a credential the run used', async () => {
    const { trial } = await run(
      fake({
        read: async ({ credentials, observe }) => {
          const token = await credentials('token');
          observe?.({ type: 'convert', category: 'block', kind: `a-${token}`, result: 'unsupported' });
          observe?.({ type: 'convert', category: 'block', kind: 'plain', result: 'unsupported' });
          return finished;
        },
      }),
    );
    expect(trial.unlisted()).toEqual([{ category: 'block', kind: 'plain' }]);
  });
});
