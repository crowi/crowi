import { createHash } from 'node:crypto';
import { chmod, lstat, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import {
  canonicalJson,
  IMPORT_LIMITS,
  ImportCheckpointInvalidError,
  type ImportCheckRequest,
  type ImportReadRequest,
  type ImportSink,
  readManifest,
} from '@crowi/import-contract';

import { version } from '../package.json';
import { MARKDOWN_DIAGNOSTIC_CODES } from './diagnostics';
import { buildPageIndex, type FileEntry, type Inventory, scanFolder } from './folder';
import plugin from './index';
import { cleanup, everyByte, folder, importer, intercept, prepare, type Records, SELECTION, sealed, tempDir, writeFiles } from './test-fixtures';

const fsPromises: typeof import('node:fs/promises') = require('node:fs/promises');
const fsStreams: typeof import('node:fs') = require('node:fs');

afterEach(async () => {
  jest.restoreAllMocks();
  await cleanup();
});

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const signal = new AbortController().signal;
const pageRef = (key: string) => `page/${encodeURIComponent(key)}`;
const pageOf = (records: Records, key: string) => records.page.find((p) => p.ref === pageRef(key)) as Records['page'][number];
const codes = (records: Records, suffix: string) => records.diagnostic.filter((d) => d.code === `import.markdown.${suffix}`);

/** Every file path opened from now on, however it is opened. */
function watchOpens(): string[] {
  const paths: string[] = [];
  const { open } = fsPromises;
  const { createReadStream } = fsStreams;
  jest.spyOn(fsPromises, 'open').mockImplementation((path, ...rest) => {
    paths.push(String(path));
    return open(path, ...rest);
  });
  jest.spyOn(fsStreams, 'createReadStream').mockImplementation((path, options) => {
    paths.push(String(path));
    return createReadStream(path, options);
  });
  return paths;
}

/** Name, size, modification time and inode of everything under `dir`. */
async function snapshot(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  return Promise.all(
    ['', ...names].map(async (name) => {
      const stats = await lstat(join(dir, name), { bigint: true });
      return `${name} ${stats.size} ${stats.mtimeNs} ${stats.ino}`;
    }),
  );
}

describe('the descriptor', () => {
  test('declares the diagnostic codes of the module for the diagnostic file', () => {
    expect(importer.observation).toEqual({ diagnostics: MARKDOWN_DIAGNOSTIC_CODES });
  });

  test('is a plugin that only adds an importer, at the package version', () => {
    expect(plugin).toEqual({ name: '@crowi/plugin-import-markdown', version, importer });
    expect(importer).toMatchObject({
      sourceKind: 'markdown',
      adapter: { name: '@crowi/plugin-import-markdown', version },
      contractVersions: ['1.0'],
      inputs: ['directory'],
    });
  });

  test('checks without per-file diagnostics, and reports a refusal as one blocking diagnostic', async () => {
    const request = async (root: string, selection: unknown = SELECTION) =>
      importer.check({ input: { kind: 'directory', locator: root }, selection, limits: IMPORT_LIMITS, signal } as ImportCheckRequest);
    const ok = await request(await folder({ 'a.md': 'a', 'unused.png': 'x' }));
    expect(ok).toMatchObject({ source: { instance: 'team-docs', dataset: 'main' }, diagnostics: [] });
    expect(ok.capabilities).toMatchObject({ checkpoint: 'none', consistency: { snapshot: 'best-effort' } });

    for (const [root, selection, code] of [
      [await folder({ 'a.png': 'x' }), SELECTION, 'import.source.no_pages'],
      [await folder({ 'a.md': 'x' }), null, 'import.source.invalid_selection'],
      [join(await tempDir(), 'nowhere'), SELECTION, 'import.source.unavailable'],
    ] as const) {
      const refused = await request(root, selection);
      expect(refused.source).toBeNull();
      expect(refused.diagnostics).toEqual([expect.objectContaining({ id: `markdown:${code}`, code, disposition: 'blocking' })]);
      expect(refused.capabilities).toEqual({
        pages: { permissions: 'absent', history: 'unavailable' },
        attachments: { permissions: 'absent' },
        consistency: { snapshot: 'unknown', basis: [] },
        checkpoint: 'none',
      });
      const run = await prepare(root, { selection });
      await expect(run.run).rejects.toMatchObject({ code });
    }
  });

  test('refuses a checkpoint and a source that is not the selected one', async () => {
    const root = await folder({ 'a.md': 'a' });
    const source = { kind: 'markdown', instance: 'team-docs', dataset: 'main' };
    const request = { input: { kind: 'directory', locator: root }, selection: SELECTION, limits: IMPORT_LIMITS, signal, source, checkpoint: null };
    const sink = {} as ImportSink;
    await expect(importer.read({ ...request, checkpoint: {} } as unknown as ImportReadRequest, sink)).rejects.toBeInstanceOf(ImportCheckpointInvalidError);
    await expect(importer.read({ ...request, source: { ...source, dataset: 'other' } } as unknown as ImportReadRequest, sink)).rejects.toMatchObject({
      code: 'import.source.invalid_selection',
    });
  });
});

describe('a sealed bundle', () => {
  test('holds the pages, links and attachments of the folder and no people or roles', async () => {
    const root = await folder({
      'index.md': '# Home\n\n[guide](docs/guide.md#install) ![logo](img/logo.png)\n',
      'docs/guide.md': '[back](../index.md) [spec](../files/spec.pdf) [![logo](../img/logo.png)](https://example.com/)\n',
      'img/logo.png': 'PNG',
      'files/spec.pdf': 'PDF',
    });
    const { dir, manifest, records, credentials } = await sealed(root);
    expect(await everyByte(dir)).not.toContain(root);
    expect(credentials).not.toHaveBeenCalled();
    expect(manifest.source).toMatchObject({ kind: 'markdown', instance: 'team-docs', dataset: 'main', adapter: { version } });
    expect(manifest.capabilities).toMatchObject({ pages: { history: 'current-only' }, checkpoint: 'none' });
    expect(manifest.extraction).toMatchObject({ zeroWork: false, consistency: { snapshot: 'best-effort' } });
    expect(manifest.extraction.consistency.gaps).toEqual(codes(records, 'snapshot_limit').map((d) => d.id));
    expect(manifest.streams.map((s) => [s.kind, s.count > 0])).toEqual([
      ['person', false],
      ['role', false],
      ['roleMembership', false],
      ['page', true],
      ['revision', true],
      ['policy', true],
      ['attachment', true],
      ['link', true],
      ['diagnostic', true],
    ]);
    expect(records.page).toHaveLength(2);
    // The logo of two pages is two attachments over one blob.
    expect(records.attachment.map((a) => [a.page, a.filename])).toEqual([
      [pageRef('docs/guide.md'), 'spec.pdf'],
      [pageRef('docs/guide.md'), 'logo.png'],
      [pageRef('index.md'), 'logo.png'],
    ]);
    expect(manifest.blobs).toHaveLength(2);
    const classified = records.link.map((l) => [l.expectedText, l.classification.type]);
    expect(classified).toEqual(expect.arrayContaining([['href="https://example.com/"', 'external']]));
    expect(codes(records, 'linked_image')).toHaveLength(1);
    expect(codes(records, 'missing_permissions_scope')).toHaveLength(0);
  });

  test('places pages, portals and parents as the folders are', async () => {
    const root = await folder({
      'index.md': 'root',
      'README.md': 'also root',
      'top.md': 'top',
      'docs.md': 'beside the folder',
      'docs/README.md': 'docs portal',
      'docs/same.md': 'a',
      'docs/sub/index.md': 'sub portal',
      'docs/sub/README.md': 'sub readme',
      'docs/sub/same.md': 'b',
      'gap/deeper/index.md': 'no page in gap',
      'gap/deeper/leaf/x.md': 'x',
      'lone/y.md': 'y',
    });
    const { records } = await sealed(root);
    const placed = (key: string) => {
      const page = pageOf(records, key);
      return [page.pageKind, page.title, page.pathCandidate.join('/'), page.parent, page.parentMissing];
    };
    expect(placed('index.md')).toEqual(['portal', 'index', 'index', null, false]);
    expect(placed('README.md')).toEqual(['ordinary', 'README', 'README', pageRef('index.md'), false]);
    expect(placed('top.md')).toEqual(['ordinary', 'top', 'top', pageRef('index.md'), false]);
    expect(placed('docs.md')).toEqual(['ordinary', 'docs', 'docs', pageRef('index.md'), false]);
    expect(placed('docs/README.md')).toEqual(['portal', 'docs', 'docs', pageRef('index.md'), false]);
    expect(placed('docs/same.md')).toEqual(['ordinary', 'same', 'docs/same', pageRef('docs/README.md'), false]);
    expect(placed('docs/sub/index.md')).toEqual(['portal', 'sub', 'docs/sub', pageRef('docs/README.md'), false]);
    expect(placed('docs/sub/README.md')).toEqual(['ordinary', 'README', 'docs/sub/README', pageRef('docs/sub/index.md'), false]);
    expect(placed('docs/sub/same.md')).toEqual(['ordinary', 'same', 'docs/sub/same', pageRef('docs/sub/index.md'), false]);
    expect(placed('gap/deeper/index.md')).toEqual(['portal', 'deeper', 'gap/deeper', null, true]);
    expect(placed('gap/deeper/leaf/x.md')).toEqual(['ordinary', 'x', 'gap/deeper/leaf/x', null, true]);
    expect(placed('lone/y.md')).toEqual(['ordinary', 'y', 'lone/y', null, true]);
    expect(
      codes(records, 'index_wins')
        .map((d) => d.sourceRef)
        .sort(),
    ).toEqual([pageRef('README.md'), pageRef('docs/sub/README.md')].sort());
    expect(
      codes(records, 'missing_parent')
        .map((d) => [d.sourceRef, d.sourceLocation])
        .sort(),
    ).toEqual(['gap/deeper/index.md', 'gap/deeper/leaf/x.md', 'lone/y.md'].map((key) => [pageRef(key), key]).sort());
  });

  test('reads names in any script and Unicode form as the file system lists them', async () => {
    const { records } = await sealed(await folder({ '手順/e\u0301.md': '![図](%E5%9B%B3.png) [上](../index.md)', '手順/図.png': 'x', 'index.md': 'i' }));
    expect(records.page.map((p) => p.title).sort()).toEqual(['e\u0301', 'index']);
    expect(records.link.map((l) => l.classification.type)).toEqual(['source', 'source']);
    expect(records.attachment.map((a) => a.filename)).toEqual(['図.png']);
  });

  test('takes an NFD page and image linked in NFC, and keeps the name of the file', async () => {
    const page = 'ガイド'.normalize('NFD');
    const image = 'が.png'.normalize('NFD');
    const root = await folder({ 'index.md': '[p](ガイド.md) ![i](が.png)\n', [`${page}.md`]: 'p', [image]: 'x' });
    const { records } = await sealed(root);
    expect(records.link.map((l) => l.classification.type)).toEqual(['source', 'source']);
    expect(records.attachment.map((a) => a.filename)).toEqual([image]);
    expect(codes(records, 'unused_asset')).toHaveLength(0);
  });

  test('has no root page to point at when the root has neither index.md nor README.md', async () => {
    const { records } = await sealed(await folder({ 'a.md': 'a', 'd/index.md': 'd', 'Index.md': 'not an index' }));
    expect(records.page.map((p) => [p.parent, p.parentMissing])).toEqual([
      [null, false],
      [null, false],
      [null, false],
    ]);
  });

  test('keeps names that differ only in case or Unicode form apart', async () => {
    const inventory: Inventory = await scanFolder({ kind: 'directory', locator: await folder({ 'x.md': 'x' }) }, SELECTION, IMPORT_LIMITS, signal);
    // Not every file system can hold these side by side, so they are put into the listing.
    const files = inventory.files as Map<string, FileEntry>;
    const keys = ['A.md', 'a.md', '\u00e9.md', 'e\u0301.md'];
    for (const key of keys) files.set(key, { ...(files.get('x.md') as FileEntry), key });
    const { pages } = buildPageIndex(inventory, IMPORT_LIMITS);
    expect(new Set(keys.map((key) => pages.get(key)?.ref)).size).toBe(4);
  });

  test('keeps each body byte for byte and says what the source does not know', async () => {
    const bodies = {
      'bom.md': '﻿---\r\ntitle: front matter\r\ndate: 2001-02-03\r\nauthor: someone\r\n---\r\nbody\r\n',
      'empty.md': '',
      'plain.md': 'no newline at the end',
    };
    const root = await folder({ ...bodies, 'a.md': '![x](f.bin)', 'f.bin': 'bytes' });
    await utimes(join(root, 'plain.md'), new Date('2001-02-03T00:00:00Z'), new Date('2001-02-03T00:00:00Z'));
    const { records, manifest, dir } = await sealed(root);
    for (const [key, body] of Object.entries(bodies)) {
      const page = pageOf(records, key);
      expect(page).toMatchObject({ creator: null, historyAccess: 'unknown', historyAccessEvidence: ['Only the current file is available'] });
      expect(page.createdAt).toBeUndefined();
      const revision = records.revision.filter((r) => r.page === page.ref);
      expect(revision).toEqual([
        expect.objectContaining({ ref: page.currentRevision, ordinal: 0, current: true, author: null, date: null, dateKnown: false, historicalAccess: null }),
      ]);
      expect(Buffer.from(revision[0].body).equals(Buffer.from(body))).toBe(true);
      expect(revision[0].bodySha256).toBe(sha(body));
    }
    expect(await everyByte(dir)).not.toContain('2001-02-03T00:00:00');

    const diagnostics = new Map(records.diagnostic.map((d) => [d.id, d]));
    for (const subject of [...records.page, ...records.attachment]) {
      const policy = records.policy.find((p) => p.subject === subject.ref);
      expect(policy).toMatchObject({ coverage: 'absent', mode: 'explicit', bindings: [], expectedAccess: null });
      expect(policy?.losses.map((id) => diagnostics.get(id)?.code)).toEqual(['import.markdown.missing_permission']);
      expect(diagnostics.get(policy?.losses[0] as string)?.sourceRef).toBe(subject.ref);
    }
    expect(records.policy).toHaveLength(records.page.length + records.attachment.length);
    expect(records.policy.find((p) => p.subject === records.attachment[0].ref)?.evidence).toEqual(records.attachment[0].accessEvidence);
    expect(records.attachment[0]).toMatchObject({ author: null, declaredMime: null, accessCoverage: 'absent', size: 5, sha256: sha('bytes') });
    expect(codes(records, 'missing_author')).toHaveLength(records.page.length + records.revision.length + records.attachment.length);
    expect(codes(records, 'missing_history')).toHaveLength(records.page.length);
    for (const suffix of ['missing_dates', 'snapshot_limit', 'unavailable_page_data']) expect(codes(records, suffix)).toHaveLength(1);
    expect(manifest.extraction.decisions).toEqual([]);
    const id = `markdown:missing_dates:${sha(canonicalJson([null, null], 1000))}`;
    expect(codes(records, 'missing_dates')[0]).toMatchObject({ id, scope: 'selection', disposition: 'requires-decision', decisionScope: 'target-plan' });
  });

  test('keeps one diagnostic for every unused and left out file, past any summary size', async () => {
    const files: Record<string, string> = {
      'a.md': '![x](shared.png) ![y](shared.png)\n\n[unused]: only-unused.png\n',
      'b.md': '![x](shared.png)\n\n![z][d]\n\n[d]: shared.png\n[d]: only-duplicate.png\n',
      'shared.png': 'S',
      'only-unused.png': 'U',
      'only-duplicate.png': 'D',
    };
    for (let i = 0; i < 201; i++) files[`assets/unused-${i}.bin`] = 'u';
    for (let i = 0; i < 201; i++) files[`skip/drop-${i}.md`] = 'd';
    files['dropped/a.md'] = 'd';
    files['dropped/b.md'] = 'd';
    const root = await folder(files);
    const opened = watchOpens();
    const { records, manifest } = await sealed(root, { selection: { ...SELECTION, exclude: ['skip/*', 'dropped/**'] } });
    expect(records.attachment).toHaveLength(2);
    expect(manifest.blobs).toHaveLength(1);
    const unused = codes(records, 'unused_asset');
    expect(unused).toHaveLength(203);
    expect(unused.map((d) => d.sourceLocation)).toEqual(expect.arrayContaining(['only-unused.png', 'only-duplicate.png', 'assets/unused-200.bin']));
    expect(unused[0]).toMatchObject({ severity: 'warning', disposition: 'info', information: 'none', scope: 'selection' });
    expect(codes(records, 'outside_selection')).toHaveLength(202);
    expect(new Set(records.diagnostic.map((d) => d.id)).size).toBe(records.diagnostic.length);
    const source = await realpath(root);
    const read = new Set(opened.filter((path) => path.startsWith(`${source}/`)).map((path) => relative(source, path)));
    expect([...read].sort()).toEqual(['a.md', 'b.md', 'shared.png']);
  });

  test('says once that no attachment access could be read when there is none', async () => {
    const { records } = await sealed(await folder({ 'a.md': 'a' }));
    expect(codes(records, 'missing_permissions_scope')).toHaveLength(1);
  });
});

describe('the edge of the folder', () => {
  test('reads nothing outside it, however a page or a link names it', async () => {
    const base = await tempDir();
    const secret = 'TOP-SECRET-OUTSIDE';
    await writeFiles(base, { 'secret.md': secret, 'secret.png': secret, 'outside/inner.md': secret });
    const root = join(base, 'source');
    const written = [
      '../secret.md',
      '../../secret.png',
      '%2e%2e/secret.md',
      '%2E%2E%2Fsecret.md',
      '..%2fsecret.md',
      '..%5csecret.md',
      join(base, 'secret.md'),
      join(base, 'secret.png'),
      `file://${join(base, 'secret.md')}`,
      `//localhost${join(base, 'secret.md')}`,
      'sub/../../secret.md',
    ];
    await writeFiles(root, {
      'a.md': `${written.map((address) => `[l](<${address}>) ![i](<${address}>)`).join('\n')}\n<img src="../secret.png">\n<a href="${join(base, 'secret.md')}">x</a>\n[d]: ../secret.png\n`,
      'sub/b.md': '[l](../../secret.md) ![i](../../outside/inner.md) [link](../linked.md)',
    });
    // Left out by the selection, so it is not refused; nothing may follow it.
    await symlink(join(base, 'secret.md'), join(root, 'linked.md'));
    const opened = watchOpens();
    const { dir, records } = await sealed(root, { selection: { ...SELECTION, exclude: ['linked.md'] } });
    expect(records.attachment).toEqual([]);
    const source = await realpath(root);
    const bundles = [dirname(dir), await realpath(dirname(dir))];
    const elsewhere = opened.filter((path) => ![`${source}/`, ...bundles].some((allowed) => path.startsWith(allowed)));
    expect(elsewhere).toEqual([]);
    expect(await everyByte(dir)).not.toContain(secret);
  });

  test.each([
    ['a file symlink', (root: string, out: string) => symlink(join(out, 'secret.md'), join(root, 'l.md'))],
    ['a folder symlink', (root: string, out: string) => symlink(out, join(root, 'dir'))],
    ['a relative symlink', (root: string) => symlink('../outside/secret.md', join(root, 'l.png'))],
  ])('refuses %s to outside without reading through it', async (_name, link) => {
    const base = await tempDir();
    await writeFiles(base, { 'outside/secret.md': 'TOP-SECRET-OUTSIDE', 'source/a.md': '[l](l.md) [d](dir/secret.md)' });
    await link(join(base, 'source'), join(base, 'outside'));
    const opened = watchOpens();
    const { run, dir } = await prepare(join(base, 'source'));
    await expect(run).rejects.toMatchObject({ code: 'import.source.unsupported_entry' });
    expect(opened.filter((path) => path.includes('secret') || path.includes('l.md') || path.includes('dir'))).toEqual([]);
    await expect(readdir(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('refuses an output that is the folder or inside it, under any spelling', async () => {
    const root = await folder({ 'a.md': 'a', 'sub/b.md': 'b' });
    const alias = join(await tempDir(), 'alias');
    await symlink(root, alias);
    const before = await snapshot(root);
    for (const dir of [
      root,
      join(root, 'bundle'),
      join(root, 'sub', 'bundle'),
      relative(process.cwd(), join(root, 'bundle')),
      join(alias, 'bundle'),
      join(await realpath(root), 'bundle'),
    ]) {
      const { run } = await prepare(root, { dir });
      await expect(run).rejects.toMatchObject({ code: 'import.input.output_overlap' });
    }
    expect(await snapshot(root)).toEqual(before);
    await sealed(root, { dir: join(dirname(root), 'bundle') });
    expect(await snapshot(root)).toEqual(before);
  });
});

describe('a run that cannot be trusted', () => {
  const tree = { 'a.md': '![x](f.bin)', 'b.md': '![x](f.bin) second', 'f.bin': 'asset', 'unused.bin': 'u' };

  /** Runs `change` once, at the first sink operation `when` matches. */
  function during(
    root: string,
    change: (root: string) => Promise<unknown>,
    when = (operation: string, kind?: string) => operation === 'record' && kind === 'revision',
  ) {
    let done = false;
    return intercept(async (operation, record) => {
      if (done || !when(operation, record?.kind)) return;
      done = true;
      await change(root);
    });
  }

  const unsealed = async (dir: string) => expect(readManifest(dir)).rejects.toMatchObject({ code: 'import.bundle.unsealed' });

  test.each([
    ['a read page is rewritten', (root: string) => writeFile(join(root, 'a.md'), 'other')],
    ['a page yet to be read is rewritten', (root: string) => writeFile(join(root, 'b.md'), 'other')],
    ['a file is added', (root: string) => writeFile(join(root, 'new.md'), 'new')],
    ['an unread file is removed', (root: string) => rm(join(root, 'unused.bin'))],
    ['a modification time moves', (root: string) => utimes(join(root, 'unused.bin'), new Date(0), new Date(0))],
    ['a symlink appears', (root: string) => symlink('/etc/hosts', join(root, 'late'))],
  ])('is not sealed when %s', async (_name, change) => {
    const root = await folder(tree);
    const { run, dir, failures } = await prepare(root, { importer: during(root, change) });
    await expect(run).rejects.toMatchObject({ code: 'import.source.changed' });
    expect(failures).toEqual([expect.objectContaining({ code: 'import.source.changed', message: 'The source changed during reading.' })]);
    await unsealed(dir);
  });

  test('notices a shared asset that reads differently the second time', async () => {
    const root = await folder(tree);
    let blobs = 0;
    const changing = during(
      root,
      (dir) => writeFile(join(dir, 'f.bin'), 'ASSET'),
      (operation) => operation === 'blob' && ++blobs === 2,
    );
    const { run } = await prepare(root, { importer: changing });
    await expect(run).rejects.toMatchObject({ code: 'import.source.changed' });
  });

  test('reports a fixed code when an asset cannot be read while its blob is taken', async () => {
    for (const [change, code] of [
      [(root: string) => rm(join(root, 'f.bin')), 'import.source.changed'],
      [
        async () => {
          const { open } = fsPromises;
          jest
            .spyOn(fsPromises, 'open')
            .mockImplementation((path, ...rest) =>
              String(path).endsWith('/f.bin') ? Promise.reject(Object.assign(new Error('/private/path'), { code: 'EIO' })) : open(path, ...rest),
            );
        },
        'import.source.read_failed',
      ],
    ] as const) {
      const root = await folder(tree);
      const failing = intercept(async (operation) => {
        if (operation === 'blob') await change(root);
      });
      const { run, failures } = await prepare(root, { importer: failing });
      await expect(run).rejects.toMatchObject({ code });
      expect(JSON.stringify(failures)).not.toContain('/private/path');
    }
  });

  test('stops on abort, cannot be resumed, and succeeds when run again from the start', async () => {
    const root = await folder(tree);
    const controller = new AbortController();
    const aborted = await prepare(root, { signal: controller.signal, importer: during(root, async () => controller.abort()) });
    await expect(aborted.run).rejects.toMatchObject({ code: 'import.bundle.aborted' });
    await unsealed(aborted.dir);
    const resumed = await prepare(root, { dir: aborted.dir, mode: 'resume' });
    await expect(resumed.run).rejects.toMatchObject({ code: 'import.checkpoint.unsupported' });
    await sealed(root);
  });

  test.each([
    ['a page link', { 'a.md': 'fine', 'b.md': '[x](https://user:hunter2@example.com/)' }],
    ['an unused definition', { 'a.md': 'fine', 'b.md': '[r]: https://example.com/?token=hunter2' }],
    ['an HTML attribute', { 'a.md': 'fine', 'b.md': '![x](f.bin)\n\n<a href="a.md?sig=hunter2">x</a>', 'f.bin': 'x' }],
  ])('leaves no trace of credentials found in %s', async (_name, files) => {
    const root = await folder(files);
    const { run, dir, failures } = await prepare(root);
    const error = await run.catch((e) => e);
    expect(error).toMatchObject({ code: 'import.source.credential_in_content' });
    await unsealed(dir);
    const output = await everyByte(dir);
    expect(output).not.toContain('hunter2');
    expect(output).not.toContain(encodeURIComponent('b.md'));
    for (const text of [JSON.stringify(failures), error.message, JSON.stringify(error.context)]) {
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain(root);
    }
  });

  test.each([
    ['invalid UTF-8', Uint8Array.from([0x61, 0xff]), 'import.source.invalid_encoding'],
    ['a body over the limit', new Uint8Array(IMPORT_LIMITS.bodyBytes + 1), 'import.bound.exceeded'],
  ])('stops on %s without quoting the file', async (_name, content, code) => {
    const { run, failures } = await prepare(await folder({ 'a.md': content }));
    await expect(run).rejects.toMatchObject({ code });
    expect(failures).toEqual([expect.objectContaining({ code })]);
  });

  test('stops on an asset over the blob limit', async () => {
    const { run } = await prepare(await folder({ 'a.md': '![x](f.bin)', 'f.bin': new Uint8Array(IMPORT_LIMITS.blobBytes + 1) }));
    await expect(run).rejects.toMatchObject({ code: 'import.bound.exceeded' });
  });

  (process.getuid?.() === 0 ? test.skip : test)('stops on a page that may not be read', async () => {
    const root = await folder({ 'a.md': 'a' });
    await chmod(join(root, 'a.md'), 0o000);
    const { run } = await prepare(root);
    await expect(run).rejects.toMatchObject({ code: 'import.source.read_failed' });
  });

  test('keeps two runs at once apart', async () => {
    const [one, two] = await Promise.all([
      sealed(await folder({ 'one.md': '![x](f.bin)', 'f.bin': '1' }), { selection: { instance: 'i', dataset: 'one' } }),
      sealed(await folder({ 'two.md': '![x](f.bin)', 'f.bin': '2' }), { selection: { instance: 'i', dataset: 'two' } }),
    ]);
    expect([one.records.page.map((p) => p.title), one.records.attachment.map((a) => a.sha256)]).toEqual([['one'], [sha('1')]]);
    expect([two.records.page.map((p) => p.title), two.records.attachment.map((a) => a.sha256)]).toEqual([['two'], [sha('2')]]);
  });
});

describe('a folder with many files', () => {
  setFlagsFromString('--expose_gc');
  const collectGarbage = runInNewContext('gc') as () => void;
  const retained = () => {
    collectGarbage();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };

  const PAGES = 80;
  const SIZE = 128 * 1024;

  test('reads one body or asset at a time and keeps none of them', async () => {
    const files: Record<string, string | Uint8Array> = {};
    for (let i = 0; i < PAGES; i++) {
      const id = String(i).padStart(2, '0');
      files[`p${id}.md`] = `![x](f${id}.bin)\n\n\`\`\`\n${String.fromCharCode(97 + (i % 26)).repeat(SIZE)}\n\`\`\`\n`;
      files[`f${id}.bin`] = new Uint8Array(SIZE).fill(i);
    }
    const root = await folder(files);
    const source = await realpath(root);

    const open = new Set<string>();
    let mostOpen = 0;
    const events: string[] = [];
    const realOpen = fsPromises.open;
    jest.spyOn(fsPromises, 'open').mockImplementation(async (path, ...rest) => {
      const handle = await realOpen(path, ...rest);
      const name = String(path);
      if (!name.startsWith(`${source}/`)) return handle;
      open.add(name);
      mostOpen = Math.max(mostOpen, open.size);
      events.push(`open ${relative(source, name)}`);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        open.delete(name);
        await close();
      };
      return handle;
    });

    const samples: number[] = [];
    const watched = intercept((_operation, record) => {
      if (record?.kind !== 'revision') return;
      events.push(`sent ${record.page.slice('page/'.length)}`);
      samples.push(retained());
    });
    const { run } = await prepare(root, { importer: watched });
    await run;

    expect(mostOpen).toBe(1);
    // A page is opened only after the one before it was handed to the sink.
    const firstPass = events.slice(0, events.indexOf(`sent p${PAGES - 1}.md`) + 1).filter((e) => e.startsWith('sent') || e.endsWith('.md'));
    expect(firstPass).toEqual(Array.from({ length: PAGES }, (_, i) => `p${String(i).padStart(2, '0')}.md`).flatMap((key) => [`open ${key}`, `sent ${key}`]));
    // Holding either the bodies or the assets would grow by SIZE for each page sampled.
    expect(samples).toHaveLength(PAGES);
    const growth = Math.max(...samples.slice(5)) - samples[4];
    expect(growth).toBeLessThan(((PAGES - 5) * SIZE) / 2);
  });
});
