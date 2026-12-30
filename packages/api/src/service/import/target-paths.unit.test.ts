import { decodePagePathFromUrl } from '@crowi/api-contract';
import { type BundleSource, canonicalJson, qualifyRef, sha256Hex, sourceRefDigest } from '@crowi/import-contract';
import { ImportPlanSchema } from './plan-types';
import { deriveImportPaths, type ImportPathCandidate, type ImportPathResult, validateImportPrefix } from './target-paths';

const source = { kind: 'fixture', instance: 'src', dataset: 'ds', adapter: { name: 'a', version: '1' }, contractVersion: '1.0' } as BundleSource;
const sourceIdentityDigest = sha256Hex(Buffer.from('identity'));

const reader = {
  isCreatablePath: (path: string) =>
    !/\^|\$|\*|\+|\?|#/.test(path) && !/^\/user\/?$/.test(path) && !/\/{2,}/.test(path) && !/.+\/edit$/.test(path) && !/.+\.md$/.test(path),
  decodePath: (path: string) => {
    try {
      return decodePagePathFromUrl(path);
    } catch {
      return null;
    }
  },
};

type Shape = { portal?: boolean; parent?: string; missing?: boolean };
const page = (name: string, segments: string[], shape: Shape = {}): ImportPathCandidate => ({
  ref: `page/${name}`,
  parent: shape.parent ? `page/${shape.parent}` : null,
  parentMissing: shape.missing ?? false,
  pathCandidate: segments,
  pageKind: shape.portal ? 'portal' : 'ordinary',
});

type Options = { root?: string; twins?: [string, string][]; preserve?: boolean; zeroWork?: boolean; prefix?: string };
const run = (pages: ImportPathCandidate[], options: Options = {}) =>
  deriveImportPaths(
    {
      pages,
      source,
      sourceIdentityDigest,
      prefix: options.prefix ?? '/imp',
      rootPage: options.root ? `page/${options.root}` : null,
      twins: (options.twins ?? []).map(([ordinary, portal]) => ({ ordinary: `page/${ordinary}`, portal: `page/${portal}` })),
      preservePath: options.preserve ?? false,
      zeroWork: options.zeroWork ?? false,
    },
    reader,
  );

const planned = (pages: ImportPathCandidate[], options: Options = {}): readonly ImportPathResult[] => {
  const result = run(pages, options);
  if (result.kind !== 'complete') throw new Error(JSON.stringify(result.issues));
  const shape = ImportPlanSchema.shape.pages.element.pick({
    ref: true,
    parent: true,
    path: true,
    originalCandidate: true,
    reason: true,
    pageKind: true,
    parentProjectionChanged: true,
  });
  for (const entry of result.value) shape.parse(entry);
  return result.value;
};

const stopped = (pages: ImportPathCandidate[], options: Options = {}) => {
  const result = run(pages, options);
  if (result.kind !== 'issues') throw new Error('expected a stop');
  return result.issues;
};

const paths = (results: readonly ImportPathResult[]) => Object.fromEntries(results.map((r) => [r.ref.replace('page/', ''), r.path]));
const parents = (results: readonly ImportPathResult[]) =>
  Object.fromEntries(results.map((r) => [r.ref.replace('page/', ''), r.parent?.replace('page/', '') ?? null]));
const fallback = (name: string) => `import-${sourceRefDigest(qualifyRef(source, `page/${name}`)).slice(0, 16)}`;
const directoryFallback = (key: string[]) =>
  `import-${sha256Hex(canonicalJson(['crowi.import.directory.v1', sourceIdentityDigest, key], 1 << 20, 1000)).slice(0, 16)}`;

describe('root, twins and the parent graph (AC-9)', () => {
  it('puts the root page at the prefix, ordinary or portal, and its twin beside it', () => {
    expect(paths(planned([page('r', ['Top'])], { root: 'r' }))).toEqual({ r: '/imp' });
    expect(paths(planned([page('r', ['Top'], { portal: true })], { root: 'r' }))).toEqual({ r: '/imp/' });
    const results = planned([page('o', ['Top']), page('p', ['Top'], { portal: true }), page('c', ['Top', 'c'], { parent: 'p' })], {
      root: 'o',
      twins: [['o', 'p']],
    });
    expect(paths(results)).toEqual({ o: '/imp', p: '/imp/', c: '/imp/c' });
    expect(results.filter((r) => r.reason === 'root').map((r) => r.ref)).toEqual(['page/o', 'page/p']);
  });

  it('creates helper/root when no root page is named, and nothing for a bundle without work', () => {
    const results = planned([page('a', ['a'])]);
    expect(results.find((r) => r.ref === 'helper/root')).toEqual({
      ref: 'helper/root',
      parent: null,
      path: '/imp/',
      originalCandidate: { segments: [] },
      reason: 'helper',
      pageKind: 'portal',
      parentProjectionChanged: false,
    });
    expect(parents(results)).toMatchObject({ a: 'helper/root' });
    expect(planned([], { zeroWork: true })).toEqual([]);
  });

  it('rejects a root page with a parent or a missing parent', () => {
    for (const child of [page('a', ['a'], { parent: 'b' }), page('a', ['a'], { missing: true })]) {
      expect(stopped([child, page('b', ['b'])], { root: 'a' })).toEqual([expect.objectContaining({ code: 'mapping-invalid', field: 'rootPage' })]);
    }
  });

  it('rejects twins that are not one ordinary and one portal of the same name and place', () => {
    const cases: ImportPathCandidate[][] = [
      [page('a', ['x']), page('b', ['x'])],
      [page('a', ['x']), page('b', ['y'], { portal: true })],
      [page('a', ['x']), page('b', ['x'], { portal: true, missing: true })],
    ];
    for (const pages of cases) {
      expect(stopped(pages, { twins: [['a', 'b']] })).toEqual([expect.objectContaining({ code: 'mapping-invalid', field: 'twins' })]);
    }
    expect(
      stopped([page('a', ['x']), page('b', ['x'], { portal: true }), page('c', ['x'], { portal: true })], {
        twins: [
          ['a', 'b'],
          ['a', 'c'],
        ],
      }),
    ).toEqual([expect.objectContaining({ field: 'twins', refs: ['page/a', 'page/b', 'page/c'] })]);
  });

  it('keeps children of a twin pair in one sibling group and places parentless pages at the root', () => {
    const results = planned(
      [
        page('o', ['t']),
        page('p', ['t'], { portal: true }),
        page('c1', ['t', 'x'], { parent: 'o' }),
        page('c2', ['t', 'x'], { parent: 'p' }),
        page('m', ['gone', 'm'], { missing: true }),
      ],
      { twins: [['o', 'p']] },
    );
    expect(paths(results)).toMatchObject({
      o: '/imp/t',
      p: '/imp/t/',
      c1: `/imp/t/${fallback('c1')}`,
      c2: `/imp/t/${fallback('c2')}`,
      m: '/imp/m',
    });
    expect(parents(results)).toMatchObject({ c1: 'o', c2: 'p', m: 'helper/root' });
    expect(results.find((r) => r.ref === 'page/m')?.parentProjectionChanged).toBe(true);
  });

  it('marks a projection change only when the candidate disagrees with the parent', () => {
    const results = planned(
      [
        page('root', ['R'], { portal: true }),
        page('a', ['R', 'a'], { parent: 'root' }),
        page('b', ['other', 'b'], { parent: 'root' }),
        page('c', ['R', 'a', 'c'], { parent: 'a' }),
        page('d', ['elsewhere', 'd'], { parent: 'a' }),
      ],
      { root: 'root' },
    );
    expect(Object.fromEntries(results.map((r) => [r.ref, r.parentProjectionChanged]))).toEqual({
      'page/root': false,
      'page/a': false,
      'page/b': true,
      'page/c': false,
      'page/d': true,
    });
  });

  it('stops a parent graph that twins turn into a cycle', () => {
    const issues = stopped([page('o', ['x'], { parent: 'k' }), page('p', ['x'], { portal: true, parent: 'k' }), page('k', ['k'], { parent: 'p' })], {
      twins: [['o', 'p']],
    });
    expect(issues).toEqual([expect.objectContaining({ code: 'mapping-invalid', field: 'twins' })]);
  });
});

describe('preserve-path placement (AC-9)', () => {
  const preserve = { preserve: true };
  const folder = [page('dept', ['guide', 'dept'], { portal: true, missing: true }), page('steps', ['guide', 'dept', 'steps'], { parent: 'dept' })];

  it('keeps a Markdown folder that has no page for an intermediate directory', () => {
    expect(paths(planned(folder, preserve))).toMatchObject({ dept: '/imp/guide/dept/', steps: '/imp/guide/dept/steps' });
    const withRoot = planned([page('index', ['index'], { portal: true }), ...folder], { ...preserve, root: 'index' });
    expect(paths(withRoot)).toEqual({ index: '/imp/', dept: '/imp/guide/dept/', steps: '/imp/guide/dept/steps' });
    expect(parents(withRoot)).toEqual({ index: null, dept: 'index', steps: 'dept' });
    expect(withRoot.find((r) => r.ref === 'page/dept')?.parentProjectionChanged).toBe(false);
  });

  it('keeps same-named siblings with their own children', () => {
    const results = planned(
      [
        page('w', ['W'], { portal: true }),
        page('a1', ['W', 'same'], { portal: true, parent: 'w' }),
        page('a2', ['W', 'same'], { portal: true, parent: 'w' }),
        page('c1', ['W', 'same', 'child'], { parent: 'a1' }),
        page('c2', ['W', 'same', 'child'], { parent: 'a2' }),
      ],
      preserve,
    );
    expect(paths(results)).toMatchObject({
      a1: `/imp/W/${fallback('a1')}/`,
      a2: `/imp/W/${fallback('a2')}/`,
      c1: `/imp/W/${fallback('a1')}/child`,
      c2: `/imp/W/${fallback('a2')}/child`,
    });
  });

  it('places by the parent page even when the candidate names another path', () => {
    const results = planned([page('g', ['a long title...'], { portal: true }), page('c', ['other', 'child'], { parent: 'g' })], preserve);
    expect(paths(results)).toMatchObject({ c: '/imp/a long title.../child' });
  });

  it('drops the shared root directory, also for children of the root twin', () => {
    const results = planned(
      [
        page('r', ['R']),
        page('rt', ['R'], { portal: true }),
        page('a', ['R', 'a'], { parent: 'r' }),
        page('b', ['R', 'b'], { parent: 'rt' }),
        page('m', ['R', 'dir', 'm'], { missing: true }),
      ],
      { ...preserve, root: 'r', twins: [['r', 'rt']] },
    );
    expect(paths(results)).toMatchObject({ a: '/imp/a', b: '/imp/b', m: '/imp/dir/m' });
  });

  it('keeps the candidate when a direct child lacks the root directory or dropping would empty a page', () => {
    const lacking = planned([page('r', ['R']), page('a', ['other'], { parent: 'r' }), page('m', ['R', 'm'], { missing: true })], {
      ...preserve,
      root: 'r',
    });
    expect(paths(lacking)).toMatchObject({ m: '/imp/R/m' });
    const emptied = planned(
      [page('r', ['R']), page('a', ['R', 'a'], { parent: 'r' }), page('e', ['R'], { portal: true, missing: true }), page('m', ['R', 'm'], { missing: true })],
      {
        ...preserve,
        root: 'r',
      },
    );
    expect(paths(emptied)).toMatchObject({ e: '/imp/R/', m: '/imp/R/m' });
  });

  it('never makes a page with a missing parent its own parent', () => {
    const results = planned([page('p', ['T'], { portal: true, missing: true })], preserve);
    expect(parents(results)).toMatchObject({ p: 'helper/root' });
  });

  it('stops when two portals claim one directory, naming the pages and both portals', () => {
    const issues = stopped(
      [
        page('p1', ['T'], { portal: true }),
        page('p2', ['T'], { portal: true, parent: 'w' }),
        page('w', ['W'], { portal: true }),
        page('m', ['T', 'm'], { missing: true }),
        page('n', ['T', 'sub', 'n'], { missing: true }),
      ],
      preserve,
    );
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'path-collision',
        field: 'preserve-path',
        reason: 'ambiguous-directory',
        refs: ['page/m', 'page/n'],
        subjects: [expect.objectContaining({ ref: 'page/p1', path: '/imp/T/' }), expect.objectContaining({ ref: 'page/p2', path: '/imp/W/T/' })],
      }),
    ]);
  });

  it('stops a placement cycle, with the pages that lead into it', () => {
    const issues = stopped([page('x', ['T', 'x'], { portal: true, missing: true }), page('p', ['T'], { portal: true, parent: 'x' })], preserve);
    expect(issues).toEqual([expect.objectContaining({ code: 'path-collision', reason: 'directory-cycle', refs: ['page/p', 'page/x'] })]);
    const two = stopped(
      [
        page('x', ['T', 'x'], { portal: true, missing: true }),
        page('q', ['U'], { portal: true, parent: 'x' }),
        page('y', ['U', 'y'], { portal: true, missing: true }),
        page('p', ['T'], { portal: true, parent: 'y' }),
        page('tail', ['tail'], { parent: 'q' }),
      ],
      preserve,
    );
    expect(two).toEqual([expect.objectContaining({ reason: 'directory-cycle', refs: ['page/p', 'page/q', 'page/tail', 'page/x', 'page/y'] })]);
  });
});

describe('names, collisions and limits (AC-10)', () => {
  it('falls back every member of a same-named group and keeps case variants apart', () => {
    const results = planned([page('a', ['n']), page('b', ['n']), page('c', ['A']), page('d', ['a'])]);
    expect(paths(results)).toMatchObject({ a: `/imp/${fallback('a')}`, b: `/imp/${fallback('b')}`, c: '/imp/A', d: '/imp/a' });
    expect(results.find((r) => r.ref === 'page/a')?.reason).toBe('collision');
  });

  it('normalizes to NFC and treats the two forms as one name', () => {
    const nfd = 'e\u0301';
    const results = planned([page('a', [nfd])]);
    expect(results.find((r) => r.ref === 'page/a')).toMatchObject({ path: '/imp/é', reason: 'normalized', originalCandidate: { segments: [nfd] } });
    expect(paths(planned([page('a', [nfd]), page('b', ['\u00e9'])]))).toMatchObject({ a: `/imp/${fallback('a')}`, b: `/imp/${fallback('b')}` });
  });

  it.each(['.', '..', ' x', 'x ', 'a/b', 'a\\b', '50%', 'a+b', 'q?', 'bad\u0000', 'x.md', 'x\u200b'])('falls back the invalid segment %j', (segment) => {
    const results = planned([page('a', [segment])]);
    expect(results.find((r) => r.ref === 'page/a')).toMatchObject({ path: `/imp/${fallback('a')}`, reason: 'invalid' });
  });

  it('falls back a page named like a fallback, through a chain of two', () => {
    const results = planned([page('a', ['n']), page('b', ['n']), page('c', [fallback('a')]), page('d', [fallback('c')])]);
    expect(paths(results)).toMatchObject({ c: `/imp/${fallback('c')}`, d: `/imp/${fallback('d')}` });
  });

  it('falls back a directory named like a page, keeping its pages below', () => {
    const results = planned([page('o', ['T']), page('m', ['T', 'm'], { missing: true })], { preserve: true });
    expect(paths(results)).toMatchObject({ o: `/imp/${fallback('o')}`, m: `/imp/${directoryFallback(['T'])}/m` });
  });

  it('collides a child of the parent graph with a page or directory placed by the trie', () => {
    const results = planned([page('d', ['D'], { portal: true }), page('g', ['D', 'x'], { parent: 'd' }), page('t', ['D', 'x'], { missing: true })], {
      preserve: true,
    });
    expect(paths(results)).toMatchObject({ g: `/imp/D/${fallback('g')}`, t: `/imp/D/${fallback('t')}` });
    const directory = planned([page('d', ['D'], { portal: true }), page('g', ['D', 'q'], { parent: 'd' }), page('t', ['D', 'q', 'z'], { missing: true })], {
      preserve: true,
    });
    expect(paths(directory)).toMatchObject({ g: `/imp/D/${fallback('g')}`, t: `/imp/D/${directoryFallback(['D', 'q'])}/z` });
  });

  it('propagates a renamed ancestor down a deep hierarchy without recursion', () => {
    const chain = [page('p0', ['n'], { portal: true }), page('s', ['n'], { portal: true })];
    for (let i = 1; i < 100; i++) chain.push(page(`p${i}`, ['n'], { parent: `p${i - 1}`, portal: true }));
    const last = paths(planned(chain)).p99;
    expect(last).toBe(`/imp/${fallback('p0')}/${'n/'.repeat(99)}`);
  });

  it('stops a path over 1024 bytes without truncating it', () => {
    const chain = [page('p0', ['a'.repeat(200)], { portal: true })];
    for (let i = 1; i < 6; i++) chain.push(page(`p${i}`, ['a'.repeat(200)], { parent: `p${i - 1}`, portal: true }));
    const issues = stopped(chain);
    expect(issues).toEqual([expect.objectContaining({ code: 'path-too-long', limit: 1024, refs: ['page/p5'] })]);
  });

  it('reports an over-long helper root the same way', () => {
    const prefix = `/${Array<string>(4).fill('a'.repeat(255)).join('/')}`;
    expect(validateImportPrefix(prefix, reader).kind).toBe('complete');
    expect(stopped([], { prefix })).toEqual([expect.objectContaining({ code: 'path-too-long', refs: ['helper/root'], observed: 1025, limit: 1024 })]);
  });

  it('round-trips a name through the URL form', () => {
    expect(paths(planned([page('a', ['with space & no'])]))).toMatchObject({ a: '/imp/with space & no' });
  });

  it('checks the prefix', () => {
    expect(validateImportPrefix('/imported/2026', reader)).toEqual({ kind: 'complete', value: '/imported/2026' });
    for (const prefix of ['imported', '/', '/a/', '/a//b', '/a/e\u0301', '/a/..', '/a/x.md', '/user', `/${'a'.repeat(300)}`]) {
      expect(validateImportPrefix(prefix, reader)).toMatchObject({ kind: 'issues', issues: [{ code: 'prefix-invalid' }] });
    }
  });
});

describe('input order (AC-10)', () => {
  function permutations<T>(items: T[]): T[][] {
    return items.length < 2 ? [items] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
  }

  const assertInvariants = (pages: ImportPathCandidate[], result: ReturnType<typeof run>) => {
    if (result.kind === 'issues') return;
    const planPaths = result.value.map((r) => r.path);
    expect(new Set(planPaths).size).toBe(planPaths.length);
    const refs = new Set(result.value.map((r) => r.ref));
    for (const p of pages) expect(refs.has(p.ref)).toBe(true);
  };

  const small: [string, ImportPathCandidate[], Options][] = [
    [
      'twins, fallback names and a missing parent',
      [
        page('r', ['R']),
        page('rt', ['R'], { portal: true }),
        page('a', ['R', 'a'], { parent: 'r' }),
        page('b', ['R', 'a'], { parent: 'rt' }),
        page('c', ['R', fallback('a')], { parent: 'r' }),
        page('m', ['R', 'a', 'm'], { missing: true }),
      ],
      { preserve: true, root: 'r', twins: [['r', 'rt']] },
    ],
    [
      'ambiguous directory',
      [
        page('p1', ['T'], { portal: true }),
        page('w', ['W'], { portal: true }),
        page('p2', ['T'], { portal: true, parent: 'w' }),
        page('m', ['T', 'm'], { missing: true }),
        page('n', ['T', 'u', 'n'], { missing: true }),
      ],
      { preserve: true },
    ],
    [
      'cycle beside a collision',
      [
        page('x', ['T', 'x'], { portal: true, missing: true }),
        page('p', ['T'], { portal: true, parent: 'x' }),
        page('a', ['n']),
        page('b', ['n']),
        page('z', ['z'], { parent: 'a' }),
      ],
      { preserve: true },
    ],
  ];

  it.each(small)('is the same for every permutation: %s', (_name, pages, options) => {
    const expected = run(pages, options);
    assertInvariants(pages, expected);
    for (const order of permutations(pages)) expect(run(order, options)).toEqual(expected);
  });

  it('is the same for shuffled random inputs, with no duplicate path and no lost page', () => {
    let state = 7;
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const shuffle = <T>(items: readonly T[]): T[] => {
      const shuffled = [...items];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      return shuffled;
    };
    let complete = 0;
    let completeWithTwins = 0;
    for (let round = 0; round < 500; round++) {
      const pages: ImportPathCandidate[] = [];
      const size = 2 + Math.floor(random() * 7);
      for (let i = 0; i < size; i++) {
        const missing = random() < 0.3;
        const parent = !missing && pages.length && random() < 0.7 ? pick(pages).ref.replace('page/', '') : undefined;
        const segments = Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(['a', 'b', 'R', '\u00e9', 'e\u0301', '..']));
        pages.push(page(`p${i}`, segments, { portal: random() < 0.5, parent, missing }));
      }
      const twins: [string, string][] = [];
      for (let i = 0; i < size; i++) {
        if (random() >= 0.2) continue;
        const ordinary: ImportPathCandidate = { ...pages[i], pageKind: 'ordinary' };
        pages[i] = ordinary;
        pages.push({ ...ordinary, ref: `page/t${i}`, pageKind: 'portal' });
        twins.push([`p${i}`, `t${i}`]);
      }
      const options: Options = { preserve: random() < 0.8, root: !pages[0].parentMissing && random() < 0.5 ? 'p0' : undefined, twins };
      const expected = run(pages, options);
      assertInvariants(pages, expected);
      if (expected.kind === 'complete') {
        complete++;
        if (twins.length > 0) completeWithTwins++;
      }
      for (let n = 0; n < 5; n++) {
        expect(run(shuffle(pages), { ...options, twins: shuffle(twins) })).toEqual(expected);
      }
    }
    expect(complete).toBeGreaterThan(250);
    expect(completeWithTwins).toBeGreaterThan(100);
  });
});
