// The importer against a fake service, through the SDK's prepareImport and its validator. Nothing leaves the process.
import {
  createImportTrialCollector,
  IMPORT_LIMITS,
  ImportCheckpointInvalidError,
  type ImportCheckRequest,
  type ImportReadRequest,
  type ImportRecord,
  type ImportSink,
  inspectImporter,
  sha256Hex,
} from '@crowi/import-contract';

import { version } from '../package.json';
import { createConfluenceImporter } from './importer';
import { cleanup, everyByte, exists, prepare, type Records, sealed, selectionOf } from './importer-fixtures';
import plugin from './index';
import { CONFLUENCE_OBSERVATION } from './observation';
import {
  attachmentDto,
  basicOf,
  CLOUD,
  EMAIL,
  fakeCloud,
  fileResponse,
  folderDto,
  handbook,
  jsonResponse,
  LOCATOR,
  type Override,
  pageDto,
  redirectResponse,
  SIGNATURE,
  type SiteModel,
  spaceDto,
  statusResponse,
  TOKEN,
} from './test-fixtures';

afterEach(cleanup);

const revisionOf = (records: Records, pageRef: string) => records.revision.find((item) => item.page === pageRef) as Records['revision'][number];
const pageOf = (records: Records, ref: string) => records.page.find((item) => item.ref === ref) as Records['page'][number];
const codes = (records: Records, suffix: string) => records.diagnostic.filter((item) => item.code === `import.confluence.${suffix}`);
const pathsOf = (cloud: ReturnType<typeof fakeCloud>) =>
  cloud.calls.map((call) => `${call.url.hostname === 'api.media.atlassian.com' ? 'media:' : ''}${call.url.pathname}`);
const bodiesGet = (cloud: ReturnType<typeof fakeCloud>) => cloud.calls.filter((call) => call.url.searchParams.get('body-format') === 'storage');

async function failure(cloud: ReturnType<typeof fakeCloud>, options: Parameters<typeof prepare>[1] = {}) {
  const { dir, run } = await prepare(cloud, options);
  const code = await run.then(
    () => null,
    (error) => (error as { code: string }).code,
  );
  return { dir, code, manifest: await exists(`${dir}/manifest.json`) };
}

const modelWith = (change: (model: SiteModel) => void): SiteModel => {
  const model = handbook();
  change(model);
  return model;
};

describe('the descriptor and the principal', () => {
  test('is a plugin of the confluence source that the SDK accepts', async () => {
    expect(plugin).toMatchObject({ name: '@crowi/plugin-import-confluence', version });
    expect(plugin.importer).toMatchObject({
      sourceKind: 'confluence',
      adapter: { name: '@crowi/plugin-import-confluence', version },
      contractVersions: ['1.0'],
      inputs: ['api'],
    });
    expect(inspectImporter(plugin.importer).compatible).toBe(true);

    const { manifest, records } = await sealed(fakeCloud());
    expect(manifest.source).toMatchObject({ kind: 'confluence', instance: 'example-wiki', dataset: 'handbook' });
    expect(records.page.map((page) => page.ref)).toEqual(['page/101', 'page/folder%3A102', 'page/103']);
    expect([records.role, records.roleMembership]).toEqual([[], []]);
  });

  test('sends Basic credentials of the selection email and token to the site only', async () => {
    const cloud = fakeCloud();
    await sealed(cloud);
    for (const call of cloud.calls) {
      if (call.url.origin === CLOUD) expect(call.headers.Authorization).toBe(`Basic ${basicOf(EMAIL, TOKEN)}`);
      else expect(call.headers).toEqual({ 'Accept-Encoding': 'identity' });
    }
    expect(cloud.calls.some((call) => call.url.origin !== CLOUD)).toBe(true);
  });

  test.each([
    ['anonymous', { type: 'anonymous' }],
    ['without an account id', { type: 'known' }],
  ])('refuses a principal that is %s', async (_name, me) => {
    await expect(failure(fakeCloud(modelWith((model) => Object.assign(model, { me }))))).resolves.toMatchObject({
      code: 'import.source.access_denied',
      manifest: false,
    });
  });

  test('stops when the principal at the end is another account', async () => {
    let asked = 0;
    const cloud = fakeCloud(handbook(), (url) => {
      if (url.pathname !== '/wiki/rest/api/user/current') return undefined;
      asked += 1;
      return jsonResponse({ type: 'known', accountId: asked > 2 ? 'account-other' : 'account-me' });
    });
    await expect(failure(cloud)).resolves.toMatchObject({ code: 'import.source.changed', manifest: false });
  });

  test.each([
    ['no token', { token: '' }, 'import.source.access_denied'],
    ['a selection with another field', { selection: { ...selectionOf(), extra: 1 } }, 'import.source.invalid_selection'],
    ['a space that is not current', { model: (m: SiteModel) => Object.assign(m.spaces[0], { status: 'archived' }) }, 'import.source.invalid_selection'],
    ['a root that cannot be read', { selection: selectionOf([{ kind: 'page', id: '999' }]) }, 'import.source.unavailable'],
    ['a space that cannot be read', { selection: selectionOf([{ kind: 'space', id: '99' }]) }, 'import.source.unavailable'],
    ['only empty spaces', { model: (m: SiteModel) => Object.assign(m, { pages: [] }) }, 'import.source.no_pages'],
  ] as const)('stops at the check for %s', async (_name, input, code) => {
    const { model, ...options } = input as { model?: (m: SiteModel) => void };
    const cloud = fakeCloud(model ? modelWith(model) : handbook());
    await expect(failure(cloud, options)).resolves.toMatchObject({ code, manifest: false });
    expect(bodiesGet(cloud)).toHaveLength(0);
  });
});

describe('the hierarchy', () => {
  const model = (): SiteModel => ({
    ...handbook(),
    attachments: [],
    pages: [
      pageDto('101', { title: 'Home' }),
      pageDto('103', { parentId: '105', parentType: 'folder', title: 'Deep' }),
      pageDto('110', { parentId: null, title: 'Top' }),
      pageDto('120', { parentId: '999', parentType: 'folder', title: 'Orphan' }),
      pageDto('121', { parentId: '555', parentType: 'page', title: 'Unlisted parent' }),
      pageDto('122', { parentId: '101', parentType: 'hologram', title: 'Unknown parent' }),
      pageDto('130', { parentId: '101', parentType: 'page', title: 'Live', subtype: 'live', storage: '' }),
    ],
    containers: [folderDto('102', { parentId: '101', parentType: 'page' }), folderDto('105', { parentId: '102', parentType: 'folder', title: 'Inner' })],
    extraChildren: { '101': [{ id: '900', status: 'current', type: 'slide', spaceId: '10', childPosition: 1 }] },
  });

  test('walks folders to the top, keeps missing parents apart, and stands in for what it cannot read', async () => {
    const cloud = fakeCloud(model());
    const { records } = await sealed(cloud);
    expect(records.page.map((page) => page.ref)).toContain('page/103');
    expect(pageOf(records, 'page/103')).toMatchObject({ parent: 'page/folder%3A105', pathCandidate: ['Home', 'Folder 102', 'Inner', 'Deep'] });
    expect(pageOf(records, 'page/101')).toMatchObject({ parent: null, pageKind: 'portal', parentMissing: false });
    expect(pageOf(records, 'page/110')).toMatchObject({ parent: 'page/101', parentMissing: false, pathCandidate: ['Home', 'Top'] });
    expect(pageOf(records, 'page/120')).toMatchObject({ parent: null, parentMissing: true });
    expect(pageOf(records, 'page/121')).toMatchObject({ parent: null, parentMissing: true });
    expect(pageOf(records, 'page/122')).toMatchObject({ parent: null, parentMissing: true });
    expect(codes(records, 'missing_parent').map((d) => d.sourceRef)).toEqual(['page/120', 'page/121', 'page/122']);
    expect(codes(records, 'hierarchy_projection').map((d) => d.sourceRef)).toEqual(['page/110']);
    // The parents come first.
    for (const [index, page] of records.page.entries()) {
      if (page.parent !== null) expect(records.page.findIndex((other) => other.ref === page.parent)).toBeLessThan(index);
    }

    expect(revisionOf(records, 'page/other%3A900').body).toContain('対応していない種類');
    expect(pageOf(records, 'page/other%3A900').title).toBe('Untitled 900');
    expect(pathsOf(cloud).filter((path) => path.includes('/900'))).toEqual([]);
    expect(revisionOf(records, 'page/130').body).toContain('live doc の本文が空で返りました');
    expect(codes(records, 'body_conversion').map((d) => d.sourceRef)).toContain(revisionOf(records, 'page/130').ref);
  });

  test('merges overlapping roots and leaves the parent of a selected page outside the selection', async () => {
    const overlapping = await sealed(fakeCloud(model()), {
      selection: selectionOf([
        { kind: 'page', id: '110' },
        { kind: 'space', id: '10' },
      ]),
    });
    expect(overlapping.records.page.filter((page) => page.ref === 'page/110')).toHaveLength(1);

    const inner = modelWith((m) => {
      m.pages = [pageDto('200', { parentId: '7', parentType: 'page' }), pageDto('201', { parentId: '200', parentType: 'page' })];
      m.containers = [];
      m.attachments = [];
    });
    const { records } = await sealed(fakeCloud(inner), { selection: selectionOf([{ kind: 'page', id: '200' }]) });
    expect(pageOf(records, 'page/200')).toMatchObject({ parent: null, parentMissing: false });
    expect(pageOf(records, 'page/201')).toMatchObject({ parent: 'page/200' });
    expect(codes(records, 'missing_parent')).toEqual([]);
    expect(codes(records, 'missing_homepage')).toEqual([]);
  });

  test.each([403, 404])('treats a folder parent that answers %i as an unreadable parent', async (status) => {
    const cloud = fakeCloud(handbook(), (url) => (url.pathname === '/wiki/api/v2/folders/102' ? statusResponse(status) : undefined));
    const { records } = await sealed(cloud);
    expect(pageOf(records, 'page/103')).toMatchObject({ parent: null, parentMissing: true });
  });

  test('reports a space without pages and a missing homepage', async () => {
    const empty = modelWith((m) => {
      m.spaces.push(spaceDto({ id: '20', key: 'EMPTY', homepageId: null }));
      m.spaces[0].homepageId = '888';
    });
    const { records } = await sealed(fakeCloud(empty), {
      selection: selectionOf([
        { kind: 'space', id: '10' },
        { kind: 'space', id: '20' },
      ]),
    });
    expect(codes(records, 'empty_space')).toEqual([expect.objectContaining({ disposition: 'info', sourceLocation: 'space:20' })]);
    expect(codes(records, 'missing_homepage')).toEqual([expect.objectContaining({ sourceLocation: 'space:10' })]);
  });

  test.each([
    ['a cycle', (m: SiteModel) => Object.assign(m.containers[0], { parentId: '103', parentType: 'page' }), 'import.source.invalid_response'],
    [
      'a listed child missing from the space',
      (m: SiteModel) => m.pages.push(pageDto('104', { parentId: '103', parentType: 'page', unlisted: true })),
      'import.source.invalid_response',
    ],
    [
      'one child under two parents',
      (m: SiteModel) => Object.assign(m, { extraChildren: { '101': [{ id: '103', status: 'current', type: 'page', spaceId: '10' }] } }),
      'import.source.invalid_response',
    ],
  ])('stops for %s', async (_name, change, code) => {
    await expect(failure(fakeCloud(modelWith(change)))).resolves.toMatchObject({ code, manifest: false });
  });

  test('names the request of the item whose space disagrees with its child', async () => {
    const trial = createImportTrialCollector();
    trial.allowDeclarations();
    const source = modelWith((m) => Object.assign(m.containers[0], { kind: 'whiteboard', spaceId: '20' }));
    Object.assign(source.pages[1], { parentType: 'whiteboard' });
    await expect(failure(fakeCloud(source), { trial })).resolves.toMatchObject({ code: 'import.source.invalid_response', manifest: false });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ request: 'whiteboards.get', field: 'spaceId', problem: 'inconsistent' })]);
  });

  test('records an archived child as omitted', async () => {
    const archived = modelWith((m) => {
      m.extraChildren = { '101': [{ id: '950', status: 'archived', type: 'page', spaceId: '10' }] };
    });
    const { records } = await sealed(fakeCloud(archived));
    expect(codes(records, 'omitted_data')).toEqual([
      expect.objectContaining({ omittedDataKind: 'page', sourceRef: 'page/101', message: 'Confirmed omitted count: 1', sourceLocation: 'child:page:950' }),
    ]);
  });

  test('keeps a path within the limits, and the whole title on the page', async () => {
    const long = 'あ'.repeat(200);
    const deep = modelWith((m) => {
      m.containers = [];
      m.attachments = [];
      m.pages = [pageDto('101', { title: long })];
      for (let id = 102; id <= 108; id += 1) m.pages.push(pageDto(String(id), { title: long, parentId: String(id - 1), parentType: 'page' }));
    });
    const { records } = await sealed(fakeCloud(deep));
    for (const page of records.page) {
      expect(page.title).toBe(long);
      const bytes = page.pathCandidate.reduce((sum, segment) => sum + Buffer.byteLength(segment) + 1, 0);
      expect(bytes).toBeLessThanOrEqual(IMPORT_LIMITS.pathBytes);
      for (const segment of page.pathCandidate) expect(segment).toBe('あ'.repeat(80));
    }
    // Four segments of 241 bytes fit, a fifth does not.
    expect(records.page.map((page) => page.pathCandidate.length)).toEqual([1, 2, 3, 4, 4, 4, 4, 4]);
    expect(pageOf(records, 'page/108').parent).toBe('page/107');
    expect(codes(records, 'path_shortened')).toHaveLength(8);
  });

  test('stops for a page without a title', async () => {
    await expect(failure(fakeCloud(modelWith((m) => Object.assign(m.pages[0], { title: '' }))))).resolves.toMatchObject({
      code: 'import.source.invalid_response',
    });
  });
});

describe('records and people', () => {
  test('keeps the version, the creator, the last editor and the dates, with an absent policy for each item', async () => {
    const { records } = await sealed(fakeCloud());
    const page = pageOf(records, 'page/103');
    const revision = revisionOf(records, 'page/103');
    expect(page).toMatchObject({ creator: 'person/account-a', createdAt: '2024-01-02T03:04:05.000Z', historyAccess: 'unknown' });
    expect(revision).toMatchObject({ author: 'person/account-b', date: '2024-02-03T04:05:06.000Z', dateKnown: true, ordinal: 0, current: true });
    expect(revision.bodySha256).toBe(sha256Hex(Buffer.from(revision.body)));
    expect(codes(records, 'missing_history').find((d) => d.sourceRef === 'page/103')?.message).toBe('Current version: 7; prior versions not requested');
    expect(records.policy).toHaveLength(records.page.length + records.attachment.length);
    for (const policy of records.policy) {
      expect(policy).toMatchObject({ coverage: 'absent', mode: 'explicit', bindings: [], expectedAccess: null });
      expect(records.diagnostic.map((d) => d.id)).toEqual(expect.arrayContaining(policy.losses));
    }
    expect(records.person.map((p) => p.ref).sort()).toEqual(['person/account-a', 'person/account-b']);
    const author = records.person.find((p) => p.ref === 'person/account-a');
    expect(author).toMatchObject({ displayName: 'Example Author A', email: 'author-a@example.com' });
    expect(author?.missingAttributes.map((m) => m.field)).toEqual(['username']);
    expect(records.person.find((p) => p.ref === 'person/account-b')?.missingAttributes.map((m) => m.field)).toEqual(['email', 'username']);
  });

  test('leaves what is missing unknown and keeps reduced times visible', async () => {
    const source = modelWith((m) => {
      Object.assign(m.pages[1], {
        authorId: null,
        createdAt: null,
        version: { number: 3, createdAt: '2024-02-03T13:05:06.123456+09:00' },
      });
    });
    const { records } = await sealed(fakeCloud(source));
    expect(pageOf(records, 'page/103')).toMatchObject({ creator: null });
    expect(pageOf(records, 'page/103')).not.toHaveProperty('createdAt');
    expect(revisionOf(records, 'page/103')).toMatchObject({ author: null, date: '2024-02-03T04:05:06.123Z' });
    expect(codes(records, 'date_precision')[0].message).toContain('2024-02-03T13:05:06.123456+09:00');
    expect(codes(records, 'missing_author').map((d) => d.sourceRef)).toEqual(expect.arrayContaining(['page/103', revisionOf(records, 'page/103').ref]));
    expect(codes(records, 'missing_dates').map((d) => d.sourceRef)).toContain('page/103');
  });

  test.each([
    ['403', { status: 403 }],
    ['404', { status: 404 }],
    ['an empty name', { displayName: '  ', email: 'x@example.com' }],
  ])('stands in for a person whose account answers %s', async (_name, user) => {
    const { records } = await sealed(fakeCloud(modelWith((m) => Object.assign(m.users, { 'account-a': user }))));
    const person = records.person.find((p) => p.ref === 'person/account-a');
    expect(person).toMatchObject({ displayName: 'Confluence user account-a' });
    expect(person).not.toHaveProperty('email');
    expect(person?.missingAttributes.map((m) => m.field)).toEqual(['displayName', 'email', 'username']);
    expect(codes(records, 'person_attributes').length).toBeGreaterThan(0);
  });

  test('keeps two accounts of one email apart, and a mail address in a body stays', async () => {
    const source = modelWith((m) => {
      m.users['account-b'] = { displayName: 'Example Editor B', email: 'author-a@example.com' };
      m.pages[1].storage = `<p>Ask ${EMAIL} about it</p>`;
    });
    const { records } = await sealed(fakeCloud(source));
    expect(records.person).toHaveLength(2);
    expect(revisionOf(records, 'page/103').body).toContain(EMAIL);
  });

  test('stops when a person cannot be read for another reason', async () => {
    const cloud = fakeCloud(modelWith((m) => Object.assign(m.users, { 'account-a': { status: 500 } })));
    await expect(failure(cloud)).resolves.toMatchObject({ code: 'import.source.read_failed', manifest: false });
  });
});

describe('bodies', () => {
  test('keeps formatting and links, stands in for what cannot be converted, and goes on', async () => {
    const tooBig = `<table><tbody><tr><td colspan="100000">x</td></tr></tbody></table>`;
    const source = modelWith((m) => {
      m.pages = [
        pageDto('101', {
          title: 'Home',
          storage:
            '<h2>Title</h2><p><strong>bold</strong> <ac:link><ri:page ri:content-title="Page 103"/></ac:link> ' +
            `<a href="${CLOUD}/wiki/spaces/DOC/pages/103">by url</a></p><ac:structured-macro ac:name="toc"/>`,
        }),
        pageDto('103', { parentId: '101', parentType: 'page' }),
        pageDto('104', { parentId: '101', parentType: 'page', storage: '<p>unclosed' }),
        pageDto('105', { parentId: '101', parentType: 'page', storage: tooBig }),
      ];
      m.containers = [];
      m.attachments = [];
    });
    const { records } = await sealed(fakeCloud(source));
    const home = revisionOf(records, 'page/101');
    expect(home.body).toContain('## Title');
    expect(home.body).toContain('**bold**');
    expect(home.body).toContain('Confluence: 目次');
    const links = records.link.filter((link) => link.revision === home.ref).map((link) => link.classification);
    expect(links).toEqual([
      { type: 'source', ref: 'page/103' },
      { type: 'source', ref: 'page/103' },
    ]);
    for (const ref of ['page/104', 'page/105']) {
      expect(revisionOf(records, ref).body).toContain('このページの本文は変換できませんでした');
      expect(codes(records, 'body_conversion').filter((d) => d.sourceRef === revisionOf(records, ref).ref)).toEqual([
        expect.objectContaining({ information: 'missing', conversion: { kind: 'unreadable', policy: 'visible-text' }, sourceLocation: 'page' }),
      ]);
    }
    expect(revisionOf(records, 'page/103').body).toBe('Body of 103');
  });

  test('writes the placeholder of a non-page item with its title escaped', async () => {
    const source = modelWith((m) => {
      m.containers[0] = { ...m.containers[0], title: '# [not](a) heading' };
      m.containers.push(folderDto('106', { kind: 'whiteboard', parentId: '101', parentType: 'page', title: 'Board' }));
    });
    const { records } = await sealed(fakeCloud(source));
    expect(revisionOf(records, 'page/folder%3A102').body).toContain('not');
    expect(records.link.filter((link) => link.revision === revisionOf(records, 'page/folder%3A102').ref)).toEqual([]);
    expect(revisionOf(records, 'page/whiteboard%3A106').body).toContain('whiteboard の内容は取り込まれていません');
    expect(pageOf(records, 'page/whiteboard%3A106').pageKind).toBe('ordinary');
  });
});

describe('attachments', () => {
  const withAttachments = (change: (m: SiteModel) => void) =>
    modelWith((m) => {
      m.attachments = [];
      change(m);
    });
  const manyRefs = (m: SiteModel, names: string[]) => {
    m.pages[1].storage = names
      .map((name) => `<p><ac:link><ri:attachment ri:filename="${name}"/></ac:link> <a href="/wiki/download/attachments/103/${name}">d</a></p>`)
      .join('');
  };

  test('sends every current attachment once, after all bodies, with the bytes and the same bytes apart', async () => {
    const source = withAttachments((m) => {
      m.attachments = [
        attachmentDto('200', '103'),
        attachmentDto('201', '103', { bytes: Buffer.from('same'), title: 'one.bin' }),
        attachmentDto('202', '101', { bytes: Buffer.from('same'), title: 'two.bin' }),
        attachmentDto('203', '101', { bytes: new Uint8Array(0), title: 'empty.bin' }),
      ];
    });
    const cloud = fakeCloud(source);
    const { records, manifest } = await sealed(cloud);
    expect(records.attachment.map((a) => a.ref)).toEqual(['attachment/202%3Av2', 'attachment/203%3Av2', 'attachment/200%3Av2', 'attachment/201%3Av2']);
    expect(records.attachment.find((a) => a.ref === 'attachment/200%3Av2')).toMatchObject({
      page: 'page/103',
      author: 'person/account-a',
      size: 'bytes of 200'.length,
      sha256: sha256Hex(Buffer.from('bytes of 200')),
      declaredMime: 'application/octet-stream',
    });
    expect(manifest.blobs).toHaveLength(3);
    const paths = pathsOf(cloud);
    const lastBody = paths.lastIndexOf('/wiki/api/v2/pages/103');
    const firstMedia = paths.findIndex((path) => path.startsWith('media:'));
    const probes = paths.indexOf('/wiki/rest/api/content/103/child/attachment/200/download');
    const firstBody = bodiesGet(cloud)[0];
    expect(probes).toBeLessThan(cloud.calls.indexOf(firstBody));
    expect(firstMedia).toBeGreaterThan(cloud.calls.indexOf(bodiesGet(cloud)[1]));
    expect(lastBody).toBeGreaterThan(firstMedia);
  });

  test('keeps a missing attachment out, in both forms of reference, and goes on with two missing', async () => {
    const source = withAttachments((m) => {
      m.attachments = [attachmentDto('200', '103', { title: 'a.png', status: 404 }), attachmentDto('201', '103', { title: 'b.png', status: 403 })];
      manyRefs(m, ['a.png', 'b.png']);
    });
    const { records } = await sealed(fakeCloud(source));
    expect(records.attachment).toEqual([]);
    const body = revisionOf(records, 'page/103').body;
    expect(body.match(/取得できなかった添付 a\.png/g)).toHaveLength(3);
    expect(records.link.filter((link) => link.classification.type === 'source' && link.classification.ref.startsWith('attachment/'))).toEqual([]);
    expect(codes(records, 'unavailable_file').map((d) => d.sourceRef)).toEqual(['page/103', 'page/103']);
    expect(codes(records, 'missing_permissions_scope')).toHaveLength(1);
  });

  test('names the missing attachments on a page whose body is a stand-in', async () => {
    const source = modelWith((m) => {
      m.pages = [
        pageDto('101', { title: 'Home', storage: '<p>unclosed' }),
        pageDto('103', { parentId: '101', parentType: 'page', subtype: 'live', storage: '' }),
      ];
      m.containers = [];
      m.attachments = [
        attachmentDto('200', '101', { title: 'gone.png', status: 404 }),
        attachmentDto('201', '103', { title: 'big.bin', fileSize: IMPORT_LIMITS.blobBytes + 1 }),
      ];
    });
    const { records } = await sealed(fakeCloud(source));
    expect(revisionOf(records, 'page/101').body).toMatch(/変換できませんでした[^]*取得できなかった添付 gone\.png/);
    expect(revisionOf(records, 'page/103').body).toMatch(/live doc の本文が空で返りました[^]*大きすぎて取り込めない添付 big\.bin/);
    for (const [page, id] of [
      ['page/101', '200'],
      ['page/103', '201'],
    ]) {
      const at = codes(records, 'body_conversion').filter((d) => d.sourceRef === revisionOf(records, page).ref);
      expect(at.map((d) => d.sourceLocation)).toContain(`attachment:${id}`);
    }
  });

  test('stops after the bodies when three confirmed attachments all fail', async () => {
    const source = withAttachments((m) => {
      m.attachments = ['200', '201', '202'].map((id) => attachmentDto(id, '103', { status: 404 }));
    });
    const cloud = fakeCloud(source);
    const trial = createImportTrialCollector();
    trial.allowDeclarations();
    await expect(failure(cloud, { trial })).resolves.toMatchObject({ code: 'import.source.read_failed', manifest: false });
    expect(bodiesGet(cloud)).toHaveLength(2);
    expect(pathsOf(cloud).filter((path) => path.startsWith('media:'))).toEqual([]);
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ request: 'attachments.download', field: 'attachments.unavailable' })]);
    expect(trial.snapshot().conversions.length).toBeGreaterThan(0);
  });

  test('keeps an attachment over the limit out without asking for it', async () => {
    const source = withAttachments((m) => {
      m.attachments = ['200', '201', '202'].map((id) => attachmentDto(id, '103', { title: `${id}.bin`, fileSize: IMPORT_LIMITS.blobBytes + 1 }));
      manyRefs(m, ['200.bin']);
    });
    const cloud = fakeCloud(source);
    const { records, manifest } = await sealed(cloud);
    expect(records.attachment).toEqual([]);
    expect(manifest.blobs).toEqual([]);
    expect(pathsOf(cloud).filter((path) => path.includes('download') || path.startsWith('media:'))).toEqual([]);
    expect(revisionOf(records, 'page/103').body).toContain('大きすぎて取り込めない添付 200.bin');
    expect(codes(records, 'oversized_file')).toHaveLength(3);
  });

  test('stops as changed when an attachment disappears after it was confirmed', async () => {
    let asked = 0;
    const cloud = fakeCloud(handbook(), (url) => {
      if (!url.pathname.endsWith('/download')) return undefined;
      asked += 1;
      return asked > 1 ? statusResponse(404) : undefined;
    });
    await expect(failure(cloud)).resolves.toMatchObject({ code: 'import.source.changed', manifest: false });
  });

  test('stops when the bytes are not the declared size', async () => {
    const source = withAttachments((m) => {
      m.attachments = [attachmentDto('200', '103', { fileSize: 3 })];
    });
    await expect(failure(fakeCloud(source))).resolves.toMatchObject({ code: 'import.source.read_failed', manifest: false });
  });

  test('follows a same-site download once', async () => {
    const cloud = fakeCloud(handbook(), (url) => {
      if (url.pathname.endsWith('/child/attachment/200/download')) return redirectResponse(`/wiki/download/attachments/103/file-200.bin?v=2`);
      if (url.pathname === '/wiki/download/attachments/103/file-200.bin') return fileResponse(Buffer.from('bytes of 200'));
      return undefined;
    });
    const { records } = await sealed(cloud);
    expect(records.attachment).toHaveLength(1);
    const site = cloud.calls.find((call) => call.url.pathname.startsWith('/wiki/download/'));
    expect(site?.headers.Authorization).toBe(`Basic ${basicOf(EMAIL, TOKEN)}`);
  });
});

describe('secrets and credential URLs', () => {
  const run = async (storage: string, override?: Override) => {
    const cloud = fakeCloud(
      modelWith((m) => {
        m.pages[1].storage = storage;
      }),
      override,
    );
    return { cloud, ...(await failure(cloud)) };
  };

  test.each([
    ['the Basic value', () => basicOf(EMAIL, TOKEN)],
    ['a signature of a download', () => `${SIGNATURE}-200`],
    ['the token', () => TOKEN],
  ])('stops when a body holds %s', async (_name, secret) => {
    const result = await run(`<p>x ${secret()} y</p>`);
    expect(result.manifest).toBe(false);
    expect(result.code).toBe('import.source.credential_in_content');
    expect(await everyByte(result.dir)).not.toContain(secret());
  });

  test('stops when an attachment or a name holds a secret', async () => {
    const inBytes = fakeCloud(
      modelWith((m) => {
        m.attachments = [attachmentDto('200', '103', { bytes: Buffer.from(`prefix ${SIGNATURE}-200 suffix`) })];
      }),
    );
    await expect(failure(inBytes)).resolves.toMatchObject({ code: 'import.source.credential_in_content', manifest: false });
    const inName = fakeCloud(modelWith((m) => Object.assign(m.users, { 'account-a': { displayName: basicOf(EMAIL, TOKEN) } })));
    await expect(failure(inName)).resolves.toMatchObject({ code: 'import.source.credential_in_content', manifest: false });
  });

  test('removes URLs carrying credentials from bodies, titles and names, and goes on', async () => {
    const marker = 'MARKER-SECRET-9931';
    const url = `https://user:${marker}@files.example.test/a`;
    const query = `https://files.example.test/b?access_token=${marker}`;
    const source = modelWith((m) => {
      m.users['account-a'] = { displayName: `Author ${url}` };
      m.pages[1] = pageDto('103', {
        parentId: '102',
        parentType: 'folder',
        title: `See ${query}`,
        storage: `<p><a href="${query}">link</a> ${url} <code>${query}</code></p><ac:image><ri:url ri:value="${url}"/></ac:image>`,
      });
      m.containers[0].title = `F ${url}`;
    });
    const { records, dir } = await sealed(fakeCloud(source));
    expect(await everyByte(dir)).not.toContain(marker);
    expect(revisionOf(records, 'page/103').body).toContain('認証情報を含む URL は移行していません');
    expect(revisionOf(records, 'page/103').body).toContain('link');
    expect(codes(records, 'body_conversion').filter((d) => d.sourceRef === revisionOf(records, 'page/103').ref).length).toBeGreaterThanOrEqual(3);
  });
});

describe('diagnostics and capabilities', () => {
  test('declares current-only, absent permissions and a best-effort snapshot', async () => {
    const { manifest, records } = await sealed(fakeCloud());
    expect(manifest.capabilities).toMatchObject({
      pages: { permissions: 'absent', history: 'current-only' },
      attachments: { permissions: 'absent' },
      consistency: { snapshot: 'best-effort' },
      checkpoint: 'none',
    });
    expect(manifest.extraction).toMatchObject({ zeroWork: false });
    expect(manifest.extraction.consistency.gaps.sort()).toEqual(
      [...codes(records, 'coverage_limit'), ...codes(records, 'snapshot_limit')].map((d) => d.id).sort(),
    );
    expect(codes(records, 'unavailable_page_data').map((d) => d.message)).toEqual(
      ['blog post', 'comment', 'label', 'draft', 'archived', 'trash'].map((kind) => `Omitted ${kind}: count unknown`),
    );
  });

  test('gives every suffix with stable ids', async () => {
    const everything = (): SiteModel =>
      modelWith((m) => {
        m.spaces[0].homepageId = '888';
        m.spaces.push(spaceDto({ id: '20', key: 'E', homepageId: null }));
        m.pages = [
          pageDto('101', { title: 'x'.repeat(300), authorId: null, createdAt: null, version: { number: 1 } }),
          pageDto('103', { parentId: '999', parentType: 'folder', version: { number: 2, createdAt: '2024-01-01T00:00:00.1234567Z' } }),
          pageDto('104', { parentId: null }),
        ];
        m.containers = [];
        m.users['account-a'] = { status: 404 };
        m.attachments = [
          attachmentDto('200', '103', { authorId: null, createdAt: null }),
          attachmentDto('201', '103', { fileSize: IMPORT_LIMITS.blobBytes + 1 }),
          attachmentDto('202', '103', { status: 404 }),
        ];
        m.extraChildren = { '101': [{ id: '950', status: 'archived', type: 'page', spaceId: '10' }] };
      });
    const selection = selectionOf([
      { kind: 'space', id: '10' },
      { kind: 'space', id: '20' },
    ]);
    const first = await sealed(fakeCloud(everything()), { selection });
    const second = await sealed(fakeCloud(everything()), { selection });
    const found = new Set(first.records.diagnostic.map((d) => d.code));
    const projected = await sealed(fakeCloud(modelWith((m) => m.pages.push(pageDto('110', { parentId: null })))));
    for (const d of projected.records.diagnostic) found.add(d.code);
    const none = await sealed(fakeCloud(modelWith((m) => Object.assign(m, { attachments: [] }))));
    for (const d of none.records.diagnostic) found.add(d.code);
    const missing = CONFLUENCE_OBSERVATION.diagnostics?.filter((code) => !found.has(code));
    expect(missing).toEqual([]);
    expect(second.records.diagnostic.map((d) => d.id)).toEqual(first.records.diagnostic.map((d) => d.id));
  });
});

describe('failures', () => {
  test.each([
    ['a 500 that stays', (url: URL) => (url.pathname === '/wiki/api/v2/spaces/10/pages' ? statusResponse(500) : undefined), 'import.source.read_failed'],
    ['a 401 on a listing', (url: URL) => (url.pathname === '/wiki/api/v2/spaces/10/pages' ? statusResponse(401) : undefined), 'import.source.read_failed'],
    ['a 401 on the principal', (url: URL) => (url.pathname === '/wiki/rest/api/user/current' ? statusResponse(401) : undefined), 'import.source.access_denied'],
    ['a 404 on a confirmed page', (url: URL) => (url.searchParams.get('body-format') ? statusResponse(404) : undefined), 'import.source.changed'],
    [
      'a response that is no JSON',
      (url: URL) => (url.pathname.endsWith('/attachments') ? new Response('<html>') : undefined),
      'import.source.invalid_response',
    ],
  ] as const)('stops with a fixed code for %s', async (_name, override, code) => {
    await expect(failure(fakeCloud(handbook(), override))).resolves.toMatchObject({ code, manifest: false });
  });

  test('stops on abort without sealing', async () => {
    const controller = new AbortController();
    const cloud = fakeCloud(handbook(), (url) => {
      if (url.searchParams.get('body-format')) controller.abort();
      return undefined;
    });
    await expect(failure(cloud, { signal: controller.signal })).resolves.toMatchObject({ code: 'import.bundle.aborted', manifest: false });
  });
});

describe('the comparison before sealing', () => {
  /** Changes the source once the first attachment bytes are asked for, after every body was read. */
  const changedAt = (change: (m: SiteModel) => void) => {
    const model = handbook();
    let done = false;
    return fakeCloud(model, (url) => {
      if (url.hostname === 'api.media.atlassian.com' && !done) {
        done = true;
        change(model);
      }
      return undefined;
    });
  };

  test.each<[string, (m: SiteModel) => void]>([
    ['a parent', (m) => Object.assign(m.containers[0], { parentId: null, parentType: null })],
    ['the listing', (m) => m.pages.push(pageDto('108', { parentId: '101', parentType: 'page' }))],
    ['a version number', (m) => Object.assign(m.pages[1], { version: { ...m.pages[1].version, number: 8 } })],
    ['a body', (m) => Object.assign(m.pages[1], { storage: '<p>edited</p>' })],
    ['a person', (m) => Object.assign(m.users['account-a'], { displayName: 'Renamed' })],
    ['an attachment', (m) => Object.assign(m.attachments[0], { version: 3 })],
    ['the space', (m) => Object.assign(m.spaces[0], { name: 'Other' })],
  ])('stops as changed after %s changed', async (_name, change) => {
    await expect(failure(changedAt(change))).resolves.toMatchObject({ code: 'import.source.changed', manifest: false });
  });

  test('seals when only a signature changed', async () => {
    let count = 0;
    const cloud = fakeCloud(handbook(), (url) => {
      if (!url.pathname.endsWith('/download')) return undefined;
      count += 1;
      return redirectResponse(`https://api.media.atlassian.com/file/200/binary?token=${SIGNATURE}-${count}`);
    });
    await expect(sealed(cloud)).resolves.toBeDefined();
  });

  test('refuses a checkpoint, and the SDK refuses to resume', async () => {
    const request = { checkpoint: {}, limits: IMPORT_LIMITS } as unknown as ImportReadRequest;
    await expect(createConfluenceImporter(fakeCloud().runtime).read(request, {} as ImportSink)).rejects.toBeInstanceOf(ImportCheckpointInvalidError);
    await expect(failure(fakeCloud(), { mode: 'resume' })).resolves.toMatchObject({ code: 'import.checkpoint.unsupported' });
  });
});

describe('limits and independent runs', () => {
  const read = (cloud: ReturnType<typeof fakeCloud>, limits: typeof IMPORT_LIMITS, sink: ImportSink) =>
    createConfluenceImporter(cloud.runtime).read(
      {
        input: { kind: 'api', locator: LOCATOR },
        selection: selectionOf(),
        credentials: async () => TOKEN,
        signal: new AbortController().signal,
        limits,
        contractVersion: '1.0',
        source: {
          kind: 'confluence',
          instance: 'example-wiki',
          dataset: 'handbook',
          adapter: { name: '@crowi/plugin-import-confluence', version },
          contractVersion: '1.0',
        },
        checkpoint: null,
      },
      sink,
    );
  const collecting = () => {
    const records: ImportRecord[] = [];
    const sink: ImportSink = {
      record: async (record) => {
        records.push(record);
      },
      blob: async (chunks) => {
        let size = 0;
        for await (const chunk of chunks) {
          expect(chunk.byteLength).toBeLessThanOrEqual(IMPORT_LIMITS.ioChunkBytes);
          size += chunk.byteLength;
        }
        return { sha256: '0'.repeat(64), size };
      },
      checkpoint: async () => {
        throw new Error('no checkpoint');
      },
      diagnostic: () => {},
    };
    return { records, sink };
  };

  test('stops with result_limit when the index outgrows its budget', async () => {
    await expect(read(fakeCloud(), { ...IMPORT_LIMITS, indexBudgetBytes: 1000 } as never, collecting().sink)).rejects.toMatchObject({
      code: 'import.source.result_limit',
    });
  });

  test('runs independently and hands over large blobs in bounded chunks', async () => {
    const big = () =>
      modelWith((m) => {
        m.attachments = [attachmentDto('200', '103', { bytes: new Uint8Array(200_000) })];
      });
    const first = collecting();
    const second = collecting();
    await Promise.all([read(fakeCloud(big()), IMPORT_LIMITS, first.sink), read(fakeCloud(big()), IMPORT_LIMITS, second.sink)]);
    expect(second.records).toEqual(first.records);
  });
});

describe('the diagnostic file', () => {
  const marked = () =>
    modelWith((m) => {
      m.spaces[0] = spaceDto({ key: 'MARKKEY', name: 'MARKSPACE' });
      m.users['account-a'] = { displayName: 'MARKPERSON', email: 'markmail@example.com' };
      m.pages[1] = pageDto('103', {
        parentId: '102',
        parentType: 'folder',
        title: 'MARKTITLE',
        storage: `<p>MARKBODY https://example.test/MARKURL</p><ac:structured-macro ac:name="code"><ac:parameter ac:name="title">MARKPARAM</ac:parameter><ac:plain-text-body><![CDATA[x]]></ac:plain-text-body></ac:structured-macro><p>${'<em>a</em>'.repeat(10_050)}</p>`,
      });
      m.attachments = [attachmentDto('31337', '103', { title: 'MARKFILE.bin', bytes: new Uint8Array(4242) })];
    });

  test('reports requests, shapes and counts of what was handled, and nothing of the content', async () => {
    const trial = createImportTrialCollector();
    trial.allowDeclarations();
    const cloud = fakeCloud(marked());
    const { manifest } = await sealed(cloud, { trial });
    const snapshot = trial.snapshot();
    expect(snapshot.requests.map((r) => r.request)).toEqual(
      expect.arrayContaining(['users.current', 'spaces.pages', 'pages.get', 'attachments.download', 'file.media']),
    );
    expect(snapshot.requests.map((r) => r.request)).not.toContain('other');
    expect(snapshot.invalidEvents).toBe(0);
    const count = (category: string, kind: string) =>
      snapshot.conversions.filter((c) => c.category === category && c.kind === kind).reduce((n, c) => n + c.count, 0);
    expect(count('element', 'em')).toBe(10_050);
    expect(count('macro', 'code')).toBe(1);
    expect(count('block', 'folder')).toBe(1);
    expect(count('block', 'page')).toBe(1);
    expect(snapshot.conversions.map((c) => c.kind)).not.toContain('other');
    const text = JSON.stringify([snapshot, trial.unlisted()]);
    for (const marker of ['MARK', 'markmail', '31337', '4242', 'example.atlassian']) expect(text).not.toContain(marker);
    expect(manifest).toBeDefined();
  });

  test('is the same bundle without observe', async () => {
    const observed = createImportTrialCollector();
    observed.allowDeclarations();
    const [a, b] = [await sealed(fakeCloud(marked()), { trial: observed }), await sealed(fakeCloud(marked()))];
    const { startedAt: _a, finishedAt: _b, ...first } = a.manifest.extraction;
    const { startedAt: _c, finishedAt: _d, ...second } = b.manifest.extraction;
    expect(second).toEqual(first);
    expect(a.manifest.streams).toEqual(b.manifest.streams);
  });

  test('reports the shape of a response before it stops', async () => {
    const trial = createImportTrialCollector();
    trial.allowDeclarations();
    const source = modelWith((m) => Object.assign(m.pages[0], { version: { number: 'seven' } }));
    await expect(failure(fakeCloud(source), { trial })).resolves.toMatchObject({ code: 'import.source.invalid_response' });
    expect(trial.snapshot().shapes).toEqual([
      expect.objectContaining({ request: 'spaces.pages', field: 'results[].version.number', actual: 'string', problem: 'type' }),
    ]);
  });

  test('checks without observe and reports the blocking diagnostic of a refusal', async () => {
    const request = async (cloud: ReturnType<typeof fakeCloud>) =>
      createConfluenceImporter(cloud.runtime).check({
        input: { kind: 'api', locator: LOCATOR },
        selection: selectionOf(),
        credentials: async () => TOKEN,
        signal: new AbortController().signal,
        limits: IMPORT_LIMITS,
      } as unknown as ImportCheckRequest);
    await expect(request(fakeCloud())).resolves.toMatchObject({ source: { instance: 'example-wiki', dataset: 'handbook' }, diagnostics: [] });
    const refused = await request(fakeCloud(modelWith((m) => Object.assign(m, { me: { type: 'anonymous' } }))));
    expect(refused.source).toBeNull();
    expect(refused.diagnostics).toEqual([expect.objectContaining({ id: 'confluence:import.source.access_denied', disposition: 'blocking' })]);
  });
});
