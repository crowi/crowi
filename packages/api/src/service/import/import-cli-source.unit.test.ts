/**
 * `crowi-admin import` on the source side, against a temporary runner project: a copy of the test source plugin beside
 * the default plugins. No database is used.
 */
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ValidationReport } from '@crowi/import-contract';
import { withoutFsync } from '../../../../import-contract/src/__fixtures__/build-bundles';
import {
  executeImportSource,
  type ImportSourceCommand,
  type ImportSourceContext,
  outcomeOfCode,
  outcomeOfPrepareFailure,
  outcomeOfReport,
  parseCredentials,
  projectCheckReport,
} from './import-cli-source';
import { nextForCode, nextText } from './import-cli-text';
import { projectValidationReport } from './plan-report';

const SOURCE = '@crowi/plugin-import-test-source';
const DEFAULT_PLUGINS = ['@crowi/plugin-storage-local', '@crowi/plugin-search-mongo', '@crowi/plugin-mail-smtp'];
const FIXTURE = path.join(__dirname, '../../test/fixtures/import-test-source');
const RUNNER_MODULES = path.join(__dirname, '../../../../../apps/crowi-runner/node_modules');

const roots: string[] = [];

/** A runner project listing the plugins of `extra` (name → entry source) after the default ones. */
async function project(extra: Record<string, string | null> = { [SOURCE]: null }): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'import-cli-source-'));
  roots.push(root);
  await mkdir(path.join(root, 'node_modules/@crowi'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'crowi.config.json'), JSON.stringify({ plugins: Object.keys(extra) }));
  for (const name of DEFAULT_PLUGINS) await symlink(path.join(RUNNER_MODULES, name), path.join(root, 'node_modules', name));
  for (const [name, source] of Object.entries(extra)) {
    const dir = path.join(root, 'node_modules', name);
    if (source === null) await cp(FIXTURE, dir, { recursive: true });
    else {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'index.js'), source);
    }
  }
  return root;
}

const plugin = (name: string, importer: string) => `
const run = async () => { throw new Error('not called'); };
module.exports.default = { name: ${JSON.stringify(name)}, version: '1.0.0', importer: ${importer} };
`;

const descriptor = (rest: string) => `{ sourceKind: 'other', adapter: { name: 'a', version: '1' }, inputs: ['api'], check: run, read: run, ${rest} }`;

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

const context = (cwd: string, overrides: Partial<ImportSourceContext> = {}): ImportSourceContext => ({
  cwd,
  env: {},
  signal: new AbortController().signal,
  progress: () => undefined,
  ...overrides,
});

/** Sealing a bundle takes dozens of fsyncs, which on a busy disk add up to seconds. */
const execute: typeof executeImportSource = (command, run) => withoutFsync(() => executeImportSource(command, run));

const common = { json: true, lang: 'en' as const };

const prepare = (cwd: string, overrides: Record<string, unknown> = {}): ImportSourceCommand => ({
  ...common,
  action: 'prepare',
  mode: 'new',
  source: SOURCE,
  dir: path.join(cwd, 'out'),
  inputKind: 'directory',
  // Not an ancestor of `dir`: the SDK refuses an output inside the input.
  input: path.join(cwd, 'input'),
  ...overrides,
});

describe('import sources', () => {
  test('lists the importers, marks an unsupported version and leaves other plugins out', async () => {
    const root = await project({ [SOURCE]: null, 'future-source': plugin('future-source', descriptor("contractVersions: ['2.0']")) });
    const { output, humanText } = await execute({ ...common, action: 'sources' }, context(root));
    expect(output).toMatchObject({ outcome: 'done', code: 'import.cli.done' });
    expect(output.report).toEqual({
      sources: [
        expect.objectContaining({ name: SOURCE, sourceKind: 'test', inputs: ['directory', 'api'], compatible: true }),
        expect.objectContaining({ name: 'future-source', contractVersions: ['2.0'], compatible: false }),
      ],
    });
    expect(humanText).toContain('future-source (other)');
    expect(humanText).toContain('not supported by this Crowi');
  });

  test('a descriptor that does not fit fails the command', async () => {
    const root = await project({ 'broken-source': plugin('broken-source', descriptor('contractVersions: []')) });
    for (const [lang, next] of [
      ['en', 'Next: Check the source plugins listed in crowi.config.json and their versions'],
      ['ja', '次に行うこと: crowi.config.json に記載した取り込み元の plugin とそのバージョンを確かめ'],
    ] as const) {
      const { output, humanText } = await execute({ ...common, lang, action: 'sources' }, context(root));
      expect(output).toMatchObject({ outcome: 'invalid', code: 'import.bundle.invalid_schema', report: null });
      expect(humanText).toContain(next);
      expect(humanText).not.toContain('prepare');
    }
  });

  test('no source is a normal result that says what to add', async () => {
    const { output, humanText } = await execute({ ...common, action: 'sources' }, context(await project({})));
    expect(output).toMatchObject({ outcome: 'done', report: { sources: [] } });
    expect(humanText).toContain('Next: ');
  });

  test('a plugin that cannot be loaded fails without its message', async () => {
    const root = await project({ 'throwing-plugin': "throw new Error('SENTINEL-load');" });
    const { output, humanText } = await execute({ ...common, action: 'sources' }, context(root));
    expect(output).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
    expect(JSON.stringify(output) + humanText).not.toContain('SENTINEL');
  });
});

describe('import prepare', () => {
  let root: string;
  const selectionFile = async (mode: string) => {
    const file = path.join(root, `selection-${mode}.json`);
    await writeFile(file, JSON.stringify({ mode }));
    return file;
  };
  beforeAll(async () => {
    root = await project();
    await mkdir(path.join(root, 'input'));
  });

  test('a blocking loss gives its decision, which a new extraction takes', async () => {
    const selection = await selectionFile('blocking');
    const first = await execute(prepare(root, { dir: path.join(root, 'blocked'), selectionFile: selection }), context(root));
    expect(first.output).toMatchObject({
      outcome: 'invalid',
      code: 'import.validation.blocking_decision_missing',
      report: {
        failure: { diagnosticId: 'core:prepare-failed', code: 'import.validation.blocking_decision_missing' },
        extractionRequirements: [{ diagnosticId: 'test:excluded', allowedActions: ['exclude-from-selection'] }],
        extractionRequirementsTruncated: false,
        validation: { status: 'invalid' },
      },
    });
    expect(first.humanText).toContain('test:excluded: exclude-from-selection');
    expect(first.humanText).toContain('--decisions');
    expect(JSON.stringify(first.output) + first.humanText).not.toContain('SENTINEL');

    const decisions = path.join(root, 'decisions.json');
    await writeFile(decisions, JSON.stringify([{ diagnostic: 'test:excluded', action: 'exclude-from-selection', reason: 'not needed' }]));
    const second = await execute(prepare(root, { dir: path.join(root, 'decided'), selectionFile: selection, decisionsFile: decisions }), context(root));
    expect(second.output).toMatchObject({
      outcome: 'done',
      report: { bundleDigest: expect.stringMatching(/^[0-9a-f]{64}$/), diagnosticCountsByCode: [{ code: 'import.test.excluded', count: 1 }] },
    });
  });

  test('a failed check keeps the codes of its diagnostics and no report', async () => {
    const { output } = await execute(prepare(root, { dir: path.join(root, 'denied'), selectionFile: await selectionFile('check-blocked') }), context(root));
    expect(output).toMatchObject({
      outcome: 'failed',
      code: 'import.source.access_denied',
      report: { checkDiagnostics: [{ id: 'test:denied', code: 'import.source.access_denied', disposition: 'blocking' }], validation: null },
    });
  });

  test.each([
    ['an unknown source', { source: 'no-such-plugin' }, 'invalid', 'import.cli.invalid_input'],
    ['a source without an importer', { source: DEFAULT_PLUGINS[0] }, 'invalid', 'import.cli.invalid_input'],
    ['an input kind the source does not take', { inputKind: 'archive' }, 'invalid', 'import.bundle.invalid_schema'],
    ['a selection file that is not there', { selectionFile: 'missing.json' }, 'invalid', 'import.cli.invalid_input'],
    ['a selection file that is a directory', { selectionFile: '.' }, 'invalid', 'import.cli.invalid_input'],
  ])('refuses %s', async (_name, overrides, outcome, code) => {
    const { output, humanText } = await execute(prepare(root, { dir: path.join(root, 'refused'), ...overrides }), context(root));
    expect(output).toMatchObject({ outcome, code });
    expect(humanText).toContain('Next: ');
  });

  test.each(['selectionFile', 'decisionsFile'])('a %s that is not JSON points at that file', async (option) => {
    const broken = path.join(root, 'broken.json');
    await writeFile(broken, '{SENTINEL');
    for (const [lang, next] of [
      ['en', 'Next: Check that the file given to --selection or --decisions'],
      ['ja', '次に行うこと: --selection や --decisions に指定した file'],
    ] as const) {
      const command = { ...prepare(root, { dir: path.join(root, 'broken-input'), [option]: broken }), lang };
      const { output, humanText } = await execute(command, context(root));
      expect(output).toMatchObject({ outcome: 'invalid', code: 'import.bundle.invalid_schema' });
      expect(humanText).toContain(next);
      expect(humanText).not.toContain('SENTINEL');
    }
  });

  test('a source that throws while reading points at the source and the input, not at a checked bundle', async () => {
    const selection = await selectionFile('read-throws');
    for (const [lang, next] of [
      ['en', 'Next: Check the source plugin and its version, --input and --selection.'],
      ['ja', '次に行うこと: 取り込み元の plugin とそのバージョン、--input、--selection を確かめてください。'],
    ] as const) {
      const command = { ...prepare(root, { dir: path.join(root, `thrown-${lang}`), selectionFile: selection }), lang };
      const { output, humanText } = await execute(command, context(root, { credentials: async () => 'token' }));
      expect(output).toMatchObject({ outcome: 'failed', code: 'import.bundle.incomplete' });
      expect(humanText).toContain(next);
    }
  });

  test('an input that cannot be read offers --resume only while a checkpoint remains', () => {
    const next = nextForCode('import.source.unavailable');
    expect(nextText(next, 'en')).toContain('If a checkpoint remains, run the same command with --resume; otherwise use a new --out');
    expect(nextText(next, 'ja')).toContain('checkpoint が残っていれば同じコマンドに --resume を付けて実行し、残っていなければ新しい --out');
  });

  test.each([
    ['import.bundle.unknown_field', (raw: string) => raw.replace(/\}(\n?)$/, ',"zzz":1}$1')],
    ['import.bundle.noncanonical', (raw: string) => `${raw} `],
  ])('a candidate refused as %s points at a new --out, not at options --recover-seal refuses', async (code, damage) => {
    const dir = path.join(root, code);
    const decisions = path.join(root, `${code}.json`);
    await writeFile(decisions, JSON.stringify([{ diagnostic: 'test:excluded', action: 'exclude-from-selection', reason: 'not needed' }]));
    const selection = await selectionFile('blocking');
    const sealed = await execute(prepare(root, { dir, selectionFile: selection, decisionsFile: decisions }), context(root));
    expect(sealed.output.outcome).toBe('done');
    const candidate = path.join(dir, 'manifest.tmp');
    await rename(path.join(dir, 'manifest.json'), candidate);
    await writeFile(candidate, damage(await readFile(candidate, 'utf8')));
    for (const [lang, next] of [
      ['en', 'Next: The candidate in this directory cannot be published. Run prepare again with a new --out.'],
      ['ja', '次に行うこと: この directory の候補は公開できません。新しい --out を指定して prepare をやり直してください。'],
    ] as const) {
      const { output, humanText } = await execute({ json: false, lang, action: 'prepare', mode: 'recover-seal', dir }, context(root));
      expect(output.code).toBe(code);
      expect(humanText).toContain(next);
    }
  });

  test('a selection file over its limit is refused without being parsed', async () => {
    const big = path.join(root, 'big.json');
    await writeFile(big, `{"a":"${'x'.repeat(70 * 1024)}"}`);
    const { output } = await execute(prepare(root, { selectionFile: big }), context(root));
    expect(output).toMatchObject({ outcome: 'invalid', code: 'import.bound.exceeded' });
  });

  test('an abort before the plugins load is an interruption', async () => {
    const controller = new AbortController();
    controller.abort();
    const { output } = await execute(prepare(root, { dir: path.join(root, 'aborted') }), context(root, { signal: controller.signal }));
    expect(output).toMatchObject({ outcome: 'interrupted', code: 'import.bundle.aborted' });
  });
});

describe('credentials', () => {
  const bytes = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 'v']));

  test('a flat object of strings within the limits is read', () => {
    expect(parseCredentials(bytes({ token: 'abc', other: '' }))).toEqual({ token: 'abc', other: '' });
    expect(Object.keys(parseCredentials(bytes(many(32))))).toHaveLength(32);
    expect(parseCredentials(bytes({ ['n'.repeat(1024)]: 'v'.repeat(64 * 1024) }))).toBeTruthy();
  });

  test.each<[string, Buffer]>([
    ['a repeated key', bytes('{"a":"1","a":"2"}')],
    ['a lone surrogate', bytes('{"a":"\\ud800"}')],
    ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x22, 0x22, 0x7d])],
    ['a number', bytes({ a: 1 })],
    ['a nested object', bytes({ a: { b: 'c' } })],
    ['an array', bytes(['a'])],
    ['a string', bytes('"a"')],
    ['33 names', bytes(many(33))],
    ['an empty name', bytes({ '': 'v' })],
    ['a name over 1 KiB', bytes({ ['n'.repeat(1025)]: 'v' })],
    ['values over 64 KiB', bytes({ a: 'v'.repeat(40 * 1024), b: 'v'.repeat(30 * 1024) })],
    ['bytes over 1 MiB', bytes(`{"a":"${'v'.repeat(1024 * 1024)}"}`)],
  ])('%s is refused', (_name, input) => {
    expect(() => parseCredentials(input)).toThrow();
  });
});

describe('exit classification', () => {
  test.each([
    ['import.bundle.io', 'failed'],
    ['import.bundle.incomplete', 'failed'],
    ['import.bundle.state', 'failed'],
    ['import.bundle.seal_uncertain', 'failed'],
    ['import.source.changed', 'failed'],
    ['import.source.read_failed', 'failed'],
    ['import.source.access_denied', 'failed'],
    ['import.source.invalid_response', 'failed'],
    ['import.cli.failed', 'failed'],
    ['import.unknown', 'failed'],
    ['import.bundle.aborted', 'interrupted'],
    ['import.bundle.layout', 'invalid'],
    ['import.ref.invalid', 'invalid'],
    ['import.bound.exceeded', 'invalid'],
    ['import.checkpoint.unsupported', 'invalid'],
    ['import.source.no_pages', 'invalid'],
    ['import.input.output_overlap', 'invalid'],
    ['import.link.overlap', 'invalid'],
    ['import.revision.order', 'invalid'],
    ['import.validation.duplicate_ref', 'invalid'],
  ])('%s is %s', (code, outcome) => {
    expect(outcomeOfCode(code)).toBe(outcome);
  });

  const report = (...codes: string[]) =>
    ({ status: codes.length ? 'invalid' : 'valid', issues: codes.map((code) => ({ code })) }) as unknown as ValidationReport;
  const invalidCode = 'import.validation.duplicate_ref';
  const invalidReport = () => ({ ...report(), status: 'invalid' }) as ValidationReport;

  test('one failing issue among others decides; no issue is a failure', () => {
    expect(outcomeOfReport(report(invalidCode, invalidCode))).toBe('invalid');
    expect(outcomeOfReport(report(invalidCode, 'import.bundle.io'))).toBe('failed');
    expect(outcomeOfReport(invalidReport())).toBe('failed');
  });

  test('the final error of the SDK decides unless it is the first finding', () => {
    expect(outcomeOfPrepareFailure(invalidCode, report(invalidCode, 'import.bundle.io'))).toBe('failed');
    expect(outcomeOfPrepareFailure(invalidCode, report(invalidCode))).toBe('invalid');
    expect(outcomeOfPrepareFailure('import.bundle.seal_uncertain', report(invalidCode))).toBe('failed');
    expect(outcomeOfPrepareFailure('import.bundle.layout', report())).toBe('invalid');
    expect(outcomeOfPrepareFailure('import.bundle.incomplete', invalidReport())).toBe('failed');
    expect(outcomeOfPrepareFailure('import.source.no_pages', null)).toBe('invalid');
    expect(outcomeOfPrepareFailure('import.bundle.aborted', report(invalidCode))).toBe('interrupted');
  });

  test('the report is the projection of the plan report with the extraction requirements added', () => {
    const summary = {
      id: 'd',
      code: 'import.test.x',
      severity: 'warning',
      disposition: 'info',
      decisionScope: 'none',
      subject: 'other',
      scope: 'selection',
      location: { start: 1, end: 2, unit: 'utf16' },
      message: 'SENTINEL-message',
    };
    const full = {
      status: 'invalid',
      phase: 'whole',
      issues: [{ code: invalidCode, message: 'SENTINEL-issue', context: { ref: 'page/a', field: 'ref', sha256: 'SENTINEL-sha', offset: 3 } }],
      issueCount: 1,
      issuesTruncated: false,
      diagnosticCountsComplete: true,
      diagnosticCountsByCode: [{ code: 'import.test.x', count: 1 }],
      warnings: [summary],
      warningCount: 1,
      warningsTruncated: false,
      losses: [summary],
      lossCount: 1,
      lossesTruncated: false,
      requiredDecisions: [summary],
      requiredDecisionCount: 1,
      acceptedExtractionDecisions: [{ ...summary, action: 'accept-conversion-loss' }],
      acceptedExtractionDecisionCount: 1,
      acceptedExtractionDecisionsTruncated: false,
      extractionRequirements: [{ diagnosticId: 'd', allowedActions: ['exclude-from-selection'] }],
      extractionRequirementsTruncated: true,
      bundleDigest: 'digest',
      capabilities: null,
      counts: null,
      blobCount: null,
    } as unknown as ValidationReport;
    const projected = projectCheckReport(full);
    expect(projected).toStrictEqual({
      ...projectValidationReport(full),
      extractionRequirements: [{ diagnosticId: 'd', allowedActions: ['exclude-from-selection'] }],
      extractionRequirementsTruncated: true,
    });
    expect(JSON.stringify(projected)).not.toContain('SENTINEL');
  });
});

describe('import check', () => {
  test('a path that is not a bundle names no option of prepare', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'import-cli-check-'));
    roots.push(root);
    const file = path.join(root, 'file');
    await writeFile(file, 'not a bundle');
    for (const [lang, next] of [
      ['en', 'Next: Pass the bundle directory that `import prepare` sealed'],
      ['ja', '次に行うこと: `import prepare` が封印した bundle の directory を指定してください'],
    ] as const) {
      const { output, humanText } = await execute({ json: false, lang, action: 'check', dir: file }, context(root));
      expect(output.code).toBe('import.bundle.layout');
      expect(humanText).toContain(next);
      expect(humanText).not.toContain('--');
    }
  });
});
