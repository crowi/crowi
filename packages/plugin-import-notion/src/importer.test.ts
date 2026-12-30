/** The walk of the selection against the fake service. */
import { IMPORT_LIMITS, type ImportLimits, type ImportObservationEvent, PageRecordSchema, PersonRecordSchema } from '@crowi/import-contract';

import {
  apiFixtures,
  type Fixture,
  fakeNotion,
  parentBlock,
  parentDatabase,
  parentDataSource,
  parentPage,
  rt,
  TOKEN,
  uuid,
  WORKSPACE,
  type World,
} from './api-fixtures';
import { NotionClient, type NotionSelection, type Root } from './client';
import { readPerson, scanSelection, verifySelection } from './indexer';
import type { EntityKey } from './types';

const { blockObject, childDatabase, childPage, databaseObject, dataSourceObject, list, pageObject, paragraph, titleValue } = apiFixtures;

const ROOT = uuid(1);
const CHILD = uuid(2);
const DB = uuid(3);
const DS = uuid(4);
const DS2 = uuid(5);
const ROW = uuid(6);
const ROW2 = uuid(7);
const NESTED = uuid(8);
const BLOCK = uuid(0x20);

const selection = (...roots: Root[]): NotionSelection => ({ instance: 'example', dataset: 'guide', roots });
const pageRoot = (id: string): Root => ({ kind: 'page', id });

function start(world: World) {
  const fake = fakeNotion(world);
  const events: ImportObservationEvent[] = [];
  const client = new NotionClient({
    token: TOKEN,
    signal: new AbortController().signal,
    limits: IMPORT_LIMITS,
    observe: (event) => {
      events.push(event);
      return undefined;
    },
    runtime: fake.runtime,
  });
  const scan = (...roots: Root[]) => scanSelection(client, selection(...roots), IMPORT_LIMITS);
  return { client, events, scan, ...fake };
}

const summary = (index: Awaited<ReturnType<typeof scanSelection>>) =>
  Object.fromEntries(
    [...index.pages].map(([key, page]) => [key, { parent: page.parent, path: page.pathCandidate.join('/'), kind: page.pageKind, title: page.title }]),
  );

/** A page at the workspace with a child page and a database of one data source holding one row. */
const wiki = (): World => ({
  pages: {
    [ROOT]: pageObject(ROOT, WORKSPACE, 'Guide'),
    [CHILD]: pageObject(CHILD, parentPage(ROOT), 'Keys'),
    [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key'),
  },
  blocks: { [ROOT]: [paragraph(uuid(0x10), 'hello'), childPage(CHILD, 'Keys'), childDatabase(DB, 'Ledger')] },
  databases: { [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [{ id: DS, name: 'Items' }]) },
  dataSources: { [DS]: dataSourceObject(DS, DB, 'Items') },
  rows: { [DS]: [{ object: 'page', id: ROW }] },
});

const twoSources = (): World => ({
  ...wiki(),
  pages: { ...wiki().pages, [ROW2]: pageObject(ROW2, parentDataSource(DS2), 'Old key') },
  databases: {
    [DB]: databaseObject(DB, parentPage(ROOT), 'Ledger', [
      { id: DS, name: 'Items' },
      { id: DS2, name: 'Old' },
    ]),
  },
  dataSources: { [DS]: dataSourceObject(DS, DB, 'Items'), [DS2]: dataSourceObject(DS2, DB, 'Old') },
  rows: { [DS]: [{ object: 'page', id: ROW }], [DS2]: [{ object: 'page', id: ROW2 }] },
});

describe('pages and their places', () => {
  test('reads a page, its child, its database and the rows under the database', async () => {
    const index = await start(wiki()).scan(pageRoot(ROOT));
    expect(summary(index)).toEqual({
      [`page:${ROOT}`]: { parent: null, path: 'Guide', kind: 'portal', title: 'Guide' },
      [`page:${CHILD}`]: { parent: `page/${ROOT}`, path: 'Guide/Keys', kind: 'ordinary', title: 'Keys' },
      [`database:${DB}`]: { parent: `page/${ROOT}`, path: 'Guide/Ledger', kind: 'portal', title: 'Ledger' },
      [`page:${ROW}`]: { parent: `page/database%3A${DB}`, path: 'Guide/Ledger/Room key', kind: 'ordinary', title: 'Room key' },
    });
    expect(index.notes).toEqual([]);
    for (const record of index.pages.values()) expect(PageRecordSchema.safeParse(record).success).toBe(true);
  });

  test('gives each data source its own table page when there are two', async () => {
    const index = await start(twoSources()).scan(pageRoot(ROOT));
    const pages = summary(index);
    expect(pages[`data_source:${DS2}`]).toEqual({ parent: `page/database%3A${DB}`, path: 'Guide/Ledger/Old', kind: 'portal', title: 'Old' });
    expect(pages[`page:${ROW2}`]?.path).toBe('Guide/Ledger/Old/Old key');
    expect(pages[`page:${ROW}`]?.parent).toBe(`page/data-source%3A${DS}`);
    expect(index.notes).toEqual([]);
  });

  test('starts from the table page of a data source whose database is not selected', async () => {
    const index = await start(wiki()).scan({ kind: 'data_source', id: DS });
    expect(summary(index)).toEqual({
      [`data_source:${DS}`]: { parent: null, path: 'Items', kind: 'portal', title: 'Items' },
      [`page:${ROW}`]: { parent: `page/data-source%3A${DS}`, path: 'Items/Room key', kind: 'ordinary', title: 'Room key' },
    });
    expect(index.notes).toEqual([{ suffix: 'outside_selection', id: DB }]);
  });

  test('keeps one entity for overlapping roots and takes the parent from the walk', async () => {
    const index = await start(wiki()).scan(pageRoot(CHILD), pageRoot(ROOT), { kind: 'data_source', id: DS }, { kind: 'database', id: DB });
    expect(index.pages.size).toBe(4);
    expect(summary(index)[`page:${CHILD}`]?.parent).toBe(`page/${ROOT}`);
    expect(summary(index)[`database:${DB}`]?.parent).toBe(`page/${ROOT}`);
    expect(index.notes).toEqual([]);
  });

  test('gives a root whose parent is outside no parent', async () => {
    const world: World = { pages: { [CHILD]: pageObject(CHILD, parentPage(ROOT), 'Keys') } };
    const index = await start(world).scan(pageRoot(CHILD));
    expect(index.pages.get(`page:${CHILD}`)).toMatchObject({ parent: null, parentMissing: false });
    expect(index.notes).toEqual([{ suffix: 'outside_selection', id: ROOT }]);
  });

  test('follows blocks to the parent a block id names', async () => {
    const world = wiki();
    world.blocks = {
      [ROOT]: [blockObject(BLOCK, 'toggle', { rich_text: [] }, { has_children: true })],
      [BLOCK]: [childPage(CHILD, 'Keys')],
    };
    world.pages = { ...world.pages, [CHILD]: pageObject(CHILD, parentBlock(BLOCK), 'Keys') };
    const index = await start(world).scan(pageRoot(ROOT));
    expect(summary(index)[`page:${CHILD}`]?.parent).toBe(`page/${ROOT}`);
    expect(index.notes).toEqual([]);
  });

  test('uses the walked parent when the response names another, and reports it', async () => {
    const world = wiki();
    world.pages = { ...world.pages, [CHILD]: pageObject(CHILD, parentPage(uuid(0x99)), 'Keys') };
    const run = start(world);
    const index = await run.scan(pageRoot(ROOT));
    expect(summary(index)[`page:${CHILD}`]?.parent).toBe(`page/${ROOT}`);
    expect(index.notes).toEqual([{ suffix: 'missing_parent', key: `page:${CHILD}` }]);
    expect(run.events).toContainEqual(expect.objectContaining({ field: 'parent.type', problem: 'inconsistent' }));
  });

  test('stops on a cycle of parents', async () => {
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, WORKSPACE, 'a'), [CHILD]: pageObject(CHILD, parentPage(ROOT), 'b') },
      blocks: { [ROOT]: [childPage(CHILD, 'b')], [CHILD]: [childPage(ROOT, 'a')] },
    };
    const run = start(world);
    await expect(run.scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(run.events).toContainEqual(expect.objectContaining({ field: 'parent.type', problem: 'inconsistent' }));
  });

  /** A synced copy without its own children, so that the walk reads `original` as borrowed content. */
  const syncedCopy = (original: string): Fixture => blockObject(uuid(0x90), 'synced_block', { synced_from: { type: 'block_id', block_id: original } });

  test('gives a root no parent from a synced copy held by its own descendant', async () => {
    const original = uuid(0x91);
    const toggle = uuid(0x92);
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, parentBlock(toggle), 'a'), [CHILD]: pageObject(CHILD, parentPage(ROOT), 'b') },
      blocks: {
        [ROOT]: [childPage(CHILD, 'b')],
        [CHILD]: [syncedCopy(original)],
        [original]: [blockObject(toggle, 'toggle', { rich_text: [] }, { has_children: true })],
        [toggle]: [childPage(ROOT, 'a')],
      },
    };
    const index = await start(world).scan(pageRoot(ROOT));
    expect(summary(index)[`page:${ROOT}`]).toMatchObject({ parent: null, path: 'a' });
    expect(summary(index)[`page:${CHILD}`]?.parent).toBe(`page/${ROOT}`);
    expect(index.notes).toEqual([{ suffix: 'outside_selection', id: toggle }]);
  });

  test('gives a root first reached through borrowed content no parent', async () => {
    const original = uuid(0x91);
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, WORKSPACE, 'a'), [CHILD]: pageObject(CHILD, WORKSPACE, 'b') },
      blocks: { [ROOT]: [syncedCopy(original)], [original]: [childPage(CHILD, 'b')] },
    };
    const index = await start(world).scan(pageRoot(ROOT), pageRoot(CHILD));
    expect(summary(index)[`page:${CHILD}`]).toMatchObject({ parent: null, path: 'b' });
    expect(index.notes).toEqual([]);
  });

  test('gives the database page of a selected data source no parent from a synced copy in one of its rows', async () => {
    const original = uuid(0x91);
    const world = wiki();
    world.blocks = { [ROW]: [syncedCopy(original)], [original]: [childDatabase(DB, 'Ledger')] };
    const index = await start(world).scan({ kind: 'data_source', id: DS });
    expect(summary(index)[`database:${DB}`]?.parent).toBeNull();
    expect(summary(index)[`page:${ROW}`]?.parent).toBe(`page/database%3A${DB}`);
  });

  test('adds a wiki database under the data source that lists it', async () => {
    const nestedDb = uuid(0x30);
    const nestedDs = uuid(0x31);
    const world = wiki();
    world.rows = {
      [DS]: [
        { object: 'page', id: ROW },
        { object: 'data_source', id: nestedDs, parent: parentDatabase(nestedDb), database_parent: WORKSPACE },
      ],
      [nestedDs]: [{ object: 'page', id: NESTED }],
    };
    world.databases = { ...world.databases, [nestedDb]: databaseObject(nestedDb, parentDataSource(DS), 'Sub', [{ id: nestedDs, name: 'Sub' }]) };
    world.dataSources = { ...world.dataSources, [nestedDs]: dataSourceObject(nestedDs, nestedDb, 'Sub') };
    world.pages = { ...world.pages, [NESTED]: pageObject(NESTED, parentDataSource(nestedDs), 'deep') };
    const run = start(world);
    const index = await run.scan(pageRoot(ROOT));
    expect(summary(index)[`page:${NESTED}`]?.path).toBe('Guide/Ledger/Sub/deep');
    expect(index.entities.get(`data_source:${DS}`)?.childDatabases).toEqual([nestedDb]);
    expect(index.notes).toEqual([]);
    expect(run.events).toContainEqual(expect.objectContaining({ field: 'database_parent.type', problem: 'inconsistent' }));
  });

  test('cuts long titles at a code point and drops the oldest ancestors past the limit', async () => {
    const ids = [uuid(0x41), uuid(0x42), uuid(0x43), uuid(0x44), uuid(0x45)];
    const title = 'あ'.repeat(200);
    const world: World = {
      pages: Object.fromEntries(ids.map((id, i) => [id, pageObject(id, i === 0 ? WORKSPACE : parentPage(ids[i - 1]), i === 4 ? '' : title)])),
      blocks: Object.fromEntries(ids.slice(0, 4).map((id, i) => [id, [childPage(ids[i + 1], 'x')]])),
    };
    const index = await start(world).scan(pageRoot(ids[0]));
    const deepest = index.pages.get(`page:${ids[4]}`);
    expect(deepest?.title).toBe('');
    expect(deepest?.pathCandidate).toEqual(['あ'.repeat(80), 'あ'.repeat(80), 'あ'.repeat(80), 'あ'.repeat(80), `Untitled (${ids[4].slice(0, 8)})`]);
    expect(index.pages.get(`page:${ids[0]}`)?.title).toBe(title);
    for (const record of index.pages.values()) expect(PageRecordSchema.safeParse(record).success).toBe(true);
    expect(index.notes).toContainEqual({ suffix: 'untitled', key: `page:${ids[4]}` });

    const narrow = await scanSelection(start(world).client, selection(pageRoot(ids[0])), { ...IMPORT_LIMITS, pathBytes: 500 } as unknown as ImportLimits);
    expect(narrow.pages.get(`page:${ids[4]}`)?.pathCandidate).toHaveLength(2);
    expect(narrow.notes).toContainEqual({ suffix: 'path_shortened', key: `page:${ids[4]}` });
  });
});

describe('what cannot be read', () => {
  test.each([
    ['page', [403, 404]],
    ['database', [403, 404]],
    ['data_source', [403, 404]],
  ] as const)('stops when a root %s is refused', async (kind, statuses) => {
    for (const status of statuses) {
      const run = start({ answer: ({ path }) => (path === '/v1/users/me' ? undefined : status) });
      await expect(run.scan({ kind, id: ROOT })).rejects.toMatchObject({ code: 'import.source.unavailable' });
      expect(run.events.filter((event) => event.type === 'shape')).toEqual([]);
    }
  });

  test.each([403, 404])('stops without a shape when the query of a root data source answers %i', async (status) => {
    const world = wiki();
    world.answer = ({ path }) => (path.endsWith('/query') ? status : undefined);
    const run = start(world);
    await expect(run.scan({ kind: 'data_source', id: DS })).rejects.toMatchObject({ code: 'import.source.unavailable' });
    expect(run.events.filter((event) => event.type === 'shape')).toEqual([]);
  });

  test.each([
    ['partial', { object: 'data_source', id: DS }],
    ['in the trash', dataSourceObject(DS, DB, 'Items', { in_trash: true })],
  ])('reports the shape of a root data source that is %s', async (_name, source) => {
    const run = start({ dataSources: { [DS]: source } });
    await expect(run.scan({ kind: 'data_source', id: DS })).rejects.toMatchObject({ code: 'import.source.unavailable' });
    expect(run.events).toContainEqual(expect.objectContaining({ type: 'shape', field: 'object', problem: 'inconsistent' }));
  });

  test('stops on a partial root page', async () => {
    await expect(start({ pages: { [ROOT]: { object: 'page', id: ROOT } } }).scan(pageRoot(ROOT))).rejects.toMatchObject({
      code: 'import.source.unavailable',
    });
  });

  test('notes a child page and a linked database that cannot be read', async () => {
    const world = wiki();
    world.pages = { [ROOT]: world.pages?.[ROOT] as Fixture };
    world.databases = { [DB]: databaseObject(DB, parentPage(ROOT), 'view', []) };
    const index = await start(world).scan(pageRoot(ROOT));
    expect([...index.unreadablePages]).toEqual([CHILD]);
    expect([...index.unreadableDatabases]).toEqual([DB]);
    expect(index.pages.size).toBe(1);
  });

  test('keeps an unreadable data source of a database, and reads the others', async () => {
    const world = twoSources();
    world.dataSources = { [DS]: world.dataSources?.[DS] as Fixture };
    const index = await start(world).scan(pageRoot(ROOT));
    expect(index.entities.get(`data_source:${DS2}`)).toMatchObject({ unreadable: true, title: 'Old' });
    expect(index.pages.has(`data_source:${DS2}`)).toBe(true);
    expect(index.pages.has(`page:${ROW}`)).toBe(true);
  });

  test('stops when the second page of a query fails', async () => {
    const world = wiki();
    world.answer = ({ path, query, body }) => {
      if (!path.endsWith('/query')) return undefined;
      return body?.start_cursor || query.get('start_cursor') ? 403 : list([{ object: 'page', id: ROW }], { has_more: true, next_cursor: 'n' });
    };
    await expect(start(world).scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.read_failed' });
  });

  test('stops on a row that cannot be read or is listed twice', async () => {
    const world = wiki();
    world.pages = { [ROOT]: world.pages?.[ROOT] as Fixture, [CHILD]: world.pages?.[CHILD] as Fixture };
    await expect(start(world).scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.read_failed' });

    const twice = wiki();
    twice.rows = {
      [DS]: [
        { object: 'page', id: ROW },
        { object: 'page', id: ROW },
      ],
    };
    await expect(start(twice).scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.invalid_response' });
  });

  test('reads the original of a synced copy, and marks what is missing from a block tree', async () => {
    const copy = uuid(0x50);
    const original = uuid(0x51);
    const gone = uuid(0x52);
    const toggle = uuid(0x53);
    const partial = uuid(0x54);
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, WORKSPACE, 'a') },
      blocks: {
        [ROOT]: [
          blockObject(copy, 'synced_block', { synced_from: { type: 'block_id', block_id: original } }),
          blockObject(toggle, 'toggle', { rich_text: [] }, { has_children: true }),
          { object: 'block', id: partial },
          blockObject(gone, 'synced_block', { synced_from: { type: 'block_id', block_id: uuid(0x55) } }),
        ],
        [original]: [paragraph(uuid(0x56), 'shared')],
      },
      answer: ({ path }) => (path === `/v1/blocks/${toggle}/children` || path === `/v1/blocks/${uuid(0x55)}/children` ? 404 : undefined),
    };
    const run = start(world);
    const index = await run.scan(pageRoot(ROOT));
    const paths = run.calls.map((call) => call.path);
    expect(paths).toContain(`/v1/blocks/${original}/children`);
    expect(index.entities.get(`page:${ROOT}`)?.blocks.map((block) => block.id)).toEqual([copy, uuid(0x56), toggle, gone]);
    expect([...index.blockOwners.keys()]).toEqual(expect.arrayContaining([toggle, partial, uuid(0x55)]));
  });

  test('reads the sections of meeting notes and does not follow blocks in the trash', async () => {
    const meeting = uuid(0x60);
    const section = uuid(0x61);
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, WORKSPACE, 'a') },
      blocks: {
        [ROOT]: [
          blockObject(meeting, 'meeting_notes', { children: { summary_block_id: section } }, { has_children: true }),
          childPage(CHILD, 'x'),
          paragraph(uuid(0x62), 'gone', { in_trash: true }),
        ],
        [section]: [paragraph(uuid(0x63), 'summary')],
      },
    };
    const index = await start(world).scan(pageRoot(ROOT));
    expect(index.entities.get(`page:${ROOT}`)?.blocks.map((block) => block.id)).toEqual([meeting, uuid(0x63), CHILD]);
  });

  test('reads the sections of meeting notes as summary, notes and transcript, however they are listed', async () => {
    const meeting = uuid(0x60);
    const [summaryId, notesId, transcriptId] = [uuid(0x61), uuid(0x62), uuid(0x63)];
    const world: World = {
      pages: { [ROOT]: pageObject(ROOT, WORKSPACE, 'a') },
      blocks: {
        [ROOT]: [
          blockObject(meeting, 'meeting_notes', { children: { transcript_block_id: transcriptId, notes_block_id: notesId, summary_block_id: summaryId } }),
        ],
        [summaryId]: [paragraph(uuid(0x64), 'summary')],
        [notesId]: [paragraph(uuid(0x65), 'notes')],
        [transcriptId]: [paragraph(uuid(0x66), 'transcript')],
      },
    };
    const index = await start(world).scan(pageRoot(ROOT));
    expect(index.entities.get(`page:${ROOT}`)?.blocks.map((block) => block.id)).toEqual([meeting, uuid(0x64), uuid(0x65), uuid(0x66)]);
  });

  test('stops on a block that does not say whether it has children', async () => {
    const world = wiki();
    world.blocks = { [ROOT]: [{ ...paragraph(uuid(0x10), 'a'), has_children: undefined }] };
    await expect(start(world).scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.invalid_response' });
  });

  test.each([
    ['database', 'title'],
    ['database', 'description'],
    ['data_source', 'title'],
    ['data_source', 'description'],
  ])('stops on a %s whose %s is not a list instead of dropping it', async (kind, field) => {
    const world = wiki();
    const objects = (kind === 'database' ? world.databases : world.dataSources) as Record<string, Fixture>;
    const id = kind === 'database' ? DB : DS;
    objects[id] = { ...objects[id], [field]: 'lost text' };
    const run = start(world);
    await expect(run.scan(pageRoot(ROOT))).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(run.events).toContainEqual(expect.objectContaining({ type: 'shape', field, problem: 'type' }));
  });

  test.each([
    ['a folder', { markdown: '<folder url="x">', truncated: false, unknown_block_ids: [] }, 'unverified', 'markdown.folder'],
    ['a truncated answer', { markdown: '', truncated: true, unknown_block_ids: [] }, 'unchecked', 'markdown.truncated'],
    ['a block the walk did not see', { markdown: '', truncated: false, unknown_block_ids: [uuid(0x70)] }, 'unchecked', 'markdown.truncated'],
    ['an answer without the truncation flag', { markdown: '', unknown_block_ids: [] }, 'unchecked', 'markdown.truncated'],
    ['an answer without the unknown blocks', { markdown: '', truncated: false }, 'unchecked', 'markdown.truncated'],
    ['only blocks the walk saw', { markdown: '', truncated: false, unknown_block_ids: [uuid(0x10)] }, 'none', undefined],
  ])('tells the folder state from %s', async (_name, markdown, folder, field) => {
    const world = wiki();
    world.markdown = { [ROOT]: markdown };
    const run = start(world);
    const index = await run.scan(pageRoot(ROOT));
    expect(index.entities.get(`page:${ROOT}`)?.folder).toBe(folder);
    const reported = run.events.filter((event) => event.type === 'shape').map((event) => event.field);
    expect(reported).toEqual(field ? [field] : []);
  });

  test.each([400, 403, 404])('leaves the folder unchecked when the Markdown request answers %i', async (status) => {
    const world = wiki();
    world.answer = ({ path }) => (path.endsWith('/markdown') ? status : undefined);
    const index = await start(world).scan(pageRoot(ROOT));
    expect(index.entities.get(`page:${ROOT}`)?.folder).toBe('unchecked');
  });
});

describe('property values', () => {
  const relation = (n: number) => ({ object: 'property_item', type: 'relation', id: 'r', relation: { id: uuid(n) } });
  const withProperties = (): World => {
    const world = wiki();
    const properties = {
      Name: titleValue('Room key'),
      Related: { id: 'r', type: 'relation', relation: [{ id: uuid(0x80) }], has_more: true },
      Sum: { id: 'f', type: 'formula', formula: { type: 'number', number: 1.5 } },
      File: { id: 'a', type: 'files', files: [{ name: 'a.png', type: 'file', file: { url: 'https://x.amazonaws.com/a.png?X-Amz-Signature=secret' } }] },
      Gone: { id: 'g', type: 'rollup', rollup: { type: 'number', number: 3 } },
    };
    world.pages = { ...world.pages, [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', { properties }) };
    world.answer = ({ path, query }) => {
      if (path.endsWith('/properties/f')) return { object: 'property_item', type: 'formula', id: 'f', formula: { type: 'number', number: 2 } };
      if (path.endsWith('/properties/g')) return 404;
      if (!path.endsWith('/properties/r')) return undefined;
      const last = query.get('start_cursor') !== null;
      return list([relation(last ? 0x81 : 0x80)], { property_item: { id: 'r', type: 'relation' }, has_more: !last, next_cursor: last ? null : 'n' });
    };
    return world;
  };

  test('reads long and computed values in full and keeps no signature', async () => {
    const index = await start(withProperties()).scan(pageRoot(ROOT));
    const row = index.entities.get(`page:${ROW}`);
    expect(row?.properties.get('r')).toMatchObject({ relation: [{ id: uuid(0x80) }, { id: uuid(0x81) }] });
    expect(row?.properties.get('f')).toMatchObject({ formula: { type: 'number' } });
    expect([...(row?.incomplete ?? [])]).toEqual(['g']);
    expect(JSON.stringify([...(row?.properties.values() ?? [])])).not.toContain('secret');
  });

  test('gathers a rollup of an array from its items', async () => {
    const world = wiki();
    world.pages = {
      ...world.pages,
      [ROW]: pageObject(ROW, parentDataSource(DS), 'Room key', {
        properties: { Name: titleValue('Room key'), Up: { id: 'u', type: 'rollup', rollup: { type: 'array', array: [] } } },
      }),
    };
    world.answer = ({ path }) =>
      path.endsWith('/properties/u')
        ? list([{ object: 'property_item', type: 'title', id: 'title', title: rt('a')[0] }], {
            property_item: { id: 'u', type: 'rollup', rollup: { type: 'unsupported', unsupported: {} } },
          })
        : undefined;
    const index = await start(world).scan(pageRoot(ROOT));
    const row = index.entities.get(`page:${ROW}`);
    expect(row?.properties.get('u')).toMatchObject({ rollup: { type: 'array', array: [{ type: 'title', title: rt('a') }] } });
    expect([...(row?.incomplete ?? [])]).toEqual(['u']);
  });
});

describe('reading again', () => {
  const run = async (change: (world: World) => void) => {
    const world = wiki();
    const context = start(world);
    const index = await context.scan(pageRoot(ROOT));
    change(context.world);
    await verifySelection(context.client, selection(pageRoot(ROOT)), index, IMPORT_LIMITS);
    return context;
  };

  test('passes on an unchanged source without asking for the Markdown again', async () => {
    const context = await run(() => {});
    expect(context.calls.filter((call) => call.path.endsWith('/markdown'))).toHaveLength(3);
    expect(context.events).toContainEqual({ type: 'phase', phase: 'verify' });
  });

  test.each([
    ['a block', (world: World) => Object.assign(world.blocks as object, { [ROOT]: [paragraph(uuid(0x10), 'changed')] })],
    ['a page field', (world: World) => Object.assign(world.pages as object, { [CHILD]: pageObject(CHILD, parentPage(ROOT), 'Renamed') })],
    ['the rows', (world: World) => Object.assign(world.rows as object, { [DS]: [] })],
    ['the connection', (world: World) => Object.assign(world, { me: { object: 'user', id: uuid(0xb1), bot: {} } })],
    ['a child that disappears', (world: World) => Object.assign(world, { pages: { [ROOT]: world.pages?.[ROOT], [ROW]: world.pages?.[ROW] } })],
  ])('sees %s that changed', async (_name, change) => {
    await expect(run(change)).rejects.toMatchObject({ code: 'import.source.changed' });
  });

  test('ignores a new signature of the same file', async () => {
    const file = (signature: string) =>
      blockObject(uuid(0x10), 'file', {
        type: 'file',
        file: { url: `https://x.amazonaws.com/a.pdf?X-Amz-Signature=${signature}`, expiry_time: signature },
      });
    const world = wiki();
    world.blocks = { [ROOT]: [file('one')] };
    world.pages = { [ROOT]: world.pages?.[ROOT] as Fixture };
    const context = start(world);
    const index = await context.scan(pageRoot(ROOT));
    context.world.blocks = { [ROOT]: [file('two')] };
    await expect(verifySelection(context.client, selection(pageRoot(ROOT)), index, IMPORT_LIMITS)).resolves.toBeUndefined();
  });
});

describe('people', () => {
  const read = async (world: World) => {
    const person = await readPerson(start(world).client, uuid(0xa1));
    expect(PersonRecordSchema.safeParse(person).success).toBe(true);
    return person;
  };

  test('claims the name and the email', async () => {
    const person = await read({ users: { [uuid(0xa1)]: { object: 'user', id: uuid(0xa1), name: 'Test User', person: { email: 'user@example.com' } } } });
    expect(person).toMatchObject({ displayName: 'Test User', email: 'user@example.com', missingAttributes: [{ field: 'username' }] });
  });

  test.each([
    ['a refused user', { answer: ({ path }) => (path.startsWith('/v1/users/') ? 403 : undefined) } as World],
    ['a blank name', { users: { [uuid(0xa1)]: { object: 'user', id: uuid(0xa1), name: ' ' } } } as World],
  ])('keeps %s under its id', async (_name, world) => {
    const person = await read(world);
    expect(person.displayName).toBe(`Notion user ${uuid(0xa1)}`);
    expect(person.missingAttributes.map((missing) => missing.field)).toEqual(['displayName', 'email', 'username']);
  });
});

test('keys every index entry by kind and id', async () => {
  const index = await start(wiki()).scan(pageRoot(ROOT));
  const keys: EntityKey[] = [...index.entities.keys()].sort();
  expect(keys).toEqual([`data_source:${DS}`, `database:${DB}`, `page:${ROOT}`, `page:${CHILD}`, `page:${ROW}`].sort());
});
