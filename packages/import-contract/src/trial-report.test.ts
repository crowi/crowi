import { leaked, spellings } from './__fixtures__/markers';
import { ImportBundleError } from './errors';
import { createSourceHttp, NumberLiteral, type SourceHttp, type SourceHttpOptions } from './source-http';
import { createImportTrialCollector, type ImportObservationEvent, type ImportTrialCollector } from './trial-report';

const MARKER = 'Secret Marker+7f3a@例';
const KIND_MARKER = 'MarkerKind_Zz9';

const VOCABULARY = {
  requests: ['items.list', 'file.download'],
  fields: ['results', 'results[].type'],
  kinds: { block: ['paragraph'], macro: ['toc'] },
  diagnostics: ['import.fake.loss'],
};

function declared(vocabulary: unknown = VOCABULARY): ImportTrialCollector {
  const collector = createImportTrialCollector();
  collector.allowDeclarations();
  collector.declare(vocabulary);
  return collector;
}

const send = (collector: ImportTrialCollector, ...events: unknown[]) => {
  const channel = collector.channel();
  for (const event of events) channel.observe(event as ImportObservationEvent);
  channel.close();
};

const fullText = (collector: ImportTrialCollector): string => JSON.stringify(collector.snapshot());

describe('the marker search', () => {
  test.each(spellings(MARKER))('finds a planted %s', (spelling) => {
    expect(leaked(`{"a":"${spelling}"}`, [MARKER])).not.toEqual([]);
  });
});

describe('events', () => {
  const invalid = { type: MARKER } as unknown;
  const throwing = Object.defineProperty({}, 'type', {
    get() {
      throw new Error(MARKER);
    },
  });
  const throwingValue = Object.defineProperty({ type: 'shape', request: 'items.list', field: 'results', expected: 'string', problem: 'type' }, 'value', {
    get() {
      throw new Error(MARKER);
    },
  });

  test('a word outside the declared lists is `other` and keeps nothing of it', () => {
    const collector = declared();
    send(
      collector,
      { type: 'shape', request: MARKER, field: MARKER, expected: 'string', problem: 'enum', value: MARKER, [MARKER]: MARKER },
      { type: 'convert', category: 'block', kind: MARKER, result: 'unsupported', count: 1e12, [MARKER]: MARKER },
      { type: 'convert', category: 'block', kind: 'paragraph', result: 'converted', count: 2.4 },
      { type: 'convert', category: 'block', kind: 'paragraph', result: 'converted', count: -3 },
    );
    collector.checkDiagnostic(MARKER);
    collector.checkDiagnostic('import.fake.loss');
    collector.checkDiagnostic('import.link.unresolved_not_found');
    collector.checkDiagnostic('import.source.access_denied');
    collector.checkDiagnostic('import.fake.other');
    const snapshot = collector.snapshot();
    expect(snapshot.shapes).toEqual([{ request: 'other', field: 'other', expected: 'string', actual: 'string', problem: 'enum', count: 1 }]);
    expect(snapshot.conversions).toEqual([
      { category: 'block', kind: 'other', result: 'unsupported', count: 1 },
      { category: 'block', kind: 'paragraph', result: 'converted', count: 3 },
    ]);
    expect(snapshot.checkDiagnostics).toEqual([
      { code: 'import.fake.loss', count: 1 },
      { code: 'import.link.unresolved_not_found', count: 1 },
      { code: 'import.source.access_denied', count: 1 },
      { code: 'other', count: 2 },
    ]);
    expect(leaked(fullText(collector), [MARKER])).toEqual([]);
  });

  test.each([
    ['an unknown type', invalid],
    ['a request event on the public observe', { type: 'request', request: 'items.list', status: 200, durationMs: 1, retried: {}, reason: null }],
    ['an unknown phase', { type: 'phase', phase: MARKER }],
    ['an unknown category', { type: 'convert', category: MARKER, kind: 'paragraph', result: 'converted' }],
    ['an unknown result', { type: 'convert', category: 'block', kind: 'paragraph', result: MARKER }],
    ['an unknown expected type', { type: 'shape', request: 'items.list', field: 'results', expected: MARKER, problem: 'type', value: 1 }],
    ['an unknown problem', { type: 'shape', request: 'items.list', field: 'results', expected: 'string', problem: MARKER, value: 1 }],
    ['not an object', null],
    ['a getter that throws', throwing],
    ['a value getter that throws', throwingValue],
  ])('%s is counted as invalid only', (_name, event) => {
    const collector = declared();
    const channel = collector.channel();
    expect(channel.observe(event as ImportObservationEvent)).toBeUndefined();
    const { requests, shapes, conversions, phases, invalidEvents } = collector.snapshot();
    expect({ requests, shapes, conversions, phases, invalidEvents }).toEqual({
      requests: [],
      shapes: [],
      conversions: [],
      phases: [],
      invalidEvents: 1,
    });
    expect(leaked(fullText(collector), [MARKER])).toEqual([]);
  });

  test.each<[unknown, string]>([
    [undefined, 'missing'],
    [null, 'null'],
    [new NumberLiteral('12345'), 'number'],
    [12345, 'number'],
    [true, 'boolean'],
    [MARKER, 'string'],
    [[MARKER], 'array'],
    [{ [MARKER]: 1 }, 'object'],
    [() => MARKER, 'other'],
  ])('keeps only the type of a value: %p is %s', (value, actual) => {
    const collector = declared();
    send(collector, { type: 'shape', request: 'items.list', field: 'results', expected: 'string', problem: 'type', value });
    expect(collector.snapshot().shapes).toEqual([expect.objectContaining({ actual })]);
  });

  test.each<[string, unknown]>([
    ['no declaration', null],
    ['not an object', MARKER],
    ['lists of the wrong shape', { requests: MARKER, fields: { a: 1 }, kinds: [MARKER], diagnostics: 5 }],
    ['words of the wrong shape', { requests: [1, MARKER, 'a b', ''], fields: [`x${'x'.repeat(64)}`], diagnostics: ['loss', `import.a.${'b'.repeat(200)}`] }],
    [
      'getters that throw',
      Object.defineProperties(
        {},
        {
          requests: {
            get() {
              throw new Error(MARKER);
            },
          },
        },
      ),
    ],
  ])('%s gives `other` for every word', (_name, vocabulary) => {
    const collector = declared(vocabulary);
    send(collector, { type: 'shape', request: 'items.list', field: 'results', expected: 'string', problem: 'type', value: 1 });
    expect(collector.snapshot().shapes).toEqual([expect.objectContaining({ request: 'other', field: 'other' })]);
    expect(leaked(fullText(collector), [MARKER])).toEqual([]);
  });

  test('takes at most 512 words of a list', () => {
    const collector = declared({ fields: Array.from({ length: 600 }, (_, i) => `f${i}`) });
    send(
      collector,
      { type: 'shape', request: 'x', field: 'f511', expected: 'string', problem: 'type', value: 1 },
      { type: 'shape', request: 'x', field: 'f512', expected: 'string', problem: 'type', value: 1 },
    );
    expect(
      collector
        .snapshot()
        .shapes.map((shape) => shape.field)
        .sort(),
    ).toEqual(['f511', 'other']);
  });

  test('ignores a declaration that was not allowed', () => {
    const collector = createImportTrialCollector();
    collector.declare(VOCABULARY);
    send(collector, { type: 'convert', category: 'block', kind: 'paragraph', result: 'converted' });
    expect(collector.snapshot().conversions).toEqual([{ category: 'block', kind: 'other', result: 'converted', count: 1 }]);
  });

  test('a closed channel counts nothing', () => {
    const collector = declared();
    const channel = collector.channel();
    channel.close();
    channel.observe({ type: 'phase', phase: 'list' });
    channel.observe(invalid as ImportObservationEvent);
    expect(collector.snapshot()).toMatchObject({ phases: [], lastPhase: null, invalidEvents: 0 });
  });

  test('sums the time of each phase and of each stage', () => {
    let at = 0;
    const collector = createImportTrialCollector({ now: () => at });
    const channel = collector.channel();
    at = 5;
    collector.stage('read');
    channel.observe({ type: 'phase', phase: 'list' });
    at = 15;
    channel.observe({ type: 'phase', phase: 'content' });
    at = 18;
    channel.observe({ type: 'phase', phase: 'list' });
    at = 20;
    channel.close();
    at = 30;
    expect(collector.snapshot()).toMatchObject({
      stage: 'read',
      stages: [
        { stage: 'read', durationMs: 25 },
        { stage: 'setup', durationMs: 5 },
      ],
      phases: [
        { phase: 'content', durationMs: 3 },
        { phase: 'list', durationMs: 12 },
      ],
      lastPhase: 'list',
    });
  });
});

describe('names no source declared', () => {
  const convert = (kind: string) => ({ type: 'convert', category: 'macro', kind, result: 'unsupported' });

  test('are kept only for the operator, after the credentials were checked', () => {
    const collector = declared();
    const token = 'token-value-99';
    send(collector, convert(KIND_MARKER), convert('toc'), convert(`x-${token}-x`), convert('n'.repeat(128)), convert('n'.repeat(129)), convert(''));
    expect(collector.unlisted()).toEqual([]);
    collector.dropUnlisted((name) => name.includes(token));
    expect(collector.unlisted()).toEqual([
      { category: 'macro', kind: KIND_MARKER },
      { category: 'macro', kind: 'n'.repeat(128) },
    ]);
    expect(leaked(fullText(collector), [KIND_MARKER, token])).toEqual([]);
    expect(collector.snapshot().conversions).toEqual([
      { category: 'macro', kind: 'other', result: 'unsupported', count: 5 },
      { category: 'macro', kind: 'toc', result: 'unsupported', count: 1 },
    ]);
  });

  test('are capped at 50, and a name whose check throws is dropped', () => {
    const collector = declared();
    send(collector, ...Array.from({ length: 60 }, (_, i) => convert(`k${i}`)));
    collector.dropUnlisted((name) => {
      if (name === 'k0') throw new Error('refused');
      return false;
    });
    expect(collector.unlisted()).toHaveLength(49);
  });
});

describe('the crash of an adapter', () => {
  const at = (path: string, line = 12, column = 34) => `    at read (${path}:${line}:${column})`;
  const errorWith = (stack: (header: string) => string, error: Error = new TypeError(MARKER)) => {
    error.stack = stack(error.message === '' ? error.name : `${error.name}: ${error.message}`);
    return error;
  };
  const crashOf = (error: unknown) => {
    const collector = createImportTrialCollector();
    collector.crash(error);
    return collector.snapshot().crash;
  };

  test('keeps the kind of error and the lines in the built module of a Crowi package, up to five', () => {
    const error = errorWith((header) =>
      [
        header,
        at(`/srv/${MARKER}/node_modules/@crowi/plugin-import-notion/dist/index.js`, 1, 2),
        at('file:///repo/packages/import-contract/dist/index.mjs', 3, 4),
        '    at /repo/packages/plugin-import-markdown/dist/index.js:5:6',
        at('/repo/packages/plugin-import-markdown/dist/other.js'),
        at('/repo/packages/plugin-import-markdown/src/index.ts'),
        at('/repo/node_modules/@crowi/api/dist/index.js'),
        at('/repo/node_modules/plugin-import-notion/dist/index.js'),
        at(`C:\\repo\\packages\\plugin-import-confluence\\dist\\index.js`, 7, 8),
        at('/repo/packages/plugin-import-notion/dist/index.js', 9, 10),
        at('/repo/packages/plugin-import-notion/dist/index.js', 11, 12),
      ].join('\n'),
    );
    expect(crashOf(error)).toEqual({
      error: 'TypeError',
      frames: [
        { package: '@crowi/plugin-import-notion', line: 1, column: 2 },
        { package: '@crowi/import-contract', line: 3, column: 4 },
        { package: '@crowi/plugin-import-markdown', line: 5, column: 6 },
        { package: '@crowi/plugin-import-confluence', line: 7, column: 8 },
        { package: '@crowi/plugin-import-notion', line: 9, column: 10 },
      ],
    });
  });

  test('does not read the message, even one that looks like a stack', () => {
    const forged = at(`/x/packages/import-contract/dist/index.js`, 111, 222);
    const error = errorWith((header) => `${header}\n${at('/r/packages/import-contract/dist/index.js', 1, 2)}`, new RangeError(`${MARKER}\n${forged}`));
    expect(crashOf(error)).toEqual({ error: 'RangeError', frames: [{ package: '@crowi/import-contract', line: 1, column: 2 }] });
    expect(leaked(JSON.stringify(crashOf(error)), [MARKER])).toEqual([]);
  });

  test.each<[string, unknown, string]>([
    ['a header that does not match the stack', errorWith(() => `Error: other\n${at('/r/packages/import-contract/dist/index.js')}`, new Error(MARKER)), 'Error'],
    ['a header followed by more text', errorWith((header) => `${header}more\n${at('/r/packages/import-contract/dist/index.js')}`), 'TypeError'],
    ['no stack', Object.assign(new SyntaxError(MARKER), { stack: undefined }), 'SyntaxError'],
    ['an empty message', errorWith((header) => `${header}\n    at x`, new Error('')), 'Error'],
    ['another class', new ImportBundleError('import.bundle.io'), 'other'],
    ['a string', MARKER, 'other'],
    ['nothing', undefined, 'other'],
    ['a plain object', { message: MARKER }, 'other'],
  ])('%s gives no frame', (_name, value, kind) => {
    expect(crashOf(value)).toEqual({ error: kind, frames: [] });
  });

  test('only the first one is kept', () => {
    const collector = createImportTrialCollector();
    collector.crash(new RangeError('a'));
    collector.crash(new TypeError('b'));
    expect(collector.snapshot().crash?.error).toBe('RangeError');
  });
});

describe('failed requests leave no value of the source', () => {
  const ORIGIN = 'https://api.example.test';
  const respond: Record<string, () => Promise<Response>> = {
    status: async () => new Response(MARKER, { status: 404 }),
    server: async () => new Response(MARKER, { status: 500, headers: { 'retry-after': '0' } }),
    transport: async () => {
      throw new TypeError(`fetch failed ${MARKER}`);
    },
    media: async () => new Response(MARKER, { headers: { 'content-type': `text/${KIND_MARKER}` } }),
    grammar: async () => new Response(`{"${MARKER}":`, { headers: { 'content-type': 'application/json' } }),
    large: async () => new Response(JSON.stringify(MARKER.repeat(100)), { headers: { 'content-type': 'application/json' } }),
    file: async () => new Response(MARKER, { headers: { 'content-length': '3' } }),
  };

  const run = async (kind: string, act: (http: SourceHttp) => Promise<unknown>, timeout = false) => {
    const collector = declared();
    const channel = collector.channel();
    const options: SourceHttpOptions = {
      origin: ORIGIN,
      routes: [{ method: 'GET', path: /\/v1\/items\/.*/, label: 'items.list' }],
      headers: { Authorization: `Bearer ${KIND_MARKER}` },
      minIntervalMs: 0,
      maxJsonBytes: 100,
      maxJsonNodes: 100,
      signal: new AbortController().signal,
      observe: channel.observe,
      // Waits end at once; only the attempt's timer runs when a timeout is asked for.
      runtime: {
        fetch: (async (_url: string, init: RequestInit) => {
          if (!timeout) return respond[kind]();
          return new Promise((_resolve, reject) => (init.signal as AbortSignal).addEventListener('abort', () => reject(new Error(MARKER))));
        }) as typeof fetch,
        sleep: (ms) => (ms < 30_000 || timeout ? Promise.resolve() : new Promise(() => {})),
      },
    };
    await expect(act(createSourceHttp(options))).rejects.toThrow();
    const text = JSON.stringify(collector.snapshot());
    expect(collector.snapshot().requests.reduce((total, request) => total + request.count, 0)).toBe(1);
    expect(leaked(text, [MARKER, KIND_MARKER, ORIGIN])).toEqual([]);
  };

  const get = (http: SourceHttp) => http.json({ path: `/v1/items/${encodeURIComponent(MARKER)}`, query: new URLSearchParams({ q: MARKER }) });
  const open = async (http: SourceHttp) => {
    const source = await http.openFile({
      url: new URL(`https://files.example.test/${KIND_MARKER}`),
      allowedHosts: ['files.example.test'],
      maxBytes: 100,
      label: MARKER,
    });
    for await (const _chunk of source.bytes());
  };

  test.each(['status', 'server', 'transport', 'media', 'grammar', 'large'])('a %s failure', (kind) => run(kind, get));
  test('a timeout', () => run('status', get, true));
  test('a file failure', () => run('file', open));
});
