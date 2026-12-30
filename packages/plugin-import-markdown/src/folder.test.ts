import { execFileSync } from 'node:child_process';
import { chmod, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { IMPORT_LIMITS, type ImportLimits } from '@crowi/import-contract';

import {
  accountOf,
  buildNfcIndex,
  buildPageIndex,
  decodeName,
  type FileEntry,
  IndexAccount,
  type Inventory,
  type MarkdownSelection,
  parseSelection,
  readStableFile,
  scanFolder,
  verifyFolder,
} from './folder';
import { cleanup, folder, SELECTION, tempDir, writeFiles } from './test-fixtures';

afterEach(async () => {
  jest.restoreAllMocks();
  await cleanup();
});

// The module object itself, so that a spy on it is what `folder` calls.
const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises');

const signal = new AbortController().signal;

const limited = (overrides: Partial<Record<keyof ImportLimits, number>>): ImportLimits => ({ ...IMPORT_LIMITS, ...overrides }) as unknown as ImportLimits;

const scan = (root: string, selection: Partial<MarkdownSelection> = {}, limits: ImportLimits = IMPORT_LIMITS) =>
  scanFolder({ kind: 'directory', locator: root }, { ...SELECTION, ...selection }, limits, signal);

const code = (expected: string) => expect.objectContaining({ code: expected });

async function collect(inventory: Inventory, key: string, maxBytes: number = IMPORT_LIMITS.bodyBytes): Promise<string> {
  const chunks: Uint8Array[] = [];
  const file = inventory.files.get(key);
  if (!file) throw new Error(`${key} is not in the inventory`);
  for await (const chunk of readStableFile(inventory, file, maxBytes, signal)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Records every path opened or listed, and every handle that was not closed. */
function watchOpens() {
  const paths: string[] = [];
  const unclosed = new Set<string>();
  const { open, opendir } = fsPromises;
  jest.spyOn(fsPromises, 'open').mockImplementation(async (path, ...rest) => {
    const handle = await open(path, ...rest);
    paths.push(String(path));
    unclosed.add(String(path));
    const close = handle.close.bind(handle);
    handle.close = async () => {
      unclosed.delete(String(path));
      await close();
    };
    return handle;
  });
  jest.spyOn(fsPromises, 'opendir').mockImplementation(async (path, options) => {
    paths.push(String(path));
    return opendir(path, options);
  });
  return { paths, unclosed };
}

describe('parseSelection', () => {
  const parse = (value: unknown) => parseSelection(value as never, IMPORT_LIMITS);

  test('keeps the names and globs as written', () => {
    const value = { instance: 'Team Docs é', dataset: 'é', include: ['**/*.md', 'a/?.png'], exclude: [] };
    expect(parse(value)).toEqual(value);
  });

  test.each<[string, unknown]>([
    ['no selection', null],
    ['undefined', undefined],
    ['an array', []],
    ['a missing dataset', { instance: 'a' }],
    ['an unknown field', { ...SELECTION, extra: 1 }],
    ['an empty name', { ...SELECTION, instance: '' }],
    ['surrounding spaces', { ...SELECTION, instance: ' a' }],
    ['a control character', { ...SELECTION, dataset: 'a\nb' }],
    ['a NUL', { ...SELECTION, dataset: 'a\0' }],
    ['a lone surrogate', { ...SELECTION, dataset: '\ud800' }],
    ['a name over the ref limit', { ...SELECTION, dataset: 'a'.repeat(IMPORT_LIMITS.refFieldBytes + 1) }],
    ['include that is not a list', { ...SELECTION, include: '*.md' }],
    ['a repeated glob', { ...SELECTION, exclude: ['a', 'a'] }],
    ...['', '/abs', 'a//b', './a', 'a/../b', 'a\\b', 'a\0', '[ab].md', '{a,b}.md', '+(a).md', '!(a)', '!a', '#a'].map(
      (glob) => [`the glob ${JSON.stringify(glob)}`, { ...SELECTION, include: [glob] }] as [string, unknown],
    ),
  ])('refuses %s', (_name, value) => {
    expect(() => parse(value)).toThrow(code('import.source.invalid_selection'));
  });
});

describe('scanFolder', () => {
  const tree = {
    'a.md': 'a',
    '.hidden.md': 'h',
    'image.png': 'png',
    'docs/b.markdown': 'b',
    'docs/drafts/c.md': 'c',
    'docs/drafts/d.md': 'd',
    '.git/config': 'secret',
    'Upper.MD': 'not markdown',
  };

  test('lists every regular file by default, never `.git`, and marks Markdown by its extension', async () => {
    const inventory = await scan(await folder(tree));
    expect([...inventory.files.keys()].sort()).toEqual([
      '.hidden.md',
      'Upper.MD',
      'a.md',
      'docs/b.markdown',
      'docs/drafts/c.md',
      'docs/drafts/d.md',
      'image.png',
    ]);
    expect([...inventory.files.values()].filter((f) => f.markdown).map((f) => f.key)).not.toContain('Upper.MD');
    expect([...inventory.directories.keys()].sort()).toEqual(['', 'docs', 'docs/drafts']);
    expect(inventory.excludedKeys).toEqual(['.git']);
  });

  test('applies include and exclude, recording a left out subtree once', async () => {
    const root = await folder(tree);
    const inventory = await scan(root, { include: ['a.md', 'docs/**'], exclude: ['docs/drafts/**', 'docs/*.markdown'] });
    expect([...inventory.files.keys()].sort()).toEqual(['a.md']);
    expect(inventory.excludedKeys).toEqual(['.git', '.hidden.md', 'Upper.MD', 'docs/b.markdown', 'docs/drafts', 'image.png']);
    const byName = await scan(root, { exclude: ['docs'] });
    expect(byName.excludedKeys).toEqual(['.git', 'docs']);
  });

  test('stops when the selection has no page', async () => {
    const root = await folder(tree);
    await expect(scan(root, { include: [] })).rejects.toEqual(code('import.source.no_pages'));
    await expect(scan(await folder({ 'x.png': 'x' }))).rejects.toEqual(code('import.source.no_pages'));
  });

  test('keeps the keys when the folder moves, and changes them when a file is renamed', async () => {
    const root = await folder({ 'x/a.md': 'a' });
    const before = [...(await scan(root)).files.keys()];
    const moved = join(await tempDir(), 'elsewhere');
    await rename(root, moved);
    expect([...(await scan(moved)).files.keys()]).toEqual(before);
    await rename(join(moved, 'x/a.md'), join(moved, 'x/b.md'));
    expect([...(await scan(moved)).files.keys()]).toEqual(['x/b.md']);
  });

  test('refuses a missing root, a file as root and another input kind', async () => {
    const root = await folder({ 'a.md': 'a' });
    await expect(scan(join(root, 'nope'))).rejects.toEqual(code('import.source.unavailable'));
    await expect(scan(join(root, 'a.md'))).rejects.toEqual(code('import.source.unavailable'));
    await expect(scanFolder({ kind: 'archive', locator: root }, SELECTION, IMPORT_LIMITS, signal)).rejects.toEqual(code('import.source.unavailable'));
  });

  test('refuses every symlink that is not excluded, and never looks where it points', async () => {
    const outside = await folder({ 'secret.md': 'secret', 'dir/more.md': 'more' });
    const root = await folder({ 'a.md': 'a' });
    const { paths } = watchOpens();

    const link = join(await tempDir(), 'link');
    await symlink(root, link);
    await expect(scan(link)).rejects.toEqual(code('import.source.unsupported_entry'));

    for (const target of [join(outside, 'secret.md'), join(outside, 'dir'), '../../etc/hosts', join(root, 'nowhere')]) {
      await symlink(target, join(root, 'link.md'));
      await expect(scan(root)).rejects.toEqual(code('import.source.unsupported_entry'));
      await expect(scan(root, { include: ['a.md'] })).rejects.toEqual(code('import.source.unsupported_entry'));
      const inventory = await scan(root, { exclude: ['link.md'] });
      expect([...inventory.files.keys()]).toEqual(['a.md']);
      await rm(join(root, 'link.md'));
    }
    expect(paths.filter((path) => path.includes('secret') || path.includes(outside) || path.includes('link.md'))).toEqual([]);
  });

  test('refuses a selected special file, and leaves an unselected one alone', async () => {
    const root = await folder({ 'a.md': 'a' });
    execFileSync('mkfifo', [join(root, 'pipe.md')]);
    await expect(scan(root)).rejects.toEqual(code('import.source.unsupported_entry'));
    expect([...(await scan(root, { include: ['a.md'] })).files.keys()]).toEqual(['a.md']);
  });

  test('refuses a backslash in a name and a Markdown file with no stem', async () => {
    await expect(scan(await folder({ 'a.md': 'a', 'b\\c.png': 'x' }))).rejects.toEqual(code('import.source.unsupported_entry'));
    await expect(scan(await folder({ 'a.md': 'a', '.md': 'x' }))).rejects.toEqual(code('import.source.unsupported_entry'));
  });

  test('refuses a name that is not UTF-8', () => {
    // Not every file system lets such a name be made, so the decoding itself is checked.
    expect(() => decodeName(Uint8Array.from([0x61, 0xff]))).toThrow(code('import.source.invalid_encoding'));
    expect(decodeName(Buffer.from('é.md'))).toBe('é.md');
  });

  const asRoot = process.getuid?.() === 0;
  (asRoot ? test.skip : test)('stops on a file or folder it may not read', async () => {
    const root = await folder({ 'a.md': 'a', 'locked/b.md': 'b' });
    await chmod(join(root, 'locked'), 0o000);
    await expect(scan(root)).rejects.toEqual(code('import.source.read_failed'));
    await chmod(join(root, 'locked'), 0o755);
    await chmod(join(root, 'a.md'), 0o000);
    await expect(scan(root)).rejects.toEqual(code('import.source.read_failed'));
  });

  test('stops at the name, path and index limits', async () => {
    const root = await folder({ 'long-name.md': 'a', 'deep/er/a.md': 'a' });
    for (const limits of [limited({ pathSegmentBytes: 5 }), limited({ pathBytes: 8 }), limited({ refFieldBytes: 8 }), limited({ indexBudgetBytes: 300 })]) {
      await expect(scan(root, {}, limits)).rejects.toEqual(code('import.bound.exceeded'));
    }
  });
});

describe('the index account', () => {
  const account = async (count: number, size: number) => {
    const files: Record<string, string> = {};
    for (let i = 0; i < count; i++) files[`d${i % 10}/page-${String(i).padStart(5, '0')}.md`] = 'x'.repeat(size);
    const inventory = await scan(await folder(files));
    buildPageIndex(inventory, IMPORT_LIMITS);
    return accountOf(inventory).used;
  };

  test('grows with the number of files and not with their size', async () => {
    const small = await account(200, 1);
    const larger = await account(200, 4096);
    const more = await account(800, 1);
    expect(larger).toBe(small);
    expect(more).toBeGreaterThan(small * 3.5);
    expect(more).toBeLessThan(small * 4.5);
    // Well under a kilobyte and a half a file, so the budget holds tens of thousands.
    expect(more / 800).toBeLessThan(1536);
  });

  test('charges only the names NFC respells, gives none to a shared form and stops at the limit', () => {
    const entry = (key: string): [string, FileEntry] => [key, { key, stamp: { dev: 1n, ino: 1n, size: 0n, mtimeNs: 0n, ctimeNs: 0n }, markdown: true }];
    const index = (keys: string[], account = new IndexAccount(IMPORT_LIMITS.indexBudgetBytes)) => buildNfcIndex(new Map(keys.map(entry)), account);

    const account = new IndexAccount(IMPORT_LIMITS.indexBudgetBytes);
    expect(index(['a.md', '\u00e9.md'], account).size).toBe(0);
    expect(account.used).toBe(0);
    expect(index(['e\u0301.md'], account).get('\u00e9.md')?.key).toBe('e\u0301.md');
    const one = account.used;
    expect(one).toBeGreaterThan(0);

    // Both respell to one form, in whichever order they are listed.
    const shared = ['e\u0323\u0302.md', 'e\u0302\u0323.md'];
    for (const keys of [shared, [...shared].reverse()]) expect([...index(keys)]).toEqual([['\u1ec7.md', null]]);
    expect(() => index(['e\u0301.md'], new IndexAccount(one - 1))).toThrow(code('import.bound.exceeded'));
  });

  test('does not keep what the final listing charged', async () => {
    const root = await folder({ 'a.md': 'a', 'b/c.md': 'c' });
    const inventory = await scan(root);
    const before = accountOf(inventory).used;
    await verifyFolder(inventory, SELECTION, new Map(), IMPORT_LIMITS, signal);
    expect(accountOf(inventory).used).toBe(before);
  });
});

describe('readStableFile', () => {
  test('reads the bytes and closes the handle', async () => {
    const inventory = await scan(await folder({ 'x/a.md': 'hello'.repeat(40_000), 'empty.md': '' }));
    const { unclosed } = watchOpens();
    expect(await collect(inventory, 'x/a.md')).toBe('hello'.repeat(40_000));
    expect(await collect(inventory, 'empty.md')).toBe('');
    expect(unclosed.size).toBe(0);
  });

  test('stops over the size limit and closes the handle when the reader stops early or aborts', async () => {
    const inventory = await scan(await folder({ 'a.md': 'a'.repeat(200_000) }));
    const { paths, unclosed } = watchOpens();
    await expect(collect(inventory, 'a.md', 100)).rejects.toEqual(code('import.bound.exceeded'));
    expect(paths).toEqual([]);

    const file = inventory.files.get('a.md') as NonNullable<ReturnType<Inventory['files']['get']>>;
    for await (const _chunk of readStableFile(inventory, file, IMPORT_LIMITS.bodyBytes, signal)) break;
    const controller = new AbortController();
    await expect(
      (async () => {
        for await (const _chunk of readStableFile(inventory, file, IMPORT_LIMITS.bodyBytes, controller.signal)) controller.abort();
      })(),
    ).rejects.toThrow();
    expect(paths).toHaveLength(2);
    expect(unclosed.size).toBe(0);
  });

  test('fails when the file was changed, removed or replaced by a symlink after the listing', async () => {
    const outside = await folder({ 'secret.md': 'secret' });
    const root = await folder({ 'changed.md': 'aaaa', 'gone.md': 'b', 'swapped.md': 'c' });
    const inventory = await scan(root);
    await writeFile(join(root, 'changed.md'), 'bbbbbbbb');
    await rm(join(root, 'gone.md'));
    await rm(join(root, 'swapped.md'));
    await symlink(join(outside, 'secret.md'), join(root, 'swapped.md'));
    const { paths } = watchOpens();
    for (const key of ['changed.md', 'gone.md', 'swapped.md']) await expect(collect(inventory, key)).rejects.toEqual(code('import.source.changed'));
    expect(paths).toEqual([]);
  });

  test('does not follow a folder that was replaced by a symlink to outside', async () => {
    const outside = await folder({ 'a.md': 'secret' });
    const root = await folder({ 'x/a.md': 'mine' });
    const inventory = await scan(root);
    await rename(join(root, 'x'), join(await tempDir(), 'x'));
    await symlink(outside, join(root, 'x'));
    const { paths } = watchOpens();
    await expect(collect(inventory, 'x/a.md')).rejects.toEqual(code('import.source.changed'));
    expect(paths).toEqual([]);
  });

  test('refuses an entry that is not the inventory one', async () => {
    const inventory = await scan(await folder({ 'a.md': 'a' }));
    const forged = { ...(inventory.files.get('a.md') as object), key: '../a.md' } as never;
    await expect(readStableFile(inventory, forged, 100, signal)[Symbol.asyncIterator]().next()).rejects.toEqual(code('import.source.changed'));
  });
});

describe('verifyFolder', () => {
  const digestOfA = new Map([['a.md', 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb']]);
  const verify = (inventory: Inventory, selection: Partial<MarkdownSelection> = {}) =>
    verifyFolder(inventory, { ...SELECTION, ...selection }, digestOfA, IMPORT_LIMITS, signal);

  test('accepts an unchanged folder', async () => {
    await expect(verify(await scan(await folder({ 'a.md': 'a' })))).resolves.toBeUndefined();
  });

  test.each([
    ['a new file', (root: string) => writeFiles(root, { 'b.md': 'b' })],
    ['a new folder', (root: string) => mkdir(join(root, 'new'))],
    ['a new left out entry', (root: string) => writeFiles(root, { '.git': 'x' })],
    ['a removed file', (root: string) => rm(join(root, 'a.md'))],
    ['a rewritten file', (root: string) => writeFile(join(root, 'a.md'), 'b')],
    ['a new symlink', (root: string) => symlink('/etc/hosts', join(root, 'link'))],
  ])('fails on %s', async (_name, change) => {
    const root = await folder({ 'a.md': 'a' });
    const inventory = await scan(root);
    await change(root);
    await expect(verify(inventory)).rejects.toEqual(code('import.source.changed'));
  });

  test('fails when a consumed file does not have the digest it was read with', async () => {
    const inventory = await scan(await folder({ 'a.md': 'z' }));
    await expect(verify(inventory)).rejects.toEqual(code('import.source.changed'));
  });
});
