/**
 * The built `crowi-admin import` and the built api server against a new wiki: the folder, mapping and view expectations
 * of the operator guide for importing a Markdown folder (`operations/import-markdown-folder`), from `prepare` to what
 * each user can read. The guide shows the same folder and mapping; keep them equal.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createImportWikiFixture, type ImportWikiFixture, type ImportWikiServer } from './import-plan-wiki-fixture';
import { createImportRunnerFixture, type ImportRunnerFixture, MARKDOWN_SOURCE, REPO_ROOT } from './import-runner-fixture';

const BIN = path.join(REPO_ROOT, 'packages/admin-cli/dist/bin.js');
const PASSWORD = 'import-guide-test-password-1';
const PNG_GUIDE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4oaEBAALUARkFUI+kAAAAAElFTkSuQmCC', 'base64');
const PNG_MATERIAL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQiDoBAAH4AUspz9deAAAAAElFTkSuQmCC', 'base64');

const FILES: Record<string, string | Buffer> = {
  'index.md': '# 社内手引き\n[勤務案内](案内/index.md)\n![案内図](図.png)\n',
  '案内/index.md': '# 勤務案内\n[連絡先](連絡%20先.markdown#連絡先)\n',
  '案内/README.md': '# 補足\n',
  '案内/連絡 先.markdown': '# 連絡先\n![案内図][図]\n\n[図]: ../図.png\n',
  '部門/index.md': '# 部門\n[手順](共有/手順.md)\n',
  '部門/共有/手順.md': '# 手順\n[部門の案内](../index.md)\n![資料図](資料%20図.png)\n',
  '図.png': PNG_GUIDE,
  '部門/共有/資料 図.png': PNG_MATERIAL,
  'メモ.txt': '作業メモ\n',
};

/** The source bytes of each attachment, by the name it is attached under. */
const ATTACHMENT_BYTES: Record<string, Buffer> = { '図.png': PNG_GUIDE, '資料 図.png': PNG_MATERIAL };

const DEPARTMENT_PAGE = 'page/%E9%83%A8%E9%96%80%2Findex.md';

/** The pages of the folder: where each goes, its parent's file, the links of its body and its attachments. */
const PAGES = [
  {
    file: 'index.md',
    path: '/資料/',
    parent: null,
    links: ['/資料/案内/', 'attachment:図.png'],
    attachments: ['図.png'],
  },
  { file: '案内/index.md', path: '/資料/案内/', parent: 'index.md', links: ['/資料/案内/連絡+先#連絡先'], attachments: [] },
  { file: '案内/README.md', path: '/資料/案内/README', parent: '案内/index.md', links: [], attachments: [] },
  { file: '案内/連絡 先.markdown', path: '/資料/案内/連絡 先', parent: '案内/index.md', links: ['attachment:図.png'], attachments: ['図.png'] },
  { file: '部門/index.md', path: '/資料/部門/', parent: 'index.md', links: ['/資料/部門/共有/手順'], attachments: [] },
  {
    file: '部門/共有/手順.md',
    path: '/資料/部門/共有/手順',
    parent: '部門/index.md',
    links: ['/資料/部門/', 'attachment:資料 図.png'],
    attachments: ['資料 図.png'],
  },
];
const ALL_PATHS = PAGES.map((page) => page.path);
const DEPARTMENT_PATHS = ALL_PATHS.filter((each) => each.startsWith('/資料/部門/'));
const READABLE: Record<'reader' | 'member' | 'outsider', string[]> = {
  reader: ALL_PATHS.filter((each) => !DEPARTMENT_PATHS.includes(each)),
  member: ALL_PATHS,
  outsider: [],
};

/** The page ref `page/<the UTF-8 bytes of the relative path, all but A-Za-z0-9-._~ as %XX>`. */
const pageRef = (file: string) => `page/${encodeURIComponent(file).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

jest.setTimeout(300_000);

let fixture: ImportRunnerFixture;
let wiki: ImportWikiFixture;
let work: string;
let server: ImportWikiServer;
let roles: { steward: string; viewers: string; department: string };
let planFile: string;

const at = (name: string) => path.join(work, name);
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

type Run = { code: number | null; stdout: string; stderr: string };

/** The commands still running: a test that timed out leaves one, which must end before the database is dropped. */
const running = new Map<ChildProcess, Promise<unknown>>();

async function admin(args: string[]): Promise<Run> {
  const env = { PATH: process.env.PATH, HOME: path.join(fixture.root, 'home'), TMPDIR: path.join(fixture.root, 'tmp') };
  const child = spawn(process.execPath, [BIN, ...args], { cwd: fixture.project, env, timeout: 240_000, killSignal: 'SIGKILL' });
  const closed = once(child, 'close');
  running.set(
    child,
    closed.finally(() => running.delete(child)).catch(() => undefined),
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  child.stdin.end();
  const [code] = await closed;
  return { code, stdout, stderr };
}

const run = (args: string[]): Promise<Run> => admin(['import', ...args]);

type Answer = { status: number; text: string; bytes: Buffer; json: any };

async function api(url: string, init: { token?: string; method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  const response = await fetch(`${server.url}/api${url}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: a downloaded file.
  }
  return { status: response.status, text, bytes, json };
}

async function login(username: string): Promise<string> {
  const { email, password } = wiki.users[username];
  const answer = await api('/auth/login', { method: 'POST', body: { email, password } });
  expect(answer.status).toBe(200);
  return answer.json.accessToken;
}

/** Creates the three roles and their members on the running server, as an administrator does on the admin screens. */
async function createRoles(): Promise<void> {
  const token = await login('admin');
  let operation = 0;
  const post = async (url: string, body: unknown) => {
    const answer = await api(url, { token, method: 'POST', headers: { 'idempotency-key': `import-guide-${++operation}` }, body });
    expect(answer.status).toBeLessThan(300);
    return answer.json;
  };
  const role = async (displayName: string, members: string[]): Promise<string> => {
    const id: string = (await post('/admin/roles', { displayName })).role.id;
    for (const username of members) await post(`/admin/roles/${id}/members`, { userId: wiki.users[username].id });
    return id;
  };
  roles = {
    steward: await role('取り込みの管理', ['admin']),
    viewers: await role('資料閲覧者', ['reader', 'member']),
    department: await role('部門', ['member']),
  };
}

/** The mapping file of the guide, with the values of this run. */
const mappingFile = (bundleDigest: string, missingParents: string, except: boolean) => ({
  version: '1.0',
  bundleDigest,
  prefix: '/資料',
  rolePrefix: 'Imported',
  targetOrigins: [],
  rootPage: 'page/index.md',
  accept: { missingAuthors: 'missing-person', conversionLosses: 'accept', missingParents },
  access: {
    steward: roles.steward,
    unknownPages: { roles: [{ id: roles.viewers, level: 'read' }] },
    differentFiles: 'like-page',
    differentHistory: 'current-only',
    ...(except ? { except: [{ page: DEPARTMENT_PAGE, scope: 'subtree', unknownPages: { roles: [{ id: roles.department, level: 'read' }] } }] } : {}),
  },
});

/** The fields of a mapping file that are still `"?"`. */
const unanswered = (value: unknown, field = ''): string[] => {
  if (value === '?') return [field];
  if (Array.isArray(value)) return value.flatMap((each, i) => unanswered(each, `${field}.${i}`));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value)
    .filter(([key]) => key !== '_help')
    .flatMap(([key, each]) => unanswered(each, field === '' ? key : `${field}.${key}`));
};

beforeAll(async () => {
  fixture = await createImportRunnerFixture();
  work = path.join(fixture.root, 'work');
  for (const dir of [work, path.join(fixture.root, 'home'), path.join(fixture.root, 'tmp')]) await mkdir(dir);
  for (const [file, content] of Object.entries(FILES)) {
    const target = path.join(work, 'input', file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  wiki = await createImportWikiFixture(fixture.project, { signIn: { usernames: ['reader', 'member', 'outsider'], password: PASSWORD } });
  server = await wiki.startServer();
  await createRoles();
  await server.stop();
});

afterAll(async () => {
  try {
    for (const child of running.keys()) child.kill('SIGKILL');
    await Promise.all(running.values());
    await wiki?.drop();
  } finally {
    await fixture?.cleanup();
  }
});

test('AC-11: the folder goes from prepare to both rebuilds, without the source folder after prepare', async () => {
  const selection = at('selection.json');
  await writeFile(selection, JSON.stringify({ instance: '社内資料', dataset: '手引き' }));
  const bundle = at('bundle');
  const prepared = await run([
    'prepare',
    MARKDOWN_SOURCE,
    '--out',
    bundle,
    '--input-kind',
    'directory',
    '--input',
    at('input'),
    '--selection',
    selection,
    '--json',
  ]);
  expect(prepared).toMatchObject({ code: 0 });
  expect(JSON.parse(prepared.stdout).report).toMatchObject({ counts: { page: 6, revision: 6, attachment: 3 }, blobCount: 2 });
  await rename(at('input'), at('input-moved'));

  const starter = at('starter.json');
  expect(await run(['plan', bundle, '--write-mapping', starter, '--lang', 'ja'])).toMatchObject({ code: 3 });
  const filled = JSON.parse(await readFile(starter, 'utf8'));
  expect(unanswered(filled).sort()).toEqual(
    [
      'accept.conversionLosses',
      'accept.missingAuthors',
      'accept.missingParents',
      'access.differentFiles',
      'access.steward',
      'access.unknownPages',
      'prefix',
      'rolePrefix',
      'rootPage',
    ].sort(),
  );
  expect(filled).toMatchObject({ targetOrigins: [], access: { differentHistory: 'current-only' } });
  expect(filled._help.rootPage.join('\n')).toContain('通常はこれ');

  const mapping = at('mapping.json');
  const unfinished = at('unfinished-plan.json');
  await writeFile(mapping, JSON.stringify(mappingFile(filled.bundleDigest, '?', false)));
  expect(await run(['plan', bundle, '--mapping', mapping, '--out', unfinished])).toMatchObject({ code: 3 });
  expect(await exists(unfinished)).toBe(false);

  await writeFile(mapping, JSON.stringify(mappingFile(filled.bundleDigest, 'preserve-path', false)));
  const first = await run(['plan', bundle, '--mapping', mapping, '--out', at('first-plan.json'), '--json']);
  expect(first).toMatchObject({ code: 0 });
  const department = JSON.parse(first.stdout).report.pages.find((page: { path: string }) => page.path === '/資料/部門/');
  expect(department).toMatchObject({ ref: DEPARTMENT_PAGE });

  planFile = at('plan.json');
  await writeFile(mapping, JSON.stringify(mappingFile(filled.bundleDigest, 'preserve-path', true)));
  const planned = await run(['plan', bundle, '--mapping', mapping, '--out', planFile, '--json']);
  expect(planned).toMatchObject({ code: 0 });
  const digest = JSON.parse(planned.stdout).report.planDigest;

  const args = [bundle, '--plan', planFile];
  expect(await run(['apply', ...args, '--accept', digest, '--yes'])).toMatchObject({ code: 0 });
  expect(await run(['verify', ...args])).toMatchObject({ code: 0 });
  expect(await admin(['rebuild', 'rendered-ast'])).toMatchObject({ code: 0 });
  expect(await admin(['rebuild', 'backlink'])).toMatchObject({ code: 0 });

  server = await wiki.startServer();
});

const getPage = (token: string, pagePath: string) => api(`/pages?path=${encodeURIComponent(pagePath)}`, { token });

/** The destinations of the inline links and images and of the reference definitions, percent-decoded; a space of a page path stays `+`. */
const destinations = (body: string): string[] =>
  [...body.matchAll(/\]\(\s*<?([^)\s>]+)>?\s*\)|^\[[^\]]+\]:\s*<?([^\s>]+)>?/gm)].map((match) => decodeURIComponent(match[1] ?? match[2]));

test('AC-15: the paths, parents, link destinations and attachments are those of the guide', async () => {
  const plan = JSON.parse(await readFile(planFile, 'utf8'));
  const planned = Object.fromEntries(plan.pages.map((page: { ref: string }) => [page.ref, page]));
  expect(plan.pages).toHaveLength(PAGES.length);
  for (const page of PAGES) {
    expect(planned[pageRef(page.file)]).toMatchObject({ path: page.path, parent: page.parent === null ? null : pageRef(page.parent) });
  }

  const token = await login('member');
  expect(await getPage(token, '/資料/部門/共有/')).toMatchObject({ status: 404 });
  for (const page of PAGES) {
    const answer = await getPage(token, page.path);
    expect(answer.status).toBe(200);
    const attachments = (await api(`/pages/${answer.json.page._id}/attachments`, { token })).json.attachments;
    expect(attachments.map((each: { originalName: string }) => each.originalName)).toEqual(page.attachments);
    for (const attachment of attachments) {
      const download = await api(`/attachments/${attachment._id}/download`, { token });
      expect(download.status).toBe(200);
      expect(download.bytes).toEqual(ATTACHMENT_BYTES[attachment.originalName]);
    }
    const expected = page.links.map((link) => {
      if (!link.startsWith('attachment:')) return link;
      const name = link.slice('attachment:'.length);
      return `/api/attachments/${attachments.find((each: { originalName: string }) => each.originalName === name)._id}`;
    });
    expect(destinations(answer.json.page.revision.body)).toEqual(expected);
    // The definition is of use only while the image still refers to it.
    if (page.file === '案内/連絡 先.markdown') expect(answer.json.page.revision.body).toContain('![案内図][図]');
  }
});

test('AC-16: each user reads exactly the pages, lists, attachments, revisions and history of the guide', async () => {
  const member = await login('member');
  const known = new Map<string, { id: string; body: string; attachments: { _id: string; originalName: string }[] }>();
  for (const page of PAGES) {
    const found = (await getPage(member, page.path)).json.page;
    const attachments = (await api(`/pages/${found._id}/attachments`, { token: member })).json.attachments;
    known.set(page.path, { id: found._id, body: found.revision.body, attachments });
  }

  for (const [username, readable] of Object.entries(READABLE)) {
    const token = await login(username);
    for (const page of PAGES) {
      const { id, body, attachments } = known.get(page.path) as NonNullable<ReturnType<typeof known.get>>;
      const byPath = await getPage(token, page.path);
      const list = await api(`/pages/${id}/attachments`, { token });
      const revisions = await api(`/pages/${id}/revisions`, { token });
      const history = await api(`/pages/${id}/history`, { token });

      if (readable.includes(page.path)) {
        expect({ username, path: page.path, status: byPath.status }).toEqual({ username, path: page.path, status: 200 });
        expect(list.status).toBe(200);
        expect(list.json.attachments.map((each: { originalName: string }) => each.originalName)).toEqual(page.attachments);
        for (const attachment of attachments) {
          const download = await api(`/attachments/${attachment._id}/download`, { token });
          expect(download.status).toBe(200);
          expect(download.bytes).toEqual(ATTACHMENT_BYTES[attachment.originalName]);
        }
        expect(revisions.status).toBe(200);
        expect(revisions.json.revisions).toHaveLength(1);
        expect(history.status).toBe(200);
        const contentRows = history.json.entries.filter((entry: { type: string }) => entry.type === 'content_revision');
        expect(contentRows.map((entry: { revisionId: string }) => entry.revisionId)).toEqual([revisions.json.revisions[0]._id]);
        continue;
      }

      const refused = [
        { answer: byPath, status: 403, code: 'PAGE_NOT_GRANTED' },
        { answer: list, status: 404, code: 'PAGE_NOT_FOUND' },
        { answer: revisions, status: 404, code: 'PAGE_NOT_FOUND' },
        { answer: history, status: 404, code: 'PAGE_NOT_FOUND' },
      ];
      for (const attachment of attachments) {
        refused.push({ answer: await api(`/attachments/${attachment._id}/download`, { token }), status: 404, code: 'ATTACHMENT_NOT_FOUND' });
      }
      for (const { answer, status, code } of refused) {
        expect({ username, path: page.path, status: answer.status, code: answer.json?.error?.code ?? answer.json?.code }).toEqual({
          username,
          path: page.path,
          status,
          code,
        });
        for (const secret of [...body.split('\n').filter((line) => line.trim() !== ''), ...attachments.map((attachment) => attachment.originalName)]) {
          expect(answer.text).not.toContain(secret);
        }
      }
    }

    const listed = await api(`/pages/list?path=${encodeURIComponent('/資料/')}`, { token });
    expect(listed.status).toBe(200);
    const paths = [...(listed.json.portalPage ? [listed.json.portalPage] : []), ...listed.json.pages].map((page: { path: string }) => page.path);
    expect({ username, paths: paths.sort() }).toEqual({ username, paths: [...readable].sort() });

    if (username === 'reader') {
      const department = await api(`/pages/list?path=${encodeURIComponent('/資料/部門/')}`, { token });
      expect(department.status).toBe(200);
      expect(department.json.portalPage ?? null).toBeNull();
      expect(department.json.pages).toEqual([]);
    }
  }
});
