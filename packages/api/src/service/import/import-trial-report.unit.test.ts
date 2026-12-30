/**
 * The diagnostic file of `prepare --report-out`, made by `executeImportSource` from a fake source in a temporary runner
 * project. Every value of the fake source and of the arguments is a marker, and the file must hold none of them. No
 * database or real service is used.
 */
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ImportBundleError, type ValidationReport } from '@crowi/import-contract';
import { withoutFsync } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { leaked } from '../../../../import-contract/src/__fixtures__/markers';
import { executeImportSource, type ImportSourceCommand, type ImportSourceResult } from './import-cli-source';
import { createImportTrial, type ImportTrialReport, type ImportTrialSnapshot } from './import-trial-report';

const RUNNER_MODULES = path.join(__dirname, '../../../../../apps/crowi-runner/node_modules');
const DEFAULT_PLUGINS = ['@crowi/plugin-storage-local', '@crowi/plugin-search-mongo', '@crowi/plugin-mail-smtp'];
const FAKE = '@crowi/plugin-import-trial-fake';
const OUTSIDER = 'third party-Plugin+MarkerName';

const marker = (of: string) => `Sec ret+${of}@例`;
const MARKERS = {
  title: marker('title'),
  body: marker('body'),
  person: marker('person'),
  email: marker('email'),
  url: 'https://Secret-Host.example.test/Page?Q=1',
  token: marker('token'),
  id: marker('id'),
  filename: marker('Filename.png'),
  property: marker('PropertyName'),
  macro: 'UndeclaredMacro_Zq7',
  errorBody: marker('errorBody'),
  field: 'UnknownFieldName_Xk3',
  input: 'InputPathMarker_Vv1',
  out: 'OutPathMarker_Ww2',
};

const roots: string[] = [];

/** A fake source as plain JavaScript; the built SDK it needs for requests is loaded by path. */
const pluginSource = (name: string) => `
const fs = require('node:fs');
const { createSourceHttp } = require(${JSON.stringify(require.resolve('@crowi/import-contract'))});
const M = ${JSON.stringify(MARKERS)};

const capabilities = {
  pages: { permissions: 'complete', history: 'available' },
  attachments: { permissions: 'complete' },
  consistency: { snapshot: 'point-in-time', basis: ['copy'] },
  checkpoint: 'none',
};
const note = (id, extra) => ({
  kind: 'diagnostic', id: id + ':' + M.id, code: 'import.fake.note', message: M.body, sourceLocation: M.filename,
  severity: 'info', information: 'none', subject: 'other', scope: 'selection', disposition: 'info', decisionScope: 'none', ...extra,
});
const person = (id) => ({
  kind: 'person', ref: 'person/' + encodeURIComponent(M.id + id), displayName: M.person, email: M.email,
  missingAttributes: [{ field: 'username', reason: M.body }],
});
const reply = (body, init) => async () => new Response(body, init);
const JSON_TYPE = { headers: { 'content-type': 'application/json' } };
const RESPONDERS = {
  status: reply(M.errorBody, { status: 404 }),
  server: reply(M.errorBody, { status: 503 }),
  transport: async () => { throw new TypeError('fetch failed ' + M.errorBody + M.url); },
  timeout: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error(M.errorBody)))),
  'content-type': reply(M.errorBody, { headers: { 'content-type': 'text/html' } }),
  json: reply('{"' + M.field + '": ', JSON_TYPE),
  limit: reply(JSON.stringify(M.errorBody.repeat(100)), JSON_TYPE),
  file: reply(M.errorBody, { headers: { 'content-length': '2' } }),
  ok: reply('{"results":[]}', JSON_TYPE),
  download: reply(M.body, { headers: { 'content-length': String(Buffer.byteLength(M.body)) } }),
};

const source = (request, mode) => createSourceHttp({
  origin: 'https://api.example.test',
  routes: [{ method: 'GET', path: /\\/v1\\/items\\/.*/, label: 'items.list' }],
  headers: { Authorization: 'Bearer ' + M.token },
  minIntervalMs: 0,
  maxJsonBytes: 200,
  maxJsonNodes: 50,
  signal: request.signal,
  observe: request.observe,
  runtime: {
    fetch: RESPONDERS[mode],
    // The timers of the attempts only run out for the timeout case.
    sleep: (ms) => (ms >= 30000 && mode !== 'timeout' ? new Promise(() => {}) : Promise.resolve()),
  },
});
const get = (request, mode) => source(request, mode).json({ path: '/v1/items/' + encodeURIComponent(M.id), query: new URLSearchParams({ q: M.url }) });
const download = async (request, mode) => {
  const file = await source(request, mode).openFile({ url: new URL(M.url), allowedHosts: ['secret-host.example.test'], maxBytes: 100000, label: 'file.download' });
  for await (const chunk of file.bytes());
};

const importer = {
  sourceKind: 'fake-source',
  adapter: { name: ${JSON.stringify(name)}, version: '3.2.1' },
  contractVersions: ['1.0'],
  inputs: ['api'],
  observation: {
    requests: ['items.list', 'file.download'],
    fields: ['results', 'results[].type'],
    kinds: { block: ['paragraph'], macro: ['toc'] },
    diagnostics: ['import.fake.note'],
  },
  async check(request) {
    await request.credentials('token');
    request.observe?.({ type: 'phase', phase: 'list' });
    if (request.selection.mode === 'check-blocked') {
      return { source: null, capabilities, diagnostics: [note('blocked', { code: 'import.source.access_denied', severity: 'blocking', disposition: 'blocking' })] };
    }
    return { source: { instance: M.id, dataset: M.id }, capabilities, diagnostics: [note('checked'), note('other', { code: 'import.fake.unlisted' })] };
  },
  async read(request, sink) {
    const { mode, started } = request.selection;
    const observe = request.observe ?? (() => undefined);
    observe({ type: 'phase', phase: 'content' });
    observe({ type: 'shape', request: M.url, field: M.field, expected: 'string', problem: 'enum', value: M.property });
    observe({ type: 'shape', request: 'items.list', field: 'results[].type', expected: 'string', problem: 'type', value: { [M.property]: M.body } });
    observe({ type: 'convert', category: 'macro', kind: M.macro, result: 'unsupported' });
    observe({ type: 'convert', category: 'block', kind: 'paragraph', result: 'converted', count: 4 });
    if (mode === 'crash') {
      // Thrown under the path of a built Crowi module: whether Jest maps the SDK's own frames depends on its cache.
      require('node:vm').runInThisContext('(function (message) { throw new TypeError(message); })', {
        filename: '/r/packages/plugin-import-notion/dist/index.js',
      })(Object.values(M).join(' ') + '\\n    at x (/r/packages/import-contract/dist/index.js:1:1)');
    }
    if (mode === 'record') await sink.record({ ...person('a'), [M.field]: M.title });
    if (mode === 'candidate') {
      await sink.blob((async function* () { yield Buffer.from(M.body); })());
      return { capabilities, gaps: [], zeroWork: false };
    }
    if (mode === 'wait') {
      fs.writeFileSync(started, 'x');
      await new Promise((resolve, reject) => request.signal.addEventListener('abort', () => reject(new Error(M.body))));
    }
    if (mode !== 'ok') await (mode === 'file' ? download(request, 'file') : get(request, mode));
    await get(request, 'ok');
    await download(request, 'download');
    await sink.record(person('a'));
    await sink.record(person('b'));
    sink.diagnostic(note('read'));
    return { capabilities, gaps: [], zeroWork: false };
  },
};
module.exports.default = { name: ${JSON.stringify(name)}, version: '3.2.1', importer };
`;

async function project(name: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'import-trial-'));
  roots.push(root);
  await mkdir(path.join(root, 'node_modules/@crowi'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'crowi.config.json'), JSON.stringify({ plugins: [name] }));
  for (const plugin of DEFAULT_PLUGINS) await symlink(path.join(RUNNER_MODULES, plugin), path.join(root, 'node_modules', plugin));
  const dir = path.join(root, 'node_modules', name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'index.js'), pluginSource(name));
  return root;
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

type Run = { result: ImportSourceResult; report: ImportTrialReport; extra: ReturnType<ImportTrialSnapshot>; file: string };

let sequence = 0;

/** One `prepare` of `mode`, with the file written as the CLI does. */
async function run(root: string, name: string, mode: string, abort?: AbortController): Promise<Run> {
  sequence += 1;
  const selection = path.join(root, `selection-${sequence}.json`);
  const started = path.join(root, `started-${sequence}`);
  await writeFile(selection, JSON.stringify({ mode, ...(mode === 'wait' && { started }) }));
  const command: ImportSourceCommand = {
    json: true,
    lang: 'en',
    action: 'prepare',
    mode: 'new',
    source: name,
    dir: path.join(root, `${MARKERS.out}-${sequence}`),
    inputKind: 'api',
    input: `https://${MARKERS.input}.example.test/`,
    selectionFile: selection,
  };
  let snapshot: ImportTrialSnapshot | undefined;
  const running = withoutFsync(() =>
    executeImportSource(command, {
      cwd: root,
      env: {},
      signal: abort?.signal ?? new AbortController().signal,
      progress: () => undefined,
      credentials: async () => MARKERS.token,
      trial: (made) => {
        snapshot = made;
        return undefined;
      },
    }),
  );
  if (abort) {
    // A run that ends without reaching the wait must fail the test, not loop.
    let ended = false;
    const end = () => {
      ended = true;
    };
    running.then(end, end);
    while (
      !ended &&
      !(await access(started).then(
        () => true,
        () => false,
      ))
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    abort.abort();
  }
  const result = await running;
  const extra = (snapshot as ImportTrialSnapshot)({ outcome: result.output.outcome, code: result.output.code });
  const file = path.join(root, `report-${sequence}.json`);
  await writeFile(file, `${JSON.stringify(extra.report, null, 2)}\n`);
  return { result, report: extra.report, extra, file };
}

const leaksOf = async (file: string) => leaked(await readFile(file, 'utf8'), Object.values(MARKERS));

describe('the diagnostic file of a source of a @crowi/ package', () => {
  let root: string;
  beforeAll(async () => {
    root = await project(FAKE);
  });

  test('a success counts what the run did', async () => {
    const { result, report, extra, file } = await run(root, FAKE, 'ok');
    expect(result.output).toMatchObject({ outcome: 'done', code: 'import.cli.done' });
    expect(report).toMatchObject({
      format: 'crowi-import-trial-report',
      version: 1,
      crowi: expect.stringMatching(/^\d+\.\d+\.\d+/),
      plugin: { name: FAKE, version: '3.2.1' },
      source: { kind: 'fake-source', adapter: { name: FAKE, version: '3.2.1' } },
      mode: 'new',
      outcome: 'done',
      code: 'import.cli.done',
      stage: 'done',
      failureStream: null,
      lastPhase: 'content',
      lastRequest: 'file.download',
      records: { person: 2, diagnostic: 1, page: 0 },
      blobs: 0,
      bundle: { counts: { person: 2 }, blobCount: 0 },
      capabilities: { pages: { permissions: 'complete', history: 'available' }, checkpoint: 'none' },
      checkDiagnostics: [
        { code: 'import.fake.note', count: 1 },
        { code: 'other', count: 1 },
      ],
      diagnostics: [{ code: 'import.fake.note', count: 1 }],
      validationIssues: [],
      validationIssuesTruncated: false,
      invalidEvents: 0,
      crash: null,
    });
    expect(report.requests.map(({ request, status, reason, count }) => ({ request, status, reason, count }))).toEqual([
      { request: 'file.download', status: 200, reason: null, count: 1 },
      { request: 'items.list', status: 200, reason: null, count: 1 },
    ]);
    expect(report.shapes).toEqual([
      { request: 'items.list', field: 'results[].type', expected: 'string', actual: 'object', problem: 'type', count: 1 },
      { request: 'other', field: 'other', expected: 'string', actual: 'string', problem: 'enum', count: 1 },
    ]);
    expect(report.conversions).toEqual([
      { category: 'block', kind: 'paragraph', result: 'converted', count: 4 },
      { category: 'macro', kind: 'other', result: 'unsupported', count: 1 },
    ]);
    expect(extra.unlisted).toEqual([{ category: 'macro', kind: MARKERS.macro }]);
    expect(extra.hiddenPlugin).toBeNull();
    expect(await leaksOf(file)).toEqual([]);

    // The search is not empty: one marker in the file is found.
    for (const planted of Object.values(MARKERS)) {
      const copy = `${file}.planted`;
      await writeFile(copy, `${await readFile(file, 'utf8')}${planted}\n`);
      expect(await leaksOf(copy)).not.toEqual([]);
    }
  });

  test.each<[string, string, string, Partial<ImportTrialReport>]>([
    ['a failed check', 'check-blocked', 'import.source.access_denied', { stage: 'check', bundle: null, capabilities: null }],
    ['a refused status', 'status', 'import.source.read_failed', { stage: 'read' }],
    ['server errors', 'server', 'import.source.read_failed', {}],
    ['a broken transport', 'transport', 'import.source.read_failed', {}],
    ['a timeout', 'timeout', 'import.source.read_failed', {}],
    ['a media type', 'content-type', 'import.source.invalid_response', {}],
    ['broken JSON', 'json', 'import.source.invalid_response', {}],
    ['a response over its size', 'limit', 'import.source.result_limit', {}],
    ['a broken file', 'file', 'import.source.read_failed', {}],
    ['a crash of the plugin', 'crash', 'import.bundle.incomplete', { stage: 'read' }],
    ['a record that is refused', 'record', 'import.bundle.unknown_field', { stage: 'read' }],
    ['a candidate that is refused', 'candidate', 'import.validation.unreferenced_blob', { stage: 'validate', blobs: 1 }],
  ])('%s leaves no value of the source', async (_name, mode, code, expected) => {
    const { result, report, file } = await run(root, FAKE, mode);
    expect(result.output).toMatchObject({ code });
    expect(report).toMatchObject({ ...expected, code, outcome: result.output.outcome });
    expect(await leaksOf(file)).toEqual([]);
  });

  test('records the reason of a failed request once', async () => {
    const { report } = await run(root, FAKE, 'server');
    expect(report.requests).toEqual([expect.objectContaining({ request: 'items.list', status: 503, reason: 'status', count: 1, retries: 5 })]);
  });

  test('a crash keeps the kind of error and only the frames of Crowi packages', async () => {
    const { report } = await run(root, FAKE, 'crash');
    expect(report.crash?.error).toBe('TypeError');
    // The line in the message is not a frame.
    expect(report.crash?.frames[0]).toMatchObject({ package: '@crowi/plugin-import-notion', line: 1 });
    expect(report.crash?.frames.some((frame) => frame.line === 1 && frame.column === 1)).toBe(false);
  });

  test('a candidate that is refused has its counts and issues', async () => {
    const { report } = await run(root, FAKE, 'candidate');
    expect(report.bundle).toMatchObject({ blobCount: 1 });
    expect(report.validationIssues).toEqual([{ code: 'import.validation.unreferenced_blob', count: 1 }]);
  });

  test('an interruption is in the file without a crash', async () => {
    const { result, report, file } = await run(root, FAKE, 'wait', new AbortController());
    expect(result.output).toMatchObject({ outcome: 'interrupted', code: 'import.bundle.aborted' });
    expect(report).toMatchObject({ stage: 'read', outcome: 'interrupted', crash: null });
    expect(await leaksOf(file)).toEqual([]);
  });
});

describe('the diagnostic file of a plugin outside @crowi/', () => {
  test('uses none of its declarations or names, and hands the name to the operator only', async () => {
    const root = await project(OUTSIDER);
    const { result, report, extra, file } = await run(root, OUTSIDER, 'ok');
    expect(result.output.outcome).toBe('done');
    expect(report).toMatchObject({
      plugin: { name: 'other', version: null },
      source: { kind: 'other', adapter: { name: 'other', version: null } },
      lastRequest: 'other',
    });
    expect(report.requests.every((request) => request.request === 'other')).toBe(true);
    expect(report.conversions.map((conversion) => conversion.kind)).toEqual(['other', 'other']);
    expect(report.diagnostics).toEqual([{ code: 'other', count: 1 }]);
    expect(extra.hiddenPlugin).toBe(OUTSIDER);
    const text = await readFile(file, 'utf8');
    expect(leaked(text, [OUTSIDER, 'fake-source', '3.2.1', 'import.fake.note'])).toEqual([]);
    expect(await leaksOf(file)).toEqual([]);
  });
});

describe('the parts of the file that come from the reports of the SDK', () => {
  const build = (report: Partial<ValidationReport> | null, error?: unknown) => {
    let snapshot: ImportTrialSnapshot | undefined;
    const trial = createImportTrial('recover-seal', (made) => {
      snapshot = made;
      return undefined;
    });
    if (report) trial.candidate(report as ValidationReport);
    if (error) trial.failure(error);
    return (snapshot as ImportTrialSnapshot)({ outcome: 'failed', code: 'import.unknown-code' }).report;
  };

  test('a candidate without counts gives no bundle, and only codes it knows', () => {
    expect(
      build({
        counts: null,
        blobCount: null,
        capabilities: null,
        issues: [{ code: 'import.bundle.digest_mismatch' }, { code: 'import.bundle.digest_mismatch' }, { code: MARKERS.body }] as never,
        issuesTruncated: true,
      }),
    ).toMatchObject({
      bundle: null,
      capabilities: null,
      code: 'other',
      validationIssues: [
        { code: 'import.bundle.digest_mismatch', count: 2 },
        { code: 'other', count: 1 },
      ],
      validationIssuesTruncated: true,
    });
  });

  test.each<[string, unknown, string | null]>([
    ['the stream of the final error', new ImportBundleError('import.bundle.invalid_schema', { stream: 'page' }), 'page'],
    ['nothing for a stream it does not know', new ImportBundleError('import.bundle.invalid_schema', { stream: MARKERS.body as never }), null],
    ['nothing for another error', new Error(MARKERS.body), null],
  ])('failureStream is %s', (_name, error, stream) => {
    expect(build(null, error)).toMatchObject({ failureStream: stream, bundle: null, capabilities: null, validationIssues: [] });
  });
});
