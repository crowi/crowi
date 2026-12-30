/**
 * Walks the selected pages, databases and data sources, and keeps a compact index of them: metadata, property values,
 * the shape of each block tree and a digest to compare later reads with. Bodies, raw responses and signed URLs are not
 * kept. The walk keeps its own stacks, so the depth of the source does not grow the call stack.
 */
import { createHash } from 'node:crypto';

import {
  canonicalJson,
  encodeBundleRef,
  type ImportLimits,
  type ImportSourceFailureCode,
  ImportSourceFailureError,
  IndexBudget,
  indexEntryCharge,
  type JsonValue,
  NumberLiteral,
  type PageRecord,
  type PersonRecord,
  SourceHttpError,
  sha256Hex,
  urlCarriesCredential,
} from '@crowi/import-contract';

import type { Json, NotionClient, NotionSelection, Principal, PropertyResponse } from './client';
import type { PropertyColumn, PropertyValue } from './properties';
import { redactText } from './text';
import type { BlockNode, EntityKey, EntityKind, NotionBlock } from './types';

export type ParentKind = EntityKind | 'block' | 'workspace' | 'unknown';

export interface ParentRef {
  kind: ParentKind;
  id: string | null;
}

export interface BlockRef {
  id: string;
  /** The block or page that holds it. */
  parentId: string;
  order: number;
  type: string;
}

/** What the folder check of a page found: `unverified` has a folder, `unchecked` could not be told. */
export type FolderState = 'none' | 'unverified' | 'unchecked';

export interface EntityMeta {
  kind: EntityKind;
  id: string;
  /** As the response states it. */
  parent: ParentRef;
  /** The entity it was found under; `null` for a root that was only reached as a root. */
  via: EntityKey | null;
  /** Found through the content of a synced block, which another place owns. */
  viaBorrowed: boolean;
  /** Without URLs that carry credentials, and well formed. */
  title: string;
  /** The title differs from the one of the source because of that. */
  titleChanged: boolean;
  url?: string;
  creatorId: string | null;
  editorId: string | null;
  createdAt: string | null;
  editedAt: string | null;

  /** Pages: values by property id, with the address of hosted files cut to its path. */
  properties: ReadonlyMap<string, PropertyValue>;
  /** Pages: the name of each property by id. */
  propertyNames: ReadonlyMap<string, string>;
  incomplete: ReadonlySet<string>;
  /** Pages: the digest of the block tree, to compare the read for the body with. */
  treeDigest: string;
  archived: boolean;
  icon: boolean;
  cover: boolean;
  folder: FolderState;
  blocks: readonly BlockRef[];

  /** Databases. */
  sources: readonly { id: string; name: string }[];
  /** Databases and data sources: rich text arrays. */
  titleText: readonly unknown[];
  description: readonly unknown[];

  /** Data sources. */
  databaseId: string | null;
  columns: readonly PropertyColumn[];
  rowIds: readonly string[];
  /** The databases a wiki data source lists. */
  childDatabases: readonly string[];
  unreadable: boolean;

  digest: string;
}

export type ScanNote =
  | { suffix: 'missing_parent'; key: EntityKey }
  | { suffix: 'outside_selection'; id: string }
  | { suffix: 'path_shortened'; key: EntityKey }
  | { suffix: 'untitled'; key: EntityKey };

export interface BlockOwner {
  key: EntityKey;
  borrowed: boolean;
}

export interface NotionIndex {
  entities: ReadonlyMap<EntityKey, EntityMeta>;
  /** The page records, by the entity each is made from. */
  pages: ReadonlyMap<EntityKey, PageRecord>;
  principal: Principal;
  /** Child pages and databases the connection cannot read, which are shown as notices. */
  unreadablePages: ReadonlySet<string>;
  unreadableDatabases: ReadonlySet<string>;
  blockOwners: ReadonlyMap<string, BlockOwner>;
  notes: readonly ScanNote[];
}

const fail = (code: ImportSourceFailureCode): ImportSourceFailureError => new ImportSourceFailureError(code);

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof NumberLiteral);

const statusIn = (error: unknown, statuses: readonly number[]): boolean =>
  error instanceof SourceHttpError && error.status !== null && statuses.includes(error.status);

const entityKey = (kind: EntityKind, id: string): EntityKey => `${kind}:${id}`;

export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const wellFormed = (text: string): string => text.replace(/\p{Cs}/gu, '\uFFFD');

export const plainText = (value: unknown): string =>
  Array.isArray(value) ? value.map((item) => (isObject(item) && typeof item.plain_text === 'string' ? item.plain_text : '')).join('') : '';

/** A title or description: absent is empty, and any other shape stops the run rather than dropping the text. */
const richArray = (client: NotionClient, request: 'databases.get' | 'data_sources.get', field: 'title' | 'description', value: unknown): readonly unknown[] =>
  value === undefined || value === null ? [] : client.asArray(request, field, value);

/** The URL of the source kept in a record: https and free of credentials. */
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || urlCarriesCredential(value)) return undefined;
  return URL.parse(value)?.protocol === 'https:' ? value : undefined;
}

/** A hosted file address without its query, which holds the signature; a URL with userinfo is dropped whole. */
function bareAddress(address: string): string {
  const url = URL.parse(address);
  if (url === null || url.username !== '' || url.password !== '') return 'about:blank';
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** A copy of a property value without the signature of any hosted file in it. */
function withoutSignatures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSignatures);
  if (!isObject(value)) return value;
  const copy = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutSignatures(item)]));
  if (value.type === 'file' && isObject(value.file) && typeof value.file.url === 'string') copy.file = { url: bareAddress(value.file.url) };
  return copy;
}

/** The value as it is compared: exact numbers as text, well formed strings, and nothing that changes by expiry alone. */
function comparable(value: unknown, key = ''): JsonValue {
  if (value instanceof NumberLiteral) return value.text;
  if (typeof value === 'string') {
    const signed = key === 'url' && /^https?:\/\//i.test(value) && urlCarriesCredential(value);
    return wellFormed(signed ? value.split(/[?#]/, 1)[0] : value);
  }
  if (Array.isArray(value)) return value.map((item) => comparable(item));
  if (!isObject(value)) return value === undefined ? null : (value as JsonValue);
  const hosted = value.type === 'file' && isObject(value.file);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([name, item]) => {
        if (hosted && name === 'file') {
          const lasting = Object.entries(item as Json).filter(([part]) => part !== 'url' && part !== 'expiry_time');
          return [name, comparable(Object.fromEntries(lasting))];
        }
        return [wellFormed(name), comparable(item, name)];
      }),
  );
}

class Digest {
  private readonly hash = createHash('sha256');

  constructor(private readonly limits: ImportLimits) {}

  add(value: unknown): this {
    this.hash.update(canonicalJson(comparable(value), this.limits.lineBytes, this.limits.manifestJsonNodes));
    this.hash.update('\n');
    return this;
  }

  done(): string {
    return this.hash.digest('hex');
  }
}

// --- block trees -------------------------------------------------------------

/** Who is being read: what a failure to read it means depends on it. */
export type Role = 'root' | 'row' | 'child';

export interface BlockTree {
  nodes: readonly BlockNode[];
  /** In reading order. */
  blocks: readonly BlockRef[];
  /** The ids of every node, unreadable ones included, and whether another place owns it. */
  owned: ReadonlyMap<string, boolean>;
  /** Child pages and databases in reading order. */
  children: readonly { kind: 'page' | 'database'; id: string; borrowed: boolean }[];
  digest: string;
}

interface Chain {
  id: string;
  up: Chain | null;
}

interface Listing {
  target: string;
  into: BlockNode[];
  chain: Chain | null;
  borrowed: boolean;
  /** The statuses that leave the content unreadable instead of stopping the run. */
  tolerate: readonly number[];
  /** The original of a synced copy, read when the copy lists nothing. */
  original?: string;
}

const inChain = (chain: Chain | null, id: string): boolean => {
  for (let link = chain; link; link = link.up) if (link.id === id) return true;
  return false;
};

const MEETING_SECTIONS: readonly string[] = ['summary_block_id', 'notes_block_id', 'transcript_block_id'];

/** The sections of meeting notes in reading order, whatever order the response lists them in. */
function meetingSections(client: NotionClient, children: Json): string[] {
  const names = [...MEETING_SECTIONS, ...Object.keys(children).filter((name) => !MEETING_SECTIONS.includes(name))];
  return names
    .filter((name) => children[name] !== undefined && children[name] !== null)
    .map((name) => client.asId('blocks.children', 'block.meeting_notes', children[name]));
}

/** The whole block tree of a page, following synced copies and the sections of meeting notes. */
export async function readBlockTree(client: NotionClient, pageId: string, role: Role, budget: IndexBudget): Promise<BlockTree> {
  const nodes: BlockNode[] = [];
  const borrowed = new Set<BlockNode>();
  const pending: Listing[] = [{ target: pageId, into: nodes, chain: null, borrowed: false, tolerate: role === 'root' ? [403, 404] : [400, 404] }];

  const place = (listing: Listing, node: BlockNode): void => {
    listing.into.push(node);
    if (listing.borrowed) borrowed.add(node);
  };

  while (pending.length > 0) {
    const listing = pending.pop() as Listing;
    if (inChain(listing.chain, listing.target)) throw client.invalid('blocks.children', 'results[].id', 'string', 'inconsistent', listing.target);
    const chain = { id: listing.target, up: listing.chain };
    const next: Listing[] = [];
    let listed = 0;
    try {
      for await (const results of client.children(listing.target)) {
        listed += results.length;
        for (const element of results) {
          if (element.object !== 'block') throw client.invalid('blocks.children', 'results[].object', 'string', 'enum', element.object);
          const id = client.asId('blocks.children', 'results[].id', element.id);
          budget.charge(indexEntryCharge(id, id));
          if (element.type === undefined && Object.keys(element).every((name) => name === 'object' || name === 'id')) {
            place(listing, { kind: 'unreadable', id });
            continue;
          }
          const type = client.asString('blocks.children', 'results[].type', element.type);
          if (element.in_trash === true) continue;
          // Required: reading a missing flag as `false` would drop the content under the block.
          const hasChildren = client.asBoolean('blocks.children', 'results[]', element.has_children);
          const children: BlockNode[] = [];
          place(listing, { kind: 'block', block: element as NotionBlock, children });
          // Their content is read when the page or database itself is read.
          if (type === 'child_page' || type === 'child_database') continue;

          const payload = isObject(element[type]) ? (element[type] as Json) : {};
          const sub = (target: string, extra: Partial<Listing> = {}): void => {
            next.push({ target, into: children, chain, borrowed: listing.borrowed, tolerate: [400, 404], ...extra });
          };
          const syncedFrom = type === 'synced_block' && isObject(payload.synced_from) ? payload.synced_from : null;
          if (syncedFrom) {
            const original = client.asId('blocks.children', 'synced_block.children', syncedFrom.block_id);
            if (hasChildren) sub(id, { original });
            else {
              client.shape('blocks.children', 'synced_block.children', 'array', 'inconsistent', undefined);
              sub(original, { borrowed: true, tolerate: [400, 403, 404] });
            }
            continue;
          }
          const sections = type === 'meeting_notes' && isObject(payload.children) ? meetingSections(client, payload.children) : [];
          if (sections.length > 0) for (const section of sections) sub(section, { tolerate: [400, 403, 404] });
          else if (hasChildren) sub(id);
        }
      }
      if (listed === 0 && listing.original !== undefined) {
        client.shape('blocks.children', 'synced_block.children', 'array', 'inconsistent', []);
        next.push({ target: listing.original, into: listing.into, chain, borrowed: true, tolerate: [400, 403, 404] });
      }
    } catch (error) {
      if (!statusIn(error, listing.tolerate)) throw error;
      if (listing.target === pageId && role === 'root') throw fail('import.source.unavailable');
      if (listing.target === pageId && role === 'row') throw fail('import.source.read_failed');
      budget.charge(indexEntryCharge(listing.target));
      place(listing, { kind: 'unreadable', id: listing.target });
    }
    for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]);
  }

  return describeTree(client, pageId, nodes, borrowed, budget);
}

function describeTree(client: NotionClient, pageId: string, nodes: readonly BlockNode[], borrowed: ReadonlySet<BlockNode>, budget: IndexBudget): BlockTree {
  const blocks: BlockRef[] = [];
  const owned = new Map<string, boolean>();
  const children: BlockTree['children'][number][] = [];
  const digest = new Digest(client.limits);
  const stack: { node: BlockNode; parentId: string; order: number }[] = [];
  const push = (list: readonly BlockNode[], parentId: string): void => {
    for (let i = list.length - 1; i >= 0; i--) stack.push({ node: list[i], parentId, order: i });
  };
  push(nodes, pageId);
  while (stack.length > 0) {
    const { node, parentId, order } = stack.pop() as (typeof stack)[number];
    const id = node.kind === 'block' ? client.asId('blocks.children', 'results[].id', node.block.id) : node.id;
    const elsewhere = borrowed.has(node);
    // A block read in its own place as well as through a synced copy belongs to its own place.
    owned.set(id, (owned.get(id) ?? true) && elsewhere);
    if (node.kind === 'unreadable') {
      digest.add(['unreadable', id, parentId, order]);
      continue;
    }
    const { type, has_children, last_edited_time } = node.block;
    budget.charge(indexEntryCharge(id, parentId, type));
    blocks.push({ id, parentId, order, type });
    digest.add([id, parentId, order, type, has_children ?? false, last_edited_time ?? null, node.block[type] ?? null]);
    if (type === 'child_page' || type === 'child_database') children.push({ kind: type === 'child_page' ? 'page' : 'database', id, borrowed: elsewhere });
    push(node.children, id);
  }
  return { nodes, blocks, owned, children, digest: digest.done() };
}

// --- properties --------------------------------------------------------------

export interface PageProperties {
  values: Map<string, PropertyValue>;
  /** The values with the addresses of hosted files as answered: to download from, never to keep. */
  raw: Map<string, PropertyValue>;
  names: Map<string, string>;
  incomplete: Set<string>;
  /** The values as they are compared, without the results of formulas and rollups, which change with time alone. */
  compared: unknown[];
}

const manyMentions = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.filter((item) => isObject(item) && item.type === 'mention' && isObject(item.mention) && ['page', 'user'].includes(item.mention.type as string))
    .length >= 25;

/** Whether the value in the page response may be cut short. */
function needsItems(value: Json): boolean {
  const type = value.type as string;
  if (type === 'formula' || type === 'rollup') return true;
  if (type === 'relation') return value.has_more === true;
  if (type === 'people') return Array.isArray(value.people) && value.people.length >= 25;
  return (type === 'title' || type === 'rich_text') && manyMentions(value[type]);
}

/** A rolled up item in the form of a property value. */
function itemValue(client: NotionClient, item: Json): Json {
  const type = client.asString('pages.properties', 'results[].type', item.type);
  const payload = item[type];
  const list = ['title', 'rich_text', 'people', 'relation'].includes(type) && payload !== null && !Array.isArray(payload);
  return { type, [type]: list ? [payload] : payload };
}

function assemble(client: NotionClient, type: string, response: PropertyResponse): { value: Json; incomplete: boolean } {
  const request = 'pages.properties';
  if (response.kind === 'item') {
    const { item } = response;
    if (item.type !== type) throw client.invalid(request, 'property_item.type', 'string', 'enum', item.type);
    if (type === 'formula') return { value: { type, formula: item.formula }, incomplete: false };
    if (type === 'rollup') return { value: { type, rollup: item.rollup }, incomplete: false };
    return { value: itemValue(client, item), incomplete: false };
  }

  const { items, propertyItem } = response;
  if (propertyItem.type !== type) throw client.invalid(request, 'property_item.type', 'string', 'enum', propertyItem.type);
  if (type !== 'rollup') {
    for (const item of items) if (item.type !== type) throw client.invalid(request, 'results[].type', 'string', 'enum', item.type);
    if (type === 'formula') {
      if (items.length !== 1) throw client.invalid(request, 'results', 'array', 'inconsistent', items);
      return { value: { type, formula: items[0].formula }, incomplete: false };
    }
    return { value: { type, [type]: items.map((item) => item[type]) }, incomplete: false };
  }

  const rollup = client.asObject(request, 'property_item.rollup', propertyItem.rollup);
  const kind = client.asString(request, 'property_item.rollup', rollup.type);
  if (kind === 'number' || kind === 'date') return { value: { type, rollup: { type: kind, [kind]: rollup[kind] } }, incomplete: false };
  // Items listed for an unsupported function are kept, and the value is marked as partial.
  if (kind === 'array' || (kind === 'unsupported' && items.length > 0)) {
    return { value: { type, rollup: { type: 'array', array: items.map((item) => itemValue(client, item)) } }, incomplete: kind === 'unsupported' };
  }
  if (kind === 'unsupported' || kind === 'incomplete') return { value: { type, rollup: { type: 'unsupported' } }, incomplete: false };
  throw client.invalid(request, 'property_item.rollup', 'string', 'enum', kind);
}

/** The values of a page's properties, read in full where the page response may hold only a part. */
export async function readProperties(client: NotionClient, pageId: string, properties: unknown): Promise<PageProperties> {
  const values = new Map<string, PropertyValue>();
  const raw = new Map<string, PropertyValue>();
  const names = new Map<string, string>();
  const incomplete = new Set<string>();
  const compared: [string, unknown][] = [];
  for (const [name, entry] of Object.entries(client.asObject('pages.get', 'properties', properties))) {
    const property = client.asObject('pages.get', 'properties', entry);
    const id = client.asString('pages.get', 'properties[].id', property.id);
    let value: Json = typeof property.type === 'string' ? property : { id, type: 'shape_mismatch' };
    if (needsItems(value)) {
      try {
        const full = assemble(client, value.type as string, await client.property(pageId, id));
        value = { ...full.value, id };
        if (full.incomplete) incomplete.add(id);
      } catch (error) {
        if (!statusIn(error, [400, 404])) throw error;
        incomplete.add(id);
      }
    }
    const type = value.type as string;
    compared.push([id, type === 'formula' || type === 'rollup' ? { type } : value]);
    names.set(id, name);
    raw.set(id, value as PropertyValue);
    values.set(id, withoutSignatures(value) as PropertyValue);
  }
  compared.sort(([a], [b]) => compareText(a, b));
  return { values, raw, names, incomplete, compared };
}

const titleOf = (properties: ReadonlyMap<string, PropertyValue>): string => {
  for (const value of properties.values()) if (value.type === 'title') return plainText(value.title);
  return '';
};

// --- objects -----------------------------------------------------------------

const PARENT_KINDS = { page_id: 'page', database_id: 'database', data_source_id: 'data_source', block_id: 'block' } as const;

type ObjectRequest = 'pages.get' | 'databases.get' | 'data_sources.get';

function parseParent(client: NotionClient, request: ObjectRequest, value: unknown): ParentRef {
  const parent = client.asObject(request, 'parent.type', value);
  const type = client.asString(request, 'parent.type', parent.type);
  if (type === 'workspace') return { kind: 'workspace', id: null };
  if (type === 'agent_id') return { kind: 'unknown', id: null };
  if (!Object.prototype.hasOwnProperty.call(PARENT_KINDS, type)) throw client.invalid(request, 'parent.type', 'string', 'enum', type);
  return { kind: PARENT_KINDS[type as keyof typeof PARENT_KINDS], id: client.asId(request, 'parent.type', parent[type]) };
}

type Common = Pick<EntityMeta, 'creatorId' | 'editorId' | 'createdAt' | 'editedAt' | 'url'>;

/** Whether the object has an icon and a cover, which are not imported. */
function setDecorations(meta: EntityMeta, object: Json): void {
  meta.icon = object.icon !== undefined && object.icon !== null;
  meta.cover = object.cover !== undefined && object.cover !== null;
}

/** A title as a record and a link may hold it. */
function setTitle(meta: EntityMeta, title: string): void {
  meta.title = redactText(wellFormed(title));
  meta.titleChanged = meta.title !== title;
}

function commonOf(client: NotionClient, request: ObjectRequest, object: Json): Common {
  const user = (field: 'created_by.id' | 'last_edited_by.id', value: unknown): string | null =>
    isObject(value) && value.id !== undefined ? client.asId(request, field, value.id) : null;
  const time = (field: 'created_time' | 'last_edited_time', value: unknown): string | null =>
    value === undefined || value === null ? null : client.asString(request, field, value);
  return {
    creatorId: user('created_by.id', object.created_by),
    editorId: user('last_edited_by.id', object.last_edited_by),
    createdAt: time('created_time', object.created_time),
    editedAt: time('last_edited_time', object.last_edited_time),
    url: safeUrl(object.url),
  };
}

const emptyMeta = (kind: EntityKind, id: string): EntityMeta => ({
  kind,
  id,
  parent: { kind: 'unknown', id: null },
  via: null,
  viaBorrowed: false,
  title: '',
  titleChanged: false,
  propertyNames: new Map(),
  treeDigest: '',
  creatorId: null,
  editorId: null,
  createdAt: null,
  editedAt: null,
  properties: new Map(),
  incomplete: new Set(),
  archived: false,
  icon: false,
  cover: false,
  folder: 'none',
  blocks: [],
  sources: [],
  titleText: [],
  description: [],
  databaseId: null,
  columns: [],
  rowIds: [],
  childDatabases: [],
  unreadable: false,
  digest: '',
});

interface Task {
  kind: EntityKind;
  id: string;
  via: EntityKey | null;
  borrowed: boolean;
  role: Role;
  /** The name a database lists for its data source. */
  name?: string;
}

class Scan {
  readonly entities = new Map<EntityKey, EntityMeta>();
  readonly unreadablePages = new Set<string>();
  readonly unreadableDatabases = new Set<string>();
  readonly blockOwners = new Map<string, BlockOwner>();
  private readonly budget: IndexBudget;
  private readonly stack: Task[] = [];
  private readonly rootKeys: ReadonlySet<EntityKey>;

  constructor(
    private readonly client: NotionClient,
    private readonly selection: NotionSelection,
    private readonly limits: ImportLimits,
    /** The folder check costs one request a page and is not repeated when the source is read again. */
    private readonly folders: boolean,
  ) {
    this.budget = new IndexBudget(limits.indexBudgetBytes);
    this.rootKeys = new Set(selection.roots.map((root) => entityKey(root.kind, root.id)));
  }

  async run(): Promise<void> {
    const roots = [...this.selection.roots].sort((a, b) => compareText(entityKey(a.kind, a.id), entityKey(b.kind, b.id)));
    this.push(roots.map((root) => ({ kind: root.kind, id: root.id, via: null, borrowed: false, role: 'root' })));
    while (this.stack.length > 0) await this.visit(this.stack.pop() as Task);
  }

  /** Puts `tasks` on the stack so that they are read in the order given. */
  private push(tasks: readonly Task[]): void {
    for (let i = tasks.length - 1; i >= 0; i--) {
      this.budget.charge(indexEntryCharge(tasks[i].id, tasks[i].via ?? ''));
      this.stack.push(tasks[i]);
    }
  }

  private async visit(task: Task): Promise<void> {
    const key = entityKey(task.kind, task.id);
    const found = this.entities.get(key);
    if (found) {
      if (task.via !== null && !this.lentToSelected(task, found) && (found.via === null || (found.viaBorrowed && !task.borrowed))) {
        found.via = task.via;
        found.viaBorrowed = task.borrowed;
      }
      return;
    }
    const role = this.rootKeys.has(key) ? 'root' : task.role;
    // A row is asked for again even after it was found unreadable as a child: a row that cannot be read stops the run.
    if (task.kind === 'page' && role !== 'row' && this.unreadablePages.has(task.id)) return;
    if (task.kind === 'database' && this.unreadableDatabases.has(task.id)) return;
    if (task.kind === 'page') await this.page(task, role);
    else if (task.kind === 'database') await this.database(task, role);
    else await this.dataSource(task, role);
  }

  /**
   * Borrowed content gives no parent to what was selected, or to the database page that stands for a selected data source:
   * the borrower may be its own descendant, and the two would then be each other's parent.
   */
  private lentToSelected(task: Task, meta: EntityMeta): boolean {
    if (!task.borrowed) return false;
    if (this.rootKeys.has(entityKey(meta.kind, meta.id))) return true;
    return meta.kind === 'database' && meta.sources.length === 1 && this.rootKeys.has(entityKey('data_source', meta.sources[0].id));
  }

  private add(task: Task, meta: EntityMeta): void {
    const lent = this.lentToSelected(task, meta);
    meta.via = lent ? null : task.via;
    meta.viaBorrowed = !lent && task.borrowed;
    this.budget.charge(
      indexEntryCharge(
        meta.id,
        meta.title,
        meta.url ?? '',
        JSON.stringify([...meta.properties.values(), meta.titleText, meta.description, meta.columns, meta.sources]),
        ...meta.rowIds,
        ...meta.childDatabases,
      ),
    );
    this.entities.set(entityKey(meta.kind, meta.id), meta);
  }

  /** A page that cannot be read stops the run when it was asked for or listed as a row, and is noted otherwise. */
  private skipPage(task: Task, role: Role): void {
    if (role === 'root') {
      this.client.shape('pages.get', 'object', 'object', 'inconsistent', {});
      throw fail('import.source.unavailable');
    }
    if (role === 'row') {
      this.client.shape('data_sources.query', 'results[].id', 'string', 'inconsistent', task.id);
      throw fail('import.source.read_failed');
    }
    this.unreadablePages.add(task.id);
  }

  private async page(task: Task, role: Role): Promise<void> {
    const { client } = this;
    let page: Json;
    try {
      page = await client.page(task.id);
    } catch (error) {
      if (role === 'root' && statusIn(error, [403, 404])) throw fail('import.source.unavailable');
      if (role === 'child' && statusIn(error, [404])) return this.skipPage(task, role);
      throw error;
    }
    if (page.parent === undefined || page.properties === undefined || page.in_trash === true) return this.skipPage(task, role);

    const meta = emptyMeta('page', task.id);
    Object.assign(meta, commonOf(client, 'pages.get', page));
    meta.parent = parseParent(client, 'pages.get', page.parent);
    meta.archived = page.is_archived === undefined ? false : client.asBoolean('pages.get', 'is_archived', page.is_archived);
    setDecorations(meta, page);
    const properties = await readProperties(client, task.id, page.properties);
    meta.properties = properties.values;
    meta.propertyNames = properties.names;
    meta.incomplete = properties.incomplete;
    setTitle(meta, titleOf(properties.values));

    const tree = await readBlockTree(client, task.id, role, this.budget);
    meta.blocks = tree.blocks;
    meta.treeDigest = tree.digest;
    const key = entityKey('page', task.id);
    for (const [id, borrowed] of tree.owned) {
      const owner = this.blockOwners.get(id);
      if (!owner || (owner.borrowed && !borrowed)) this.blockOwners.set(id, { key, borrowed });
    }
    meta.digest = new Digest(this.limits)
      .add([meta.parent, meta.creatorId, meta.editorId, meta.createdAt, meta.editedAt, meta.url ?? null, meta.archived, meta.icon, meta.cover])
      .add(properties.compared)
      .add(tree.digest)
      .done();
    if (this.folders) meta.folder = await this.folderState(task.id, tree);
    this.add(task, meta);
    this.push(tree.children.map((child) => ({ kind: child.kind, id: child.id, via: key, borrowed: child.borrowed, role: 'child' })));
  }

  private async folderState(pageId: string, tree: BlockTree): Promise<FolderState> {
    const { client } = this;
    let response: Awaited<ReturnType<NotionClient['pageMarkdown']>>;
    try {
      response = await client.pageMarkdown(pageId);
    } catch (error) {
      if (statusIn(error, [400, 403, 404])) return 'unchecked';
      throw error;
    }
    if (response.markdown.includes('<folder ')) {
      client.shape('pages.markdown', 'markdown.folder', 'string', 'inconsistent', response.markdown);
      return 'unverified';
    }
    const { truncated, unknownBlockIds } = response;
    if (truncated === null || unknownBlockIds === null) {
      client.shape('pages.markdown', 'markdown.truncated', truncated === null ? 'boolean' : 'array', 'type', undefined);
      return 'unchecked';
    }
    if (truncated || unknownBlockIds.some((id) => !tree.owned.has(id))) {
      client.shape('pages.markdown', 'markdown.truncated', 'boolean', 'inconsistent', truncated);
      return 'unchecked';
    }
    return 'none';
  }

  private skipDatabase(task: Task, role: Role): void {
    if (role === 'root') {
      this.client.shape('databases.get', 'object', 'object', 'inconsistent', {});
      throw fail('import.source.unavailable');
    }
    this.unreadableDatabases.add(task.id);
  }

  private async database(task: Task, role: Role): Promise<void> {
    const { client } = this;
    let database: Json;
    try {
      database = await client.database(task.id);
    } catch (error) {
      if (role === 'root' && statusIn(error, [403, 404])) throw fail('import.source.unavailable');
      if (role !== 'root' && statusIn(error, [400, 404])) return this.skipDatabase(task, role);
      throw error;
    }
    const listed = database.data_sources === undefined ? [] : client.asArray('databases.get', 'data_sources', database.data_sources);
    if (listed.length === 0 || database.parent === undefined || database.in_trash === true) return this.skipDatabase(task, role);

    const meta = emptyMeta('database', task.id);
    Object.assign(meta, commonOf(client, 'databases.get', database));
    meta.parent = parseParent(client, 'databases.get', database.parent);
    meta.titleText = richArray(client, 'databases.get', 'title', database.title);
    setTitle(meta, plainText(meta.titleText));
    setDecorations(meta, database);
    meta.description = richArray(client, 'databases.get', 'description', database.description);
    meta.sources = listed.map((value) => {
      const source = client.asObject('databases.get', 'data_sources', value);
      return { id: client.asId('databases.get', 'data_sources[].id', source.id), name: client.asString('databases.get', 'name', source.name) };
    });
    const ids = meta.sources.map((source) => source.id);
    if (new Set(ids).size !== ids.length) throw client.invalid('databases.get', 'data_sources[].id', 'string', 'inconsistent', ids[0]);
    meta.digest = new Digest(this.limits)
      .add([meta.parent, meta.creatorId, meta.editorId, meta.createdAt, meta.editedAt, meta.url ?? null, meta.titleText, meta.description])
      .add([meta.icon, meta.cover])
      .add([...meta.sources].sort((a, b) => compareText(a.id, b.id)))
      .done();
    this.add(task, meta);
    const key = entityKey('database', task.id);
    this.push(meta.sources.map(({ id, name }) => ({ kind: 'data_source', id, via: key, borrowed: false, role: 'child', name })));
  }

  /** A data source of a database that cannot be read keeps its place with a notice; one that was asked for stops the run. */
  private skipDataSource(task: Task, role: Role, meta: EntityMeta): void {
    if (role === 'root') throw fail('import.source.unavailable');
    meta.unreadable = true;
    meta.databaseId = task.via?.slice(task.via.indexOf(':') + 1) ?? null;
    meta.parent = { kind: 'database', id: meta.databaseId };
    setTitle(meta, task.name ?? meta.title);
    meta.digest = new Digest(this.limits).add(['unreadable', meta.title]).done();
    this.add(task, meta);
  }

  private async dataSource(task: Task, role: Role): Promise<void> {
    const { client } = this;
    const meta = emptyMeta('data_source', task.id);
    let source: Json;
    try {
      source = await client.dataSource(task.id);
    } catch (error) {
      if (statusIn(error, [403, 404])) return this.skipDataSource(task, role, meta);
      throw error;
    }
    if (source.properties === undefined || source.parent === undefined || source.in_trash === true) {
      // Only an answer is a shape to report: the request event already holds a refusing status.
      if (role === 'root') client.shape('data_sources.get', 'object', 'object', 'inconsistent', {});
      return this.skipDataSource(task, role, meta);
    }

    Object.assign(meta, commonOf(client, 'data_sources.get', source));
    meta.parent = parseParent(client, 'data_sources.get', source.parent);
    meta.databaseId = meta.parent.kind === 'database' ? meta.parent.id : null;
    meta.titleText = richArray(client, 'data_sources.get', 'title', source.title);
    setDecorations(meta, source);
    setTitle(meta, plainText(meta.titleText));
    meta.description = richArray(client, 'data_sources.get', 'description', source.description);
    const columns = Object.values(client.asObject('data_sources.get', 'properties', source.properties)).map((value) => {
      const column = client.asObject('data_sources.get', 'properties', value);
      return {
        id: client.asString('data_sources.get', 'properties[].id', column.id),
        name: client.asString('data_sources.get', 'name', column.name),
        title: column.type === 'title',
      };
    });
    columns.sort((a, b) => Number(b.title) - Number(a.title) || compareText(a.id, b.id));
    meta.columns = columns.map(({ id, name }) => ({ id, name }));

    const rows = new Set<string>();
    const wikis = new Set<string>();
    const childDatabases = new Set<string>();
    let answered = false;
    try {
      for await (const results of client.query(task.id)) {
        answered = true;
        for (const result of results) {
          const id = client.asId('data_sources.query', 'results[].id', result.id);
          if (result.object !== 'page' && result.object !== 'data_source') {
            throw client.invalid('data_sources.query', 'results[].object', 'string', 'enum', result.object);
          }
          if (rows.has(id) || wikis.has(id)) throw client.invalid('data_sources.query', 'results[].id', 'string', 'inconsistent', id);
          this.budget.charge(indexEntryCharge(id));
          if (result.object === 'page') rows.add(id);
          else wikis.add(id);
          if (result.object === 'data_source') childDatabases.add(await this.wikiDatabase(task.id, meta.databaseId, result));
        }
      }
    } catch (error) {
      if (!answered && statusIn(error, [403, 404])) return this.skipDataSource(task, role, meta);
      throw error;
    }
    meta.rowIds = [...rows].sort(compareText);
    meta.childDatabases = [...childDatabases].sort(compareText);
    meta.digest = new Digest(this.limits)
      .add([meta.parent, meta.creatorId, meta.editorId, meta.createdAt, meta.editedAt, meta.url ?? null, meta.titleText, meta.description, meta.columns])
      .add([meta.icon, meta.cover])
      .add(meta.rowIds)
      .add(meta.childDatabases)
      .done();
    this.add(task, meta);
    const key = entityKey('data_source', task.id);
    this.push([
      ...meta.rowIds.map((id): Task => ({ kind: 'page', id, via: key, borrowed: false, role: 'row' })),
      ...meta.childDatabases.map((id): Task => ({ kind: 'database', id, via: key, borrowed: false, role: 'child' })),
    ]);
  }

  /** The database a data source result of a wiki query belongs to. */
  private async wikiDatabase(queried: string, database: string | null, result: Json): Promise<string> {
    const { client } = this;
    let parent = isObject(result.parent) ? result.parent : null;
    let databaseParent: unknown = result.database_parent;
    if (parent?.database_id === undefined) {
      const source = await client.dataSource(client.asId('data_sources.query', 'results[].id', result.id));
      parent = client.asObject('data_sources.get', 'parent.type', source.parent);
      databaseParent = source.database_parent;
    }
    const at = isObject(databaseParent) && typeof databaseParent.type === 'string' ? databaseParent[databaseParent.type] : undefined;
    const points = typeof at === 'string' ? at.replace(/-/g, '').toLowerCase() : null;
    if (points === null || ![queried, database].some((id) => id?.replace(/-/g, '') === points)) {
      client.shape('data_sources.query', 'database_parent.type', 'object', 'inconsistent', databaseParent);
    }
    return client.asId('data_sources.query', 'parent.type', parent.database_id);
  }
}

// --- records -----------------------------------------------------------------

const MAX_SEGMENT_BYTES = 240;

const NATIVE_PREFIX: Record<EntityKind, string> = { page: '', database: 'database:', data_source: 'data-source:' };

/** The data sources shown on the page of their database, which has no other. */
function mergedSources(entities: ReadonlyMap<EntityKey, EntityMeta>): ReadonlyMap<string, EntityKey> {
  const merged = new Map<string, EntityKey>();
  for (const meta of entities.values()) {
    if (meta.kind === 'database' && meta.sources.length === 1) merged.set(meta.sources[0].id, entityKey('database', meta.id));
  }
  return merged;
}

/** The entity whose page stands for `key`. */
function publishedKey(merged: ReadonlyMap<string, EntityKey>, key: EntityKey): EntityKey {
  return (key.startsWith('data_source:') && merged.get(key.slice('data_source:'.length))) || key;
}

/** An ISO date with milliseconds, or `null` when the value is not one; `rounded` when precision was lost. */
export function isoMillis(value: string | null): { date: string | null; rounded: boolean } {
  const match = value === null ? null : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.(\d+))?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  const time = match ? Date.parse(value as string) : Number.NaN;
  if (Number.isNaN(time)) return { date: null, rounded: false };
  return { date: new Date(time).toISOString(), rounded: /[1-9]/.test(match?.[1]?.slice(3) ?? '') };
}

/** The first code points of `text` that fit in `limit` bytes. */
function cut(text: string, limit: number): string {
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    bytes += Buffer.byteLength(point, 'utf8');
    if (bytes > limit) break;
    end += point.length;
  }
  return text.slice(0, end);
}

export function buildPageRecords(
  index: Pick<NotionIndex, 'entities' | 'blockOwners'>,
  limits: ImportLimits,
): { pages: Map<EntityKey, PageRecord>; notes: ScanNote[] } {
  const { entities, blockOwners } = index;
  const merged = mergedSources(entities);
  const notes: ScanNote[] = [];
  const parents = new Map<EntityKey, EntityKey | null>();

  /** The entity the response names as the parent, `workspace`, or `null` when it is not among those read. */
  const stated = ({ parent, via }: EntityMeta): EntityKey | 'workspace' | null => {
    if (parent.kind === 'workspace') return 'workspace';
    if (parent.id === null || parent.kind === 'unknown') return null;
    if (parent.kind === 'block') {
      const owner = blockOwners.get(parent.id);
      // A block seen only through a synced copy is not on the borrower's page, so it cannot place what has no walked parent.
      return owner && !(via === null && owner.borrowed) ? owner.key : null;
    }
    const key = publishedKey(merged, entityKey(parent.kind, parent.id));
    return entities.has(key) ? key : null;
  };

  for (const [key, meta] of entities) {
    if (publishedKey(merged, key) !== key) continue;
    const via = meta.via === null ? null : publishedKey(merged, meta.via);
    const named = stated(meta);
    if (via === null) {
      parents.set(key, named === 'workspace' ? null : named);
      if (named === null && meta.parent.id !== null) notes.push({ suffix: 'outside_selection', id: meta.parent.id });
    } else {
      parents.set(key, via);
      if (named !== via) notes.push({ suffix: 'missing_parent', key });
    }
  }

  const checked = new Set<EntityKey>();
  for (const start of parents.keys()) {
    const path = new Set<EntityKey>();
    let key: EntityKey | null | undefined = start;
    for (; key && !checked.has(key) && !path.has(key); key = parents.get(key)) path.add(key);
    if (key && path.has(key)) throw fail('import.source.invalid_response');
    for (const seen of path) checked.add(seen);
  }

  const segmentLimit = Math.min(MAX_SEGMENT_BYTES, limits.pathSegmentBytes);
  const segments = new Map<EntityKey, { text: string; shortened: boolean }>();
  for (const key of parents.keys()) {
    const meta = entities.get(key) as EntityMeta;
    if (meta.title === '') notes.push({ suffix: 'untitled', key });
    const whole = meta.title === '' ? `Untitled (${meta.id.slice(0, 8)})` : meta.title;
    const text = cut(whole, segmentLimit);
    segments.set(key, { text, shortened: text !== whole });
  }

  const portals = new Set([...parents.values()].filter((key): key is EntityKey => key !== null));
  const refOf = (key: EntityKey) => {
    const { kind, id } = entities.get(key) as EntityMeta;
    return encodeBundleRef('page', `${NATIVE_PREFIX[kind]}${id}`);
  };
  const pages = new Map<EntityKey, PageRecord>();
  for (const key of parents.keys()) {
    const meta = entities.get(key) as EntityMeta;
    // Ancestors are taken from the nearest one until the path is full.
    const pathCandidate: string[] = [];
    let bytes = 0;
    let shortened = false;
    for (let at: EntityKey | null = key; at; at = parents.get(at) ?? null) {
      const segment = segments.get(at) as { text: string; shortened: boolean };
      bytes += Buffer.byteLength(segment.text, 'utf8') + 1;
      if (bytes > limits.pathBytes && pathCandidate.length > 0) {
        shortened = true;
        break;
      }
      shortened ||= segment.shortened;
      pathCandidate.push(segment.text);
    }
    if (shortened) notes.push({ suffix: 'path_shortened', key });
    pathCandidate.reverse();

    const ref = refOf(key);
    const parent = parents.get(key);
    const created = isoMillis(meta.createdAt).date;
    pages.set(key, {
      kind: 'page',
      ref,
      parent: parent ? refOf(parent) : null,
      parentMissing: false,
      title: meta.title,
      pathCandidate,
      pageKind: meta.kind !== 'page' || portals.has(key) ? 'portal' : 'ordinary',
      creator: meta.creatorId === null ? null : encodeBundleRef('person', meta.creatorId),
      ...(created !== null && { createdAt: created }),
      currentRevision: encodeBundleRef('revision', `derived:${sha256Hex(canonicalJson([ref, 0], limits.lineBytes - 1))}`),
      historyAccess: 'unknown',
      historyAccessEvidence: ['Earlier versions are not readable through the API'],
      historyOrder: { kind: 'source-evidence', evidence: ['Only the current version is readable through the API'] },
    });
  }
  return { pages, notes };
}

// --- the walk ----------------------------------------------------------------

async function walk(client: NotionClient, selection: NotionSelection, limits: ImportLimits, folders: boolean): Promise<Scan> {
  const scan = new Scan(client, selection, limits, folders);
  await scan.run();
  return scan;
}

/** Reads the selection and settles which pages there are and where they sit. */
export async function scanSelection(client: NotionClient, selection: NotionSelection, limits: ImportLimits): Promise<NotionIndex> {
  const principal = await client.authenticate(selection.workspaceId);
  client.observe?.({ type: 'phase', phase: 'list' });
  const { entities, unreadablePages, unreadableDatabases, blockOwners } = await walk(client, selection, limits, true);
  let built: ReturnType<typeof buildPageRecords>;
  try {
    built = buildPageRecords({ entities, blockOwners }, limits);
  } catch (error) {
    // The only failure of the records that the source causes is a cycle of parents.
    if (error instanceof ImportSourceFailureError) client.shape('pages.get', 'parent.type', 'object', 'inconsistent', {});
    throw error;
  }
  for (const note of built.notes) {
    if (note.suffix === 'missing_parent') client.shape('pages.get', 'parent.type', 'string', 'inconsistent', entities.get(note.key)?.parent.kind);
  }
  return { entities, pages: built.pages, principal, unreadablePages, unreadableDatabases, blockOwners, notes: built.notes };
}

const state = (index: Pick<NotionIndex, 'entities' | 'unreadablePages' | 'unreadableDatabases'>): string =>
  JSON.stringify([
    [...index.entities].map(([key, meta]) => `${key} ${meta.via ?? ''} ${meta.digest}`).sort(compareText),
    [...index.unreadablePages].sort(compareText),
    [...index.unreadableDatabases].sort(compareText),
  ]);

/** Reads the same selection again with the same connection; anything that moved means the pages read are not one state. */
export async function verifySelection(client: NotionClient, selection: NotionSelection, index: NotionIndex, limits: ImportLimits): Promise<void> {
  client.observe?.({ type: 'phase', phase: 'verify' });
  const principal = await client.authenticate(selection.workspaceId);
  if (principal.userId !== index.principal.userId || principal.workspaceId !== index.principal.workspaceId) throw fail('import.source.changed');
  const again = await walk(client, selection, limits, false);
  // The page records are a function of what is compared here.
  if (state(again) !== state(index)) throw fail('import.source.changed');
}

// --- people ------------------------------------------------------------------

/** The person of a user id; one the connection cannot read, or that has no name, is kept under its id. */
export async function readPerson(client: NotionClient, id: string): Promise<PersonRecord> {
  client.observe?.({ type: 'phase', phase: 'people' });
  let user: Json | null = null;
  try {
    user = await client.user(id);
  } catch (error) {
    if (!statusIn(error, [403, 404])) throw error;
  }
  const missingAttributes: PersonRecord['missingAttributes'] = [];
  const unread = 'The user could not be read.';
  const rawName = user?.name === undefined || user.name === null ? '' : client.asString('users.get', 'name', user.name);
  const name = rawName.trim() === '' ? null : rawName;
  if (name === null) missingAttributes.push({ field: 'displayName', reason: user ? 'The response has no name.' : unread });
  const person = user && isObject(user.person) ? user.person : null;
  const email = person?.email === undefined || person.email === null ? '' : client.asString('users.get', 'person.email', person.email);
  if (email === '') missingAttributes.push({ field: 'email', reason: user ? 'The response has no email address.' : unread });
  missingAttributes.push({ field: 'username', reason: 'Notion has no user name.' });
  return {
    kind: 'person',
    ref: encodeBundleRef('person', id),
    displayName: name ?? `Notion user ${id}`,
    ...(email !== '' && { email }),
    missingAttributes,
  };
}
