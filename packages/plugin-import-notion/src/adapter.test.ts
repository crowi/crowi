/** The whole read through the SDK against the fake service: what is sealed, what is replaced, and what stops the run. */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type BundleCandidateValidator,
  createImportTrialCollector,
  IMPORT_LIMITS,
  type ImportCapability,
  ImportCheckpointInvalidError,
  type ImportCheckRequest,
  type ImportObservationEvent,
  type ImportReadRequest,
  type ImportRecord,
  type ImportSink,
  type JsonValue,
  prepareImport,
  readManifest,
  readRecords,
  validateBundle,
  validateBundleCandidate,
} from '@crowi/import-contract';

import { version } from '../package.json';
import { apiFixtures, type Fixture, fakeNotion, parentDatabase, parentDataSource, parentPage, rt, TOKEN, uuid, WORKSPACE, type World } from './api-fixtures';
import { notionDiagnostic } from './diagnostics';
import { createNotionAdapter, NAME, SOURCE_KIND } from './importer';
import plugin from './index';
import { observation } from './observations';

const { blockObject, childDatabase, childPage, databaseObject, dataSourceObject, list, pageObject, paragraph, titleValue } = apiFixtures;
const ROW2 = uuid(7);

const ROOT = uuid(1);
const CHILD = uuid(2);
const DB = uuid(3);
const DS = uuid(4);
const DS2 = uuid(5);
const ROW = uuid(6);
const ALICE = uuid(0xa1);
const BOB = uuid(0xa2);
const IMAGE = uuid(0x30);

const SELECTION = { instance: 'example', dataset: 'guide', roots: [{ kind: 'page', id: ROOT }] };
const SOURCE = { kind: 'notion', instance: 'example', dataset: 'guide', adapter: { name: NAME, version }, contractVersion: '1.0' as const };
const LOCATOR = 'https://api.notion.com/v1';

const FILE_URL = 'https://files.example.amazonaws.com/space/file-1/plan.png';
const signed = (url: string, n = 1) => `${url}?X-Amz-Signature=${'a'.repeat(30)}${n}&X-Amz-Expires=3600`;
const SIGNATURE = 'a'.repeat(30);

const user = (id: string, name: string | null, email?: string): Fixture => ({
  object: 'user',
  id,
  type: 'person',
  name,
  person: email === undefined ? {} : { email },
});

const bytesAnswer = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { headers: { 'content-length': String(Buffer.byteLength(body)), ...headers } });

const imageBlock = (id: string, url: string, extra: Fixture = {}) =>
  blockObject(id, 'image', { type: 'file', file: { url, expiry_time: '2026-01-01T00:00:00.000Z' }, caption: [] }, extra);

/** The wiki of the operating example: a page with an image and a database of one row. */
const wiki = (): World => ({
  users: { [ALICE]: user(ALICE, 'Example Editor') },
  pages: {
    [ROOT]: pageObject(ROOT, WORKSPACE, 'Handbook'),
    [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
      properties: { Name: titleValue('Room key'), Status: { id: 'b%3Fc', type: 'status', status: { name: 'Available' } } },
    }),
  },
  blocks: {
    [ROOT]: [paragraph(uuid(0x10), 'Read this first.'), imageBlock(IMAGE, signed(FILE_URL)), childDatabase(DB, 'Ledger')],
    [ROW]: [paragraph(uuid(0x11), 'Borrow it at the desk.')],
  },
  databases: { [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [{ id: DS, name: 'Items' }]) },
  dataSources: { [DS]: dataSourceObject(DS, DB, 'Items') },
  rows: { [DS]: [{ object: 'page', id: ROW }] },
  files: () => bytesAnswer('PNG bytes'),
});

const made: string[] = [];
afterAll(async () => {
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
});

const KINDS = ['person', 'role', 'roleMembership', 'page', 'revision', 'policy', 'attachment', 'link', 'diagnostic'] as const;
type Records = { [K in (typeof KINDS)[number]]: Array<Extract<ImportRecord, { kind: K }>> };

interface Options {
  selection?: JsonValue;
  signal?: AbortSignal;
  validate?: BundleCandidateValidator;
}

const adapterFor = (world: World) => {
  const fake = fakeNotion(world);
  const adapter = createNotionAdapter(fake.runtime);
  const importer: ImportCapability = {
    sourceKind: SOURCE_KIND,
    adapter: { name: NAME, version },
    contractVersions: ['1.0'],
    inputs: ['api'],
    observation,
    ...adapter,
  };
  return { fake, importer };
};

async function prepare(world: World, options: Options = {}) {
  const { fake, importer } = adapterFor(world);
  const parent = await mkdtemp(join(tmpdir(), 'crowi-import-notion-'));
  made.push(parent);
  const dir = join(parent, 'bundle');
  const trial = createImportTrialCollector();
  trial.allowDeclarations();
  const events: ImportObservationEvent[] = [];
  const observed: ImportCapability = {
    ...importer,
    read: (request, sink) => {
      const { observe } = request;
      // The request events travel on a property of `observe`, so a wrapper has to keep them.
      const wrapped = observe && Object.assign((event: ImportObservationEvent) => (events.push(event), observe(event)), observe);
      return importer.read({ ...request, observe: wrapped }, sink);
    },
  };
  const run = prepareImport({
    mode: 'new',
    importer: observed,
    input: { kind: 'api', locator: LOCATOR },
    selection: options.selection ?? (SELECTION as JsonValue),
    credentials: async (name) => (name === 'token' ? TOKEN : undefined),
    dir,
    signal: options.signal,
    validateCandidate: options.validate ?? validateBundleCandidate,
    trial,
  });
  return { run, dir, fake, trial, events };
}

async function sealed(world: World, options: Options = {}) {
  const prepared = await prepare(world, options);
  await prepared.run;
  const { manifest } = await readManifest(prepared.dir);
  expect((await validateBundle({ kind: 'sealed', dir: prepared.dir })).status).toBe('valid');
  const records = Object.fromEntries(KINDS.map((kind) => [kind, []])) as unknown as Records;
  for (const descriptor of manifest.streams) {
    for await (const record of readRecords(prepared.dir, descriptor)) (records[descriptor.kind] as ImportRecord[]).push(record);
  }
  const title = (name: string) => records.page.find((page) => page.title === name) as Records['page'][number];
  const body = (name: string) => records.revision.find((revision) => revision.page === title(name).ref)?.body as string;
  const codes = (suffix: string) => records.diagnostic.filter((diagnostic) => diagnostic.code === `import.notion.${suffix}`);
  return { ...prepared, manifest, records, title, body, codes };
}

/** Everything that was written to the output directory. */
async function everyByte(dir: string): Promise<string> {
  let names: string[];
  try {
    names = await readdir(dir, { recursive: true });
  } catch {
    return '';
  }
  const parts = await Promise.all(names.map((name) => readFile(join(dir, name), 'utf8').catch(() => '')));
  return parts.join('\n');
}

describe('a sealed bundle', () => {
  test('is made through the SDK without a database, and is readable after the fact', async () => {
    const { manifest, records, codes, body } = await sealed(wiki());
    expect(manifest.source).toMatchObject(SOURCE);
    expect(manifest.capabilities).toMatchObject({
      pages: { permissions: 'absent', history: 'current-only' },
      attachments: { permissions: 'absent' },
      consistency: { snapshot: 'best-effort' },
      checkpoint: 'none',
    });
    expect(manifest.extraction.zeroWork).toBe(false);
    expect(manifest.extraction.consistency.gaps.sort()).toEqual([...codes('coverage_limit'), ...codes('snapshot_limit')].map((d) => d.id).sort());
    expect(records.page).toHaveLength(3);
    expect(records.revision).toHaveLength(3);
    expect(records.attachment).toHaveLength(1);
    expect(manifest.blobs).toHaveLength(1);
    expect(records.person).toHaveLength(1);
    expect(records.role).toEqual([]);
    expect(body('Handbook')).toContain('Read this first.');
    expect(body('Handbook')).toContain(`](<notion:database/${DB}>)`);
    expect(body('Ledger')).toContain('Room key');
    expect(body('Room key')).toContain('| 項目 | 値 |');
    expect(body('Room key')).toContain('Borrow it at the desk.');
  });

  test('keeps people, dates, refs and policies that match, the same way on a second run', async () => {
    const [first, second] = [await sealed(wiki()), await sealed(wiki())];
    const refs = (run: typeof first) => [...run.records.page, ...run.records.revision, ...run.records.attachment, ...run.records.policy].map((r) => r.ref);
    expect(refs(second)).toEqual(refs(first));
    const { records, title } = first;
    const root = title('Handbook');
    const revision = records.revision.find((r) => r.page === root.ref) as Records['revision'][number];
    expect(root).toMatchObject({ creator: `person/${ALICE}`, createdAt: '2025-01-02T03:04:05.000Z', historyAccess: 'unknown' });
    expect(revision).toMatchObject({ author: `person/${ALICE}`, date: '2025-01-02T03:04:05.000Z', dateKnown: true, ordinal: 0, current: true });
    const attachment = records.attachment[0];
    const policy = records.policy.find((p) => p.subject === attachment.ref) as Records['policy'][number];
    expect(attachment).toMatchObject({ filename: 'plan.png', declaredMime: null, author: `person/${ALICE}`, accessCoverage: policy.coverage });
    expect(attachment.accessEvidence).toEqual(policy.evidence);
  });

  test('leaves an unknown author and date unknown and says so', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROOT]: pageObject(ROOT, WORKSPACE, 'Handbook', { created_by: {}, last_edited_by: {}, created_time: null, last_edited_time: null }),
    };
    const { records, title, codes } = await sealed(world);
    const root = title('Handbook');
    expect(root.creator).toBeNull();
    expect(root.createdAt).toBeUndefined();
    expect(records.revision.find((r) => r.page === root.ref)).toMatchObject({ author: null, date: null, dateKnown: false });
    expect(codes('missing_author').length).toBeGreaterThanOrEqual(2);
    const revision = records.revision.find((r) => r.page === root.ref)?.ref;
    expect(codes('missing_dates').map((d) => d.sourceRef)).toEqual(expect.arrayContaining([root.ref, revision]));
  });

  test('keeps a user the connection cannot read under its id, and a group out of the people', async () => {
    const world = wiki();
    world.users = { [ALICE]: user(ALICE, 'Example Editor', 'editor@example.test'), [BOB]: user(BOB, null) };
    world.answer = (call) => (call.path === `/v1/users/${uuid(0xa3)}` ? 403 : undefined);
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: {
          Name: titleValue('Room key'),
          Owners: {
            id: 'own',
            type: 'people',
            people: [
              { object: 'user', id: BOB },
              { object: 'user', id: uuid(0xa3) },
              { object: 'group', id: uuid(0xa4), name: 'Keepers' },
            ],
          },
        },
      }),
    };
    const { records, body, codes } = await sealed(world);
    const names = Object.fromEntries(records.person.map((person) => [person.ref, person]));
    expect(Object.keys(names).sort()).toEqual([`person/${ALICE}`, `person/${BOB}`, `person/${uuid(0xa3)}`].sort());
    expect(names[`person/${BOB}`].displayName).toBe(`Notion user ${BOB}`);
    expect(names[`person/${uuid(0xa3)}`].displayName).toBe(`Notion user ${uuid(0xa3)}`);
    expect(names[`person/${ALICE}`].email).toBe('editor@example.test');
    expect(names[`person/${BOB}`].missingAttributes.map((a) => a.field).sort()).toEqual(['displayName', 'email', 'username']);
    expect(body('Room key')).toContain('Keepers');
    expect(codes('person_attributes').length).toBe(3);
    expect(JSON.stringify(records.diagnostic)).not.toContain('editor@example.test');
  });

  test('reports each kind of loss, and the comments that are there', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROOT]: pageObject(ROOT, WORKSPACE, 'Handbook', { icon: { type: 'emoji', emoji: 'x' }, cover: { type: 'external' } }),
    };
    world.answer = (call) => (call.path === '/v1/comments' && call.query.get('block_id') === ROOT ? list([{ object: 'comment' }]) : undefined);
    const { records, codes } = await sealed(world);
    expect(
      codes('omitted_data')
        .map((d) => d.omittedDataKind)
        .sort(),
    ).toEqual(['comment', 'cover', 'icon']);
    expect(codes('coverage_limit')).toHaveLength(1);
    expect(codes('snapshot_limit')).toHaveLength(1);
    expect(codes('unavailable_page_data')).toHaveLength(1);
    expect(codes('database_features')).toHaveLength(1);
    expect(codes('missing_history')).toHaveLength(3);
    expect(codes('missing_permission')).toHaveLength(records.page.length + records.attachment.length);
    expect(codes('missing_permissions_scope')).toEqual([]);
  });

  test('reports the icon and cover of a database and of its data sources', async () => {
    const icon = { type: 'emoji', emoji: 'x' };
    const world = wiki();
    world.databases = { [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [{ id: DS, name: 'Items' }], { icon }) };
    world.dataSources = { [DS]: dataSourceObject(DS, DB, 'Items', { cover: { type: 'external' } }) };
    const merged = await sealed(world);
    const omitted = (run: typeof merged) => run.codes('omitted_data').map((d) => [d.sourceRef, d.omittedDataKind]);
    expect(omitted(merged).sort()).toEqual([
      [merged.title('Ledger').ref, 'cover'],
      [merged.title('Ledger').ref, 'icon'],
    ]);
    expect(merged.fake.calls.filter((call) => call.path === '/v1/comments')).toHaveLength(2);

    world.databases = {
      [DB]: databaseObject(
        DB,
        parentPage(ROOT),
        'Ledger',
        [
          { id: DS, name: 'Items' },
          { id: DS2, name: 'Old' },
        ],
        { icon },
      ),
    };
    world.dataSources = { [DS]: dataSourceObject(DS, DB, 'Items', { icon }), [DS2]: dataSourceObject(DS2, DB, 'Old') };
    const split = await sealed(world);
    expect(omitted(split).sort()).toEqual(
      [
        [split.title('Items').ref, 'icon'],
        [split.title('Ledger').ref, 'icon'],
      ].sort(),
    );
  });

  test('says when comments could not be read, and when there are no attachments', async () => {
    for (const answer of [403, list([], { has_more: true, next_cursor: 'x' })]) {
      const world = wiki();
      world.blocks = { [ROOT]: [childDatabase(DB, 'Ledger')] };
      world.answer = (call) => (call.path === '/v1/comments' ? answer : undefined);
      const { codes } = await sealed(world);
      expect(codes('unavailable_page_data')[0].message).toContain('Not every page');
      expect(codes('missing_permissions_scope')).toHaveLength(1);
    }
  });
});

describe('what cannot be converted or read', () => {
  test('replaces only the block and the value that fail, and goes on', async () => {
    const world = wiki();
    const bad = uuid(0x40);
    const tabbed = uuid(0x41);
    const row = uuid(0x42);
    const table = uuid(0x43);
    world.blocks = {
      ...world.blocks,
      [ROOT]: [
        blockObject(bad, 'paragraph', { rich_text: 'not an array' }),
        blockObject(uuid(0x44), 'tab', {}, { has_children: true }),
        blockObject(table, 'table', { table_width: 1 }, { has_children: true }),
        blockObject(uuid(0x45), 'form_of_the_future', {}),
        paragraph(uuid(0x46), 'still here'),
        childDatabase(DB, 'Ledger'),
      ],
      [uuid(0x44)]: [blockObject(tabbed, 'paragraph', { rich_text: rt('Tab title'), icon: 'broken' }, { has_children: true })],
      [tabbed]: [paragraph(uuid(0x47), 'inside the tab')],
      [table]: [blockObject(row, 'table_row', { cells: 'broken' }), blockObject(uuid(0x48), 'table_row', { cells: [rt('kept cell')] })],
    };
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: {
          Name: titleValue('Room key'),
          Status: { id: 'b%3Fc', type: 'status', status: 7 },
          Note: { id: 'n', type: 'rich_text', rich_text: rt('fine') },
        },
      }),
    };
    const { body, codes, events } = await sealed(world);
    const root = body('Handbook');
    for (const id of [bad, row]) expect(root).toContain(`shape\\_mismatch) (${id})`);
    expect(root).toContain('still here');
    expect(root).toContain('Tab title');
    expect(root).toContain('inside the tab');
    expect(root).toContain('kept cell');
    expect(root).toContain('form\\_of\\_the\\_future');
    expect(body('Room key')).toContain('取得不可 (shape\\_mismatch)');
    expect(body('Room key')).toContain('fine');
    expect(body('Ledger')).toContain('取得不可 (shape\\_mismatch)');
    expect(body('Ledger')).toContain('fine');
    expect(codes('body_conversion').length).toBeGreaterThan(0);
    expect(codes('property_loss').length).toBeGreaterThan(0);
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', field: 'block.paragraph', problem: 'type' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', field: 'property.status', problem: 'type' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'convert', category: 'property', kind: 'status', result: 'substituted' }));
  });

  test('replaces a block far down a tree and keeps what is around it', async () => {
    const DEPTH = 40;
    const level = (n: number) => uuid(0x100 + n);
    const bad = uuid(0x200);
    const blocks: Record<string, Fixture[]> = {};
    for (let n = 0; n < DEPTH; n++) {
      const children = n + 1 < DEPTH ? [level(n + 1)] : [];
      blocks[level(n)] = children.map((id) => blockObject(id, 'toggle', { rich_text: rt(`level ${n + 1}`) }, { has_children: true }));
    }
    blocks[level(DEPTH - 1)] = [blockObject(bad, 'paragraph', { rich_text: 'not an array' }), paragraph(uuid(0x201), 'at the bottom')];
    const world = wiki();
    world.blocks = {
      ...blocks,
      [ROOT]: [blockObject(level(0), 'toggle', { rich_text: rt('level 0') }, { has_children: true }), childDatabase(DB, 'Ledger')],
    };
    const { body, codes } = await sealed(world);
    expect(body('Handbook')).toContain(`level ${DEPTH - 1}`);
    expect(body('Handbook')).toContain(`(${bad})`);
    expect(body('Handbook')).toContain('at the bottom');
    expect(codes('body_conversion').map((d) => d.sourceLocation)).toContain(bad);
  });

  test('empties a row title that cannot be converted, in the table and on the row', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'x\ud800' }] } },
      }),
    };
    const { body, codes, records } = await sealed(world);
    expect(body('Ledger')).toContain('Untitled');
    expect(codes('property_loss').length).toBeGreaterThan(0);
  });

  test('shows a line for a description or title of a database that cannot be converted, and keeps the rest', async () => {
    const world = wiki();
    const broken = [...rt('readable '), { type: 'text', plain_text: 'part', text: 'broken' }];
    const DS2 = uuid(9);
    world.databases = {
      [DB]: databaseObject(
        DB,
        parentPage(ROOT),
        'Ledger',
        [
          { id: DS, name: 'Items' },
          { id: DS2, name: 'More' },
        ],
        { description: broken },
      ),
    };
    world.dataSources = { [DS]: dataSourceObject(DS, DB, 'Items', { title: broken }), [DS2]: dataSourceObject(DS2, DB, 'More', { description: broken }) };
    const { body, codes, events } = await sealed(world);
    expect(body('Ledger')).toContain(`shape\\_mismatch) (${DB})`);
    expect(body('Ledger')).toContain(`shape\\_mismatch) (${DS})`);
    expect(body('Ledger')).toContain(`shape\\_mismatch) (${DS2})`);
    expect(body('Ledger').match(/readable part/g)?.length).toBeGreaterThanOrEqual(3);
    expect(body('Ledger')).toContain('Room key');
    expect(codes('body_conversion').map((d) => d.sourceLocation)).toEqual(expect.arrayContaining([DB, DS, DS2]));
    for (const field of ['title', 'description']) expect(events).toContainEqual(expect.objectContaining({ type: 'shape', field, problem: 'type' }));
  });

  test('replaces a value that fails in every row of a large table', async () => {
    const world = wiki();
    const ids = Array.from({ length: 600 }, (_, n) => uuid(0x1000 + n));
    world.pages = {
      [ROOT]: pageObject(ROOT, WORKSPACE, 'Handbook'),
      ...Object.fromEntries(
        ids.map((id, n) => [
          id,
          pageObject(id, parentDataSource(DS), `Row ${n}`, {
            properties: { Name: titleValue(`Row ${n}`), Status: { id: 'b%3Fc', type: 'status', status: 7 } },
          }),
        ]),
      ),
    };
    world.rows = { [DS]: ids.map((id) => ({ object: 'page', id })) };
    const { body } = await sealed(world);
    expect(body('Ledger').match(/取得不可 \(shape\\_mismatch\)/g)).toHaveLength(600);
  }, 60_000);

  test('keeps the prose around a URL that carries credentials', async () => {
    const world = wiki();
    world.blocks = {
      ...world.blocks,
      [ROOT]: [paragraph(uuid(0x50), '参照先（https://example.test/d?token=EXAMPLE）を開いて申請してください。'), childDatabase(DB, 'Ledger')],
    };
    expect((await sealed(world)).body('Handbook')).toContain('を開いて申請してください。');
  });

  test('replaces URLs that carry credentials wherever they are written', async () => {
    const secret = 'https://example.test/x?access_token=EXAMPLE-SECRET-VALUE';
    const world = wiki();
    world.blocks = {
      ...world.blocks,
      [ROOT]: [
        blockObject(uuid(0x50), 'bookmark', { url: secret, caption: rt('the caption') }),
        blockObject(uuid(0x54), 'bookmark', { url: 'https://example.test/open', caption: [...rt(`see ${secret} `), ...rt('linked words', {}, secret)] }),
        blockObject(uuid(0x51), 'paragraph', { rich_text: rt('a link', {}, secret) }),
        blockObject(uuid(0x52), 'paragraph', {
          rich_text: [...rt('see https://example.test/x?access_'), ...rt('token=EXAMPLE-SECRET-VALUE now', { bold: true })],
        }),
        blockObject(uuid(0x53), 'paragraph', {
          rich_text: [{ type: 'mention', plain_text: 'shown', annotations: {}, mention: { type: 'link_preview', link_preview: { url: secret } } }],
        }),
        childDatabase(DB, 'Ledger'),
      ],
    };
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue(`Room key ${secret}`), Site: { id: 'u', type: 'url', url: secret } },
      }),
    };
    const { dir, body, codes, records } = await sealed(world);
    expect(await everyByte(dir)).not.toContain('EXAMPLE-SECRET-VALUE');
    const root = records.revision.map((r) => r.body).join('\n');
    expect(root).toContain('認証情報を含む URL は移行していません');
    expect(root).toContain('the caption');
    expect(root).toContain('now');
    expect(root).toContain('linked words');
    expect(root).toContain('https://example.test/open');
    expect(body('Handbook')).toContain('signed\\_url');
    expect(codes('body_conversion').length).toBeGreaterThanOrEqual(3);
    expect(codes('property_loss').length).toBeGreaterThanOrEqual(1);
  });

  test('shows folders, unreadable children and unreadable data sources', async () => {
    const linked = uuid(0x61);
    const gone = uuid(0x62);
    const partial = uuid(0x63);
    const copy = uuid(0x64);
    const original = uuid(0x65);
    const world = wiki();
    world.blocks = {
      ...world.blocks,
      [ROOT]: [
        childPage(gone, 'Gone'),
        childDatabase(linked, 'Linked'),
        { object: 'block', id: partial },
        blockObject(copy, 'synced_block', { synced_from: { type: 'block_id', block_id: original } }),
        childDatabase(DB, 'Ledger'),
      ],
      [original]: [paragraph(uuid(0x66), 'borrowed words')],
    };
    world.databases = {
      [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [
        { id: DS, name: 'Items' },
        { id: DS2, name: 'Hidden' },
      ]),
    };
    world.markdown = {
      [ROOT]: { object: 'page_markdown', id: ROOT, markdown: '<folder url="x">', truncated: false, unknown_block_ids: [] },
      [ROW]: { object: 'page_markdown', id: ROW, markdown: '', truncated: true, unknown_block_ids: [] },
    };
    const { body, codes } = await sealed(world);
    const root = body('Handbook');
    expect(root).toContain(`unreadable\\_page) (${gone})`);
    expect(root).toContain(`表示できないデータベース「Linked」(${linked})`);
    expect(root).toContain(`読み取れないブロック (${partial})`);
    expect(root).toContain('borrowed words');
    expect(root).toContain(`folder\\_unverified) (${ROOT})`);
    expect(body('Room key')).toContain(`folder\\_unchecked) (${ROW})`);
    expect(body('Ledger')).toContain(`unreadable\\_data\\_source) (${DS2})`);
    expect(body('Ledger')).toContain('Room key');
    expect(body('Hidden')).toContain(`unreadable\\_data\\_source) (${DS2})`);
    expect(codes('folder_unchecked')).toHaveLength(1);
    expect(codes('body_conversion').length).toBeGreaterThanOrEqual(5);
  });

  test('stops on a root that cannot be read, at check and at read', async () => {
    const world = wiki();
    world.pages = {};
    const { run } = await prepare(world);
    await expect(run).rejects.toMatchObject({ code: 'import.source.unavailable' });
    const { importer } = adapterFor(world);
    const result = await importer.check({
      input: { kind: 'api', locator: LOCATOR },
      selection: SELECTION,
      limits: IMPORT_LIMITS,
      signal: new AbortController().signal,
      credentials: async () => TOKEN,
    } as unknown as ImportCheckRequest);
    expect(result).toMatchObject({ source: null, diagnostics: [{ code: 'import.source.unavailable', disposition: 'blocking' }] });
  });
});

describe('tables, links and places', () => {
  test('shows every person of a list that the page response cuts short', async () => {
    const people = Array.from({ length: 27 }, (_, i) => uuid(0x500 + i));
    const named = (id: string) => ({ object: 'user', id });
    const world = wiki();
    world.users = { [ALICE]: user(ALICE, 'Example Editor'), ...Object.fromEntries(people.map((id, i) => [id, user(id, `Member ${i}`)])) };
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue('Room key'), Owners: { id: 'own', type: 'people', people: people.slice(0, 25).map(named) } },
      }),
    };
    world.properties = {
      [`${ROW}/own`]: list(
        people.map((id) => ({ object: 'property_item', type: 'people', people: named(id) })),
        { property_item: { id: 'own', type: 'people', people: {} } },
      ),
    };
    const { body, records } = await sealed(world);
    for (const name of ['Room key', 'Ledger']) expect(body(name)).toContain('Member 26');
    expect(records.person).toHaveLength(people.length + 1);
  });

  test.each(['database', 'data_source'])('checks and reads a %s named as a root', async (kind) => {
    const selection = { ...SELECTION, roots: [{ kind, id: kind === 'database' ? DB : DS }] };
    const { importer } = adapterFor(wiki());
    const checked = await importer.check({
      input: { kind: 'api', locator: LOCATOR },
      selection,
      limits: IMPORT_LIMITS,
      signal: new AbortController().signal,
      credentials: async () => TOKEN,
    } as unknown as ImportCheckRequest);
    expect(checked).toMatchObject({ source: { instance: 'example', dataset: 'guide' }, diagnostics: [] });
    const { records, body, title } = await sealed(wiki(), { selection });
    const top = kind === 'database' ? 'Ledger' : 'Items';
    expect(records.page).toHaveLength(2);
    expect(title(top).parent).toBeNull();
    expect(title('Room key').parent).toBe(title(top).ref);
    expect(body(top)).toContain('Room key');
  });

  test('writes a table page per data source, with wiki databases, unreadable ones and archived rows', async () => {
    const wikiDb = uuid(0x70);
    const hidden = uuid(0x71);
    const wikiSource = uuid(0x72);
    const world = wiki();
    world.databases = {
      [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [
        { id: DS, name: 'Items' },
        { id: DS2, name: 'Old' },
      ]),
      [wikiDb]: databaseObject(wikiDb, parentDataSource(DS), 'Manuals', [{ id: wikiSource, name: 'Manuals' }]),
    };
    world.dataSources = {
      [DS]: dataSourceObject(DS, DB, 'Items'),
      [DS2]: dataSourceObject(DS2, DB, 'Old'),
      [wikiSource]: dataSourceObject(wikiSource, wikiDb, 'Manuals'),
    };
    const listed = (database: string, id: string) => ({ object: 'data_source', id, parent: parentDatabase(database), database_parent: parentDataSource(DS) });
    world.rows = {
      [DS]: [{ object: 'page', id: ROW }, listed(wikiDb, wikiSource), listed(hidden, uuid(0x73))],
      [DS2]: [{ object: 'page', id: ROW2 }],
    };
    world.pages = { ...world.pages, [ROW2]: pageObject(ROW2, parentDataSource(DS2), 'Old key', { is_archived: true }) };
    const { body, records, title } = await sealed(world);
    expect(body('Ledger')).toContain('Room key');
    expect(body('Ledger')).toContain(`](<notion:data-source/${DS2}>)`);
    expect(body('Items')).toContain(`](<notion:database/${wikiDb}>)`);
    expect(body('Items')).toContain(`表示できないデータベース「」(${hidden})`);
    expect(body('Old')).toContain('アーカイブ済み');
    expect(body('Old key')).toContain('| アーカイブ済み | はい |');
    expect(title('Old key').parent).toBe(title('Old').ref);
    expect(records.link.every((link) => link.classification.type === 'source')).toBe(true);
  });

  test('records relations as links, and gives a notion: link of the source no candidate', async () => {
    const world = wiki();
    world.blocks = {
      ...world.blocks,
      [ROOT]: [blockObject(uuid(0x74), 'paragraph', { rich_text: rt('claimed', {}, `notion:page/${ROW}`) }), childDatabase(DB, 'Ledger')],
    };
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue('Room key'), Related: { id: 'r', type: 'relation', relation: [{ id: ROOT }], has_more: false } },
      }),
    };
    const { records, body, title } = await sealed(world);
    const row = records.revision.find((r) => r.page === title('Room key').ref)?.ref;
    expect(records.link).toContainEqual(expect.objectContaining({ revision: row, classification: { type: 'source', ref: title('Handbook').ref } }));
    expect(body('Handbook')).not.toContain(`](<notion:page/${ROW}>)`);
    expect(body('Room key')).toContain('共有されていない関連先');
  });

  test('marks a rollup that stays incomplete as not readable', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue('Room key'), Total: { id: 'u', type: 'rollup', rollup: { type: 'array', array: [] } } },
      }),
    };
    world.properties = {
      [`${ROW}/u`]: list([], { property_item: { id: 'u', type: 'rollup', rollup: { type: 'incomplete', incomplete: {} } } }),
    };
    const { body, codes } = await sealed(world);
    // The data source does not list the column, so the table names it by its id.
    expect(body('Room key')).toContain('| u | 取得不可 |');
    expect(codes('property_loss').length).toBeGreaterThan(0);
  });

  test.each<[string, string[]]>([
    ['alone', [ROW]],
    ['together with a root that holds it', [ROW, ROOT]],
  ])('gives a row selected as a root %s its parent and its properties', async (_name, ids) => {
    const roots = ids.map((id) => ({ kind: 'page', id }));
    const { title, body } = await sealed(wiki(), { selection: { ...SELECTION, roots } });
    const row = title('Room key');
    if (ids.length === 1) expect(row).toMatchObject({ parent: null, parentMissing: false });
    else expect(row.parent).toBe(title('Ledger').ref);
    expect(body('Room key')).toContain('| 項目 | 値 |');
    expect(body('Room key')).toContain('| Status | Available |');
  });

  test('takes the walked parent, shortens a long path, rounds a date and names what is outside', async () => {
    const long = 'x'.repeat(400);
    const world = wiki();
    world.blocks = { ...world.blocks, [ROOT]: [childPage(CHILD, long), childDatabase(DB, 'Ledger')] };
    world.pages = {
      ...world.pages,
      [ROOT]: pageObject(ROOT, parentPage(uuid(0x75)), 'Handbook'),
      [CHILD]: pageObject(CHILD, parentPage(uuid(0x76)), long, { created_time: '2025-01-02T03:04:05.000999Z' }),
    };
    const { codes, title } = await sealed(world);
    expect(title(long).pathCandidate[1]).toHaveLength(240);
    expect(codes('missing_parent')).toHaveLength(1);
    expect(codes('path_shortened')).toHaveLength(1);
    expect(codes('date_precision')[0].message).toContain('2025-01-02T03:04:05.000999Z');
    expect(codes('outside_selection')).toEqual([expect.objectContaining({ severity: 'info', disposition: 'info', information: 'none' })]);
  });
});

describe('files', () => {
  test('downloads again once when the address has expired, without the token', async () => {
    const world = wiki();
    let tries = 0;
    world.files = () => (++tries === 1 ? new Response('', { status: 403 }) : bytesAnswer('PNG bytes'));
    const { records, fake, dir } = await sealed(world);
    expect(records.attachment).toHaveLength(1);
    expect(fake.downloads).toHaveLength(2);
    expect(await everyByte(dir)).not.toContain(SIGNATURE);
    expect(await everyByte(dir)).not.toContain(TOKEN);
  });

  test('stops when the address still refuses, and seals nothing', async () => {
    const world = wiki();
    world.files = () => new Response('', { status: 403 });
    const { run, dir } = await prepare(world);
    await expect(run).rejects.toMatchObject({ code: 'import.source.read_failed' });
    await expect(readManifest(dir)).rejects.toThrow();
    expect(await everyByte(dir)).not.toContain(SIGNATURE);
  });

  test.each<[string, () => Response, string]>([
    ['redirects', () => new Response(null, { status: 302, headers: { location: 'https://example.test/' } }), 'import.source.read_failed'],
    [
      'grows past the limit without a length',
      () => {
        let sent = 0;
        const chunk = new Uint8Array(1024 * 1024);
        const body = new ReadableStream<Uint8Array>({
          pull: (controller) => (sent++ > 50 ? controller.close() : controller.enqueue(chunk)),
        });
        return new Response(body, { headers: { 'transfer-encoding': 'chunked' } });
      },
      'import.source.result_limit',
    ],
  ])('stops when a download %s', async (_name, files, code) => {
    const world = wiki();
    world.files = files;
    const { run, dir } = await prepare(world);
    await expect(run).rejects.toMatchObject({ code });
    await expect(readManifest(dir)).rejects.toThrow();
  });

  test('shows a line for a file that is too large, and sends none of it', async () => {
    const world = wiki();
    world.files = () => new Response('x', { headers: { 'content-length': String(IMPORT_LIMITS.blobBytes + 1) } });
    const { records, manifest, body, codes } = await sealed(world);
    expect(records.attachment).toEqual([]);
    expect(manifest.blobs).toEqual([]);
    expect(body('Handbook')).toContain('大きすぎて取り込めないファイル「plan.png」');
    expect(codes('oversized_file')).toHaveLength(1);
  });

  test('keeps the same bytes of two places apart, and a property file', async () => {
    const world = wiki();
    world.blocks = { ...world.blocks, [ROOT]: [imageBlock(IMAGE, signed(FILE_URL)), imageBlock(uuid(0x31), signed(FILE_URL)), childDatabase(DB, 'Ledger')] };
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: {
          Name: titleValue('Room key'),
          Docs: { id: 'f', type: 'files', files: [{ name: 'manual.pdf', type: 'file', file: { url: signed(FILE_URL, 2) } }] },
        },
      }),
    };
    const { records, manifest } = await sealed(world);
    expect(records.attachment).toHaveLength(3);
    expect(manifest.blobs).toHaveLength(1);
    expect(records.attachment.map((a) => a.filename).sort()).toEqual(['manual.pdf', 'plan.png', 'plan.png']);
  });

  test('downloads nothing from a host it does not know, or behind an embed', async () => {
    const world = wiki();
    world.blocks = {
      ...world.blocks,
      [ROOT]: [
        imageBlock(IMAGE, signed('https://files.example.test/plan.png')),
        blockObject(uuid(0x32), 'embed', { url: signed('https://files.example.amazonaws.com/e.html') }),
        blockObject(uuid(0x33), 'embed', { url: 'https://example.test/widget' }),
        childDatabase(DB, 'Ledger'),
      ],
    };
    const { records, body, codes, fake, events } = await sealed(world);
    expect(records.attachment).toEqual([]);
    expect(fake.downloads).toEqual([]);
    expect(body('Handbook')).toContain('file\\_host\\_unverified');
    expect(body('Handbook')).toContain('signed\\_url');
    expect(body('Handbook')).toContain('<https://example.test/widget>');
    expect(codes('file_host_unverified')[0].message).toContain('files.example.test');
    expect(events).toContainEqual(expect.objectContaining({ field: 'file.url.host', problem: 'format' }));
    expect(events).toContainEqual(expect.objectContaining({ field: 'embed.url.signature', problem: 'format' }));
  });

  test('names the slot of a property file of an unknown host among all files of the value', async () => {
    const world = wiki();
    const hosted = (name: string, url: string) => ({ name, type: 'file', file: { url: signed(url) } });
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: {
          Name: titleValue('Room key'),
          Docs: { id: 'f', type: 'files', files: [hosted('a.pdf', FILE_URL), hosted('b.pdf', 'https://files.example.test/b.pdf')] },
        },
      }),
    };
    const { records, title, codes, events } = await sealed(world);
    expect(records.attachment.map((a) => a.filename).sort()).toEqual(['a.pdf', 'plan.png']);
    const row = title('Room key').ref;
    const expected = notionDiagnostic({
      suffix: 'file_host_unverified',
      subject: 'other',
      sourceRef: records.revision.find((r) => r.page === row)?.ref ?? null,
      sourceLocation: `${ROW}/f`,
      detailKey: 'slot:1',
      message: '',
      information: 'missing',
      conversion: { kind: 'lost', policy: 'record-loss' },
    });
    expect(codes('file_host_unverified').map((d) => d.id)).toEqual([expected.id]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', request: 'pages.get', field: 'file.url.host' }));
  });

  test('stops when the token is written in the source', async () => {
    const world = wiki();
    world.blocks = { ...world.blocks, [ROOT]: [paragraph(uuid(0x10), `the key is ${TOKEN}`), childDatabase(DB, 'Ledger')] };
    const { run, dir } = await prepare(world);
    await expect(run).rejects.toMatchObject({ code: 'import.source.credential_in_content' });
    expect(await everyByte(dir)).not.toContain(TOKEN);
  });
});

describe('a source that moves, and limits', () => {
  /** Answers from the changed world once the read is past the attachment. */
  const changing = (change: (world: World) => void): World => {
    const world = wiki();
    world.files = () => {
      change(world);
      return bytesAnswer('PNG bytes');
    };
    return world;
  };

  test.each<[string, (world: World) => void]>([
    ['a block', (world) => (world.blocks = { ...world.blocks, [ROW]: [paragraph(uuid(0x11), 'changed')] })],
    ['a property', (world) => (world.pages = { ...world.pages, [ROW]: pageObject(ROW, parentDataSource(DS), 'Other') })],
    ['the rows', (world) => (world.rows = { [DS]: [] })],
    ['a parent', (world) => (world.pages = { ...world.pages, [ROOT]: pageObject(ROOT, parentPage(uuid(0x75)), 'Handbook') })],
  ])('seals nothing when %s changes during the read', async (_name, change) => {
    const { run, dir } = await prepare(changing(change));
    await expect(run).rejects.toMatchObject({ code: 'import.source.changed' });
    await expect(readManifest(dir)).rejects.toThrow();
  });

  test('compares a decimal property by its digits', async () => {
    const withRatio = (world: World, number: number) => {
      world.pages = {
        ...world.pages,
        [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
          properties: { Name: titleValue('Room key'), Ratio: { id: 'n', type: 'number', number } },
        }),
      };
    };
    const still = wiki();
    withRatio(still, 1.5);
    const { body } = await sealed(still);
    expect(body('Room key')).toContain('| n | 1\\.5 |');

    const moving = changing((world) => withRatio(world, 1.25));
    withRatio(moving, 1.5);
    await expect((await prepare(moving)).run).rejects.toMatchObject({ code: 'import.source.changed' });
  });

  test('accepts a new signature of the same file', async () => {
    const world = changing(
      (w) =>
        (w.blocks = { ...w.blocks, [ROOT]: [paragraph(uuid(0x10), 'Read this first.'), imageBlock(IMAGE, signed(FILE_URL, 9)), childDatabase(DB, 'Ledger')] }),
    );
    const { records } = await sealed(world);
    expect(records.attachment).toHaveLength(1);
  });

  test('refuses a checkpoint, another source and an aborted run', async () => {
    const { importer } = adapterFor(wiki());
    const base = {
      input: { kind: 'api', locator: LOCATOR },
      selection: SELECTION,
      limits: IMPORT_LIMITS,
      signal: new AbortController().signal,
      credentials: async () => TOKEN,
      source: SOURCE,
      checkpoint: null,
    };
    const sink = {} as ImportSink;
    await expect(importer.read({ ...base, checkpoint: {} } as unknown as ImportReadRequest, sink)).rejects.toBeInstanceOf(ImportCheckpointInvalidError);
    await expect(importer.read({ ...base, source: { ...SOURCE, dataset: 'other' } } as unknown as ImportReadRequest, sink)).rejects.toMatchObject({
      code: 'import.source.invalid_selection',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(importer.read({ ...base, signal: controller.signal } as unknown as ImportReadRequest, sink)).rejects.toThrow();
  });

  /** A sink that keeps nothing. */
  const emptySink = (): ImportSink => ({
    record: async () => {},
    blob: async (input) => {
      for await (const _chunk of input);
      return { sha256: 'a'.repeat(64), size: 1 };
    },
    checkpoint: async () => ({}) as never,
    diagnostic: () => {},
  });

  /** A read without the SDK, for limits it does not let a caller change. */
  const readWith = async (limits: Partial<typeof IMPORT_LIMITS>, sink: ImportSink = emptySink(), observe?: ImportReadRequest['observe']) => {
    const { importer } = adapterFor(wiki());
    const request = {
      input: { kind: 'api', locator: LOCATOR },
      selection: SELECTION,
      limits: { ...IMPORT_LIMITS, ...limits },
      signal: new AbortController().signal,
      credentials: async () => TOKEN,
      source: SOURCE,
      checkpoint: null,
      observe,
    };
    return importer.read(request as unknown as ImportReadRequest, sink);
  };

  test.each([{ indexBudgetBytes: 2_000 }, { bodyBytes: 16 }])('stops at %j', async (limits) => {
    await expect(readWith(limits)).rejects.toMatchObject({ code: 'import.bound.exceeded' });
  });

  test('waits for the sink, one call at a time, before the read is done', async () => {
    let open = 0;
    let most = 0;
    let calls = 0;
    const slow = async <T>(work: () => Promise<T>): Promise<T> => {
      calls += 1;
      most = Math.max(most, ++open);
      await new Promise((resolve) => setImmediate(resolve));
      const result = await work();
      open -= 1;
      return result;
    };
    const sink = emptySink();
    await readWith({}, { ...sink, record: (record) => slow(() => sink.record(record)), blob: (input) => slow(() => sink.blob(input)) });
    expect(calls).toBeGreaterThan(1);
    expect(most).toBe(1);
    expect(open).toBe(0);
  });

  test('reads the same with and without an observer', async () => {
    const run = async (observe?: ImportReadRequest['observe']) => {
      const records: ImportRecord[] = [];
      const result = await readWith(
        {},
        {
          ...emptySink(),
          record: async (record) => {
            records.push(record);
          },
        },
        observe,
      );
      return { result, records };
    };
    const events: ImportObservationEvent[] = [];
    const watched = await run((event) => {
      events.push(event);
    });
    expect(events.length).toBeGreaterThan(0);
    expect(await run()).toEqual(watched);
  });

  test('keeps two runs at once apart', async () => {
    const [a, b] = await Promise.all([sealed(wiki()), sealed(wiki())]);
    expect(a.records.page).toEqual(b.records.page);
    expect(a.records.attachment).toHaveLength(1);
    expect(b.records.attachment).toHaveLength(1);
  });
});

describe('the diagnostic file', () => {
  test('counts a value under its type in the source, whatever replaced it', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: {
          Name: titleValue('Room key'),
          Site: { id: 'u', type: 'url', url: 'https://example.test/x?access_token=EXAMPLE-SECRET-VALUE' },
          Broken: { id: 'x' },
        },
      }),
    };
    const { events } = await sealed(world);
    const properties = events.flatMap((event) => (event.type === 'convert' && event.category === 'property' ? [[event.kind, event.result]] : []));
    expect(properties.sort()).toEqual([
      ['title', 'converted'],
      ['unsupported', 'substituted'],
      ['url', 'substituted'],
    ]);
  });

  test('declares the module constants, keeps declared words and counts what was processed', async () => {
    expect(plugin.importer?.observation).toBe(observation);
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue('Room key'), Count: { id: 'c', type: 'number', number: 987654 } },
      }),
    };
    const { trial, events } = await sealed(world);
    const snapshot = trial.snapshot();
    expect(snapshot.invalidEvents).toBe(0);
    expect(snapshot.requests.map((r) => r.request)).not.toContain('other');
    expect(snapshot.conversions.map((c) => c.kind)).not.toContain('other');
    const count = (category: string) => snapshot.conversions.filter((c) => c.category === category).reduce((sum, c) => sum + c.count, 0);
    // Three blocks on the root page and one on the row; two property values of the row.
    expect(count('block')).toBe(4);
    expect(count('property')).toBe(2);
    expect(snapshot.phases.map((p) => p.phase).sort()).toEqual(['attachments', 'content', 'list', 'people', 'verify']);
    const text = JSON.stringify([snapshot, events]);
    for (const content of ['Room key', 'Handbook', ROOT, TOKEN, SIGNATURE, 'Example Editor']) expect(text).not.toContain(content);
  });
});
