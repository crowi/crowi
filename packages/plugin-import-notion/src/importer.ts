/**
 * The check and the read of the Notion source. The read walks the selection, turns one entity after another into records,
 * reads the source again at the end, and stops without a result when anything moved. A place that cannot be converted is
 * replaced by a visible line; what cannot be read at all stops the run.
 */
import {
  type AttachmentRecord,
  type BlobDescriptor,
  type BundleRef,
  canonicalJson,
  decodeBundleRef,
  encodeBundleRef,
  ImportBundleError,
  type ImportCapabilities,
  ImportCheckpointInvalidError,
  type ImportCheckRequest,
  type ImportCheckResult,
  type ImportDiagnostic,
  type ImportReadRequest,
  type ImportReadResult,
  type ImportRecord,
  type ImportSink,
  type ImportSourceFailureCode,
  ImportSourceFailureError,
  IndexBudget,
  indexEntryCharge,
  type PageRecord,
  type PolicyRecord,
  type RevisionRecord,
  SourceHttpError,
  type SourceRuntime,
  sha256Hex,
} from '@crowi/import-contract';

import { version } from '../package.json';
import { convertBlocks } from './blocks';
import { NOTION_ORIGIN, NotionClient, type NotionSelection, parseSelection, type Root } from './client';
import { notionDiagnostic } from './diagnostics';
import { linkBody } from './evidence';
import {
  downloadHostedFile,
  hostedFilePolicy,
  noticeBlock,
  redactBlock,
  redactCredentialUrls,
  redactProperty,
  replaceUnverifiedBlockFile,
  replaceUnverifiedFiles,
} from './files';
import {
  compareText,
  type EntityMeta,
  isoMillis,
  type NotionIndex,
  plainText,
  readBlockTree,
  readPerson,
  scanSelection,
  verifySelection,
  wellFormed,
} from './indexer';
import { asUuid, LocatedSourceFailure } from './input';
import { type ConvertedUnit, reportConversions } from './observations';
import { type PropertyColumn, type PropertyValue, type Row, renderRowProperties, renderTablePage, type TableSection } from './properties';
import { Collector, joinMarkdown, parseRichText, redactText } from './text';
import type { BlockNode, ConvertContext, ConvertedMarkdown, EntityKey, FileSlot, NotionBlock, NotionTarget } from './types';

export const NAME = '@crowi/plugin-import-notion';
export const SOURCE_KIND = 'notion';
export const CONTRACT_VERSION = '1.0';
const LOCATOR = `${NOTION_ORIGIN}/v1`;

const ACL_EVIDENCE = 'The API does not give the access settings of the source.';
const HISTORY_BASIS = {
  check: 'The selection will be read once and compared again at the end of the extraction. Nothing keeps the source still in between.',
  read: 'The selection, metadata, blocks and properties were read again after the extraction and matched. Edits made and undone in between, the bytes of files, comments and permission changes are not observed. Formula and rollup values are those of the first read.',
};

const capabilities = (basis: string): ImportCapabilities => ({
  pages: { permissions: 'absent', history: 'current-only' },
  attachments: { permissions: 'absent', evidence: [ACL_EVIDENCE] },
  consistency: { snapshot: 'best-effort', basis: [basis] },
  checkpoint: 'none',
});

const fail = (code: ImportSourceFailureCode): ImportSourceFailureError => new ImportSourceFailureError(code);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const statusIn = (error: unknown, statuses: readonly number[]): boolean =>
  error instanceof SourceHttpError && error.status !== null && statuses.includes(error.status);

// --- diagnostics -------------------------------------------------------------

interface Note {
  suffix: string;
  sourceRef?: BundleRef | null;
  sourceLocation?: string | null;
  detailKey?: string | null;
  message: string;
  subject?: ImportDiagnostic['subject'];
  kind?: 'lost' | 'unsupported' | 'unreadable' | 'static';
  omittedDataKind?: string;
}

/** A missing or converted thing that the target plan has to accept. */
function diagnostic({
  suffix,
  sourceRef = null,
  sourceLocation = null,
  detailKey = null,
  message,
  subject = 'other',
  kind = 'lost',
  omittedDataKind,
}: Note): ImportDiagnostic {
  const built = notionDiagnostic({
    suffix,
    subject,
    sourceRef: sourceRef as ImportDiagnostic['sourceRef'] | null,
    sourceLocation,
    detailKey,
    message,
    information: kind === 'static' ? 'transformed' : 'missing',
    conversion: { kind, policy: kind === 'static' ? 'static-value' : 'record-loss' },
  });
  return omittedDataKind === undefined ? built : { ...built, omittedDataKind };
}

/** Something to know about that loses nothing. */
function information(note: Note): ImportDiagnostic {
  const { conversion: _conversion, ...built } = diagnostic(note);
  return { ...built, severity: 'info', information: 'none', disposition: 'info', decisionScope: 'none' };
}

// --- input -------------------------------------------------------------------

async function connect(
  request: ImportCheckRequest,
  runtime: SourceRuntime | undefined,
): Promise<{ selection: NotionSelection; client: NotionClient; token: string }> {
  const selection = parseSelection(request.selection, request.limits);
  if (request.input.kind !== 'api' || request.input.locator !== LOCATOR) throw fail('import.source.invalid_selection');
  const token = await request.credentials('token');
  const client = new NotionClient({ token, signal: request.signal, limits: request.limits, observe: request.observe, runtime });
  return { selection, client, token: token as string };
}

/** A root has to be readable and of the kind that was named. */
async function probe(client: NotionClient, root: Root): Promise<void> {
  const request = root.kind === 'page' ? 'pages.get' : root.kind === 'database' ? 'databases.get' : 'data_sources.get';
  let object: Record<string, unknown>;
  try {
    object = root.kind === 'page' ? await client.page(root.id) : root.kind === 'database' ? await client.database(root.id) : await client.dataSource(root.id);
  } catch (error) {
    if (statusIn(error, [403, 404])) throw fail('import.source.unavailable');
    throw error;
  }
  const complete =
    object.parent !== undefined &&
    object.in_trash !== true &&
    (root.kind === 'database' ? Array.isArray(object.data_sources) && object.data_sources.length > 0 : object.properties !== undefined);
  if (!complete) {
    client.shape(request, 'object', 'object', 'inconsistent', {});
    throw fail('import.source.unavailable');
  }
}

// --- secrets -----------------------------------------------------------------

/** A backslash before ASCII punctuation, which Markdown writing adds and a reader does not see. */
const MARKDOWN_ESCAPE = /\\([!-/:-@[-`{-~])/g;

/** Whether any string of a record holds one of the secrets, as written or as it is read. */
function holdsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === 'string') {
    const read = value.replace(MARKDOWN_ESCAPE, '$1');
    return secrets.some((secret) => value.includes(secret) || read.includes(secret));
  }
  if (Array.isArray(value)) return value.some((item) => holdsSecret(item, secrets));
  return isObject(value) && Object.values(value).some((item) => holdsSecret(item, secrets));
}

// --- extraction --------------------------------------------------------------

/** What one entity becomes, before its people and files are known. */
interface Draft {
  render(): ConvertedMarkdown;
  /** Replaces what failed by a visible line; `false`, after reporting the shape, when there is nothing left to replace. */
  substitute(failure: LocatedSourceFailure): boolean;
  units: ConvertedUnit[];
  substituted: Set<string>;
  diagnostics: ImportDiagnostic[];
}

/** A row as a table or a row page shows it; `values` and `row.title` are changed when something fails. */
interface PreparedRow {
  row: Row;
  values: Map<string, PropertyValue>;
}

const titleArray = (values: ReadonlyMap<string, PropertyValue>): readonly unknown[] => {
  for (const value of values.values()) if (value.type === 'title') return Array.isArray(value.title) ? value.title : [];
  return [];
};

const typeOfBlock = (block: NotionBlock): string => {
  const payload = block[block.type];
  return block.type === 'unsupported' && isObject(payload) && typeof payload.block_type === 'string' ? payload.block_type : block.type;
};

/** Every node of the trees, with the blocks below them. */
function* nodesOf(roots: readonly BlockNode[]): Generator<Extract<BlockNode, { kind: 'block' }>> {
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop() as BlockNode;
    if (node.kind !== 'block') continue;
    yield node;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
}

class Extraction {
  readonly gaps: string[] = [];
  private readonly targets = new Map<EntityKey, NotionTarget>();
  /** The users that were read, and the names of those that have one. */
  private readonly fetched = new Set<string>();
  private readonly names = new Map<string, string>();
  private readonly missingFields = new Set<string>();
  private readonly sent = new Set<string>();
  private readonly budget: IndexBudget;
  /** What may not appear in anything written: the token, and the addresses of the files of the entity at hand. */
  private readonly secrets = new Set<string>();
  private attachmentCount = 0;
  private commentsUnconfirmed = false;

  constructor(
    private readonly client: NotionClient,
    private readonly index: NotionIndex,
    private readonly sink: ImportSink,
    private readonly token: string,
    private readonly selection: NotionSelection,
  ) {
    this.budget = new IndexBudget(client.limits.indexBudgetBytes);
    const merged = new Map<string, PageRecord>();
    for (const meta of index.entities.values()) {
      const record = index.pages.get(`database:${meta.id}`);
      if (meta.kind === 'database' && meta.sources.length === 1 && record) merged.set(meta.sources[0].id, record);
    }
    for (const [key, meta] of index.entities) {
      const record = meta.kind === 'data_source' ? (merged.get(meta.id) ?? index.pages.get(key)) : index.pages.get(key);
      if (!record) continue;
      this.budget.charge(indexEntryCharge(key, meta.title, meta.url ?? ''));
      this.targets.set(key, { ref: record.ref as BundleRef<'page'>, title: meta.title, ...(meta.url !== undefined && { url: meta.url }) });
    }
  }

  async extract(): Promise<void> {
    const entities = [...this.index.pages.keys()]
      .map((key) => ({ key, meta: this.index.entities.get(key) as EntityMeta }))
      .sort((a, b) => compareText(a.meta.id, b.meta.id) || compareText(a.meta.kind, b.meta.kind));
    for (const { key, meta } of entities) await this.entity(key, meta, this.index.pages.get(key) as PageRecord);
    await this.selectionNotes();
  }

  // --- sending ---------------------------------------------------------------

  private async send(record: ImportRecord): Promise<void> {
    if (holdsSecret(record, [this.token, ...this.secrets])) throw fail('import.source.credential_in_content');
    await this.sink.record(record);
  }

  private async report(note: ImportDiagnostic): Promise<string> {
    if (!this.sent.has(note.id)) {
      this.budget.charge(indexEntryCharge(note.id));
      this.sent.add(note.id);
      await this.send(note);
    }
    return note.id;
  }

  private rememberUrl(address: string): void {
    const url = URL.parse(address);
    if (url === null || url.search === '') return;
    this.secrets.add(address);
    if (url.search.length > 16) this.secrets.add(url.search.slice(1));
    for (const [name, value] of url.searchParams) {
      if (value.length >= 16 && /signature|token|credential|^sig$/i.test(name)) this.secrets.add(value);
    }
  }

  private rememberUrls(value: unknown): void {
    const stack = [value];
    while (stack.length > 0) {
      const next = stack.pop();
      if (Array.isArray(next)) for (const item of next) stack.push(item);
      else if (isObject(next)) {
        if (next.type === 'file' && isObject(next.file) && typeof next.file.url === 'string') this.rememberUrl(next.file.url);
        for (const item of Object.values(next)) stack.push(item);
      }
    }
  }

  // --- people ----------------------------------------------------------------

  private async person(id: string): Promise<void> {
    if (this.fetched.has(id)) return;
    this.budget.charge(indexEntryCharge(id));
    this.fetched.add(id);
    const found = await readPerson(this.client, id);
    const displayName = redactText(wellFormed(found.displayName));
    for (const { field } of found.missingAttributes) this.missingFields.add(field);
    if (!found.missingAttributes.some(({ field }) => field === 'displayName')) {
      this.budget.charge(indexEntryCharge(displayName));
      this.names.set(id, displayName);
    }
    await this.send({ ...found, displayName });
    this.client.observe?.({ type: 'phase', phase: 'content' });
  }

  /** The users a value names, which a table writes without asking for them. */
  private async peopleOf(values: Iterable<PropertyValue>): Promise<void> {
    const stack: unknown[] = [...values];
    while (stack.length > 0) {
      const next = stack.pop();
      if (Array.isArray(next)) for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
      else if (isObject(next)) {
        if (next.object === 'user' && typeof next.id === 'string') {
          let id: string | null = null;
          try {
            id = asUuid(next.id);
          } catch {
            // The conversion reports the value.
          }
          if (id !== null) await this.person(id);
        }
        for (const item of Object.values(next).reverse()) stack.push(item);
      }
    }
  }

  // --- drafts ----------------------------------------------------------------

  private context(record: PageRecord, oversized: ReadonlyMap<BundleRef<'attachment'>, number>): ConvertContext {
    return {
      limits: this.client.limits,
      page: record.ref as BundleRef<'page'>,
      revision: record.currentRevision as BundleRef<'revision'>,
      targets: this.targets,
      people: this.names,
      hostedFiles: hostedFilePolicy,
      oversized,
    };
  }

  private lost(record: PageRecord, suffix: 'body_conversion' | 'property_loss', location: string, detailKey: string, message: string): ImportDiagnostic {
    return diagnostic({ suffix, subject: 'body-conversion', sourceRef: record.currentRevision as BundleRef, sourceLocation: location, detailKey, message });
  }

  private credentialLoss(record: PageRecord, suffix: 'body_conversion' | 'property_loss', location: string): ImportDiagnostic {
    return this.lost(record, suffix, location, 'credential-url', 'A URL that carries credentials is not imported.');
  }

  private unverifiedHost(
    record: PageRecord,
    request: 'blocks.children' | 'pages.get',
    location: string,
    detailKey: string | null,
    host: string,
  ): ImportDiagnostic {
    this.client.shape(request, 'file.url.host', 'string', 'format', '');
    return diagnostic({
      suffix: 'file_host_unverified',
      sourceRef: record.currentRevision as BundleRef,
      sourceLocation: location,
      detailKey,
      message: `A file is not downloaded because its host cannot be shown to be Notion's: ${host.slice(0, 200)}`,
    });
  }

  private columnsOf(record: PageRecord, owner: string, columns: readonly PropertyColumn[], diagnostics: ImportDiagnostic[]): PropertyColumn[] {
    return columns.map(({ id, name }) => {
      const clean = redactText(name);
      if (clean !== name) diagnostics.push(this.credentialLoss(record, 'property_loss', `${owner}/${id}`));
      return { id, name: clean };
    });
  }

  private prepareRow(record: PageRecord, meta: EntityMeta, owner: string, diagnostics: ImportDiagnostic[]): PreparedRow {
    const values = new Map<string, PropertyValue>();
    for (const [id, value] of meta.properties) {
      const clean = redactProperty(value);
      if (clean.removed) diagnostics.push(this.credentialLoss(record, 'property_loss', `${owner}/${id}`));
      values.set(id, clean.value);
    }
    return {
      values,
      row: { pageId: meta.id, title: titleArray(values), archived: meta.archived, values, incomplete: meta.incomplete },
    };
  }

  /** A property that failed becomes a value that says so; a title is emptied, so that the row stays. */
  private substituteValue(
    record: PageRecord,
    prepared: PreparedRow,
    failure: LocatedSourceFailure,
    /** The type each failed place had, so that it can be named if it fails again. */
    attempts: Map<string, string>,
    substituted: Set<string>,
    diagnostics: ImportDiagnostic[],
  ): boolean {
    const slash = failure.location.indexOf('/');
    const propertyId = slash >= 0 ? failure.location.slice(slash + 1) : [...prepared.values].find(([, value]) => value.type === 'title')?.[0];
    const value = propertyId === undefined ? undefined : prepared.values.get(propertyId);
    const key = `${failure.location} ${failure.row ?? ''}`;
    const earlier = attempts.get(key);
    if (earlier !== undefined || propertyId === undefined || value === undefined) {
      this.client.shape('pages.get', `property.${earlier ?? 'unsupported'}`, 'other', 'type', undefined);
      return false;
    }
    attempts.set(key, value.type);

    const location = slash >= 0 ? failure.location : `${prepared.row.pageId}/${propertyId}`;
    this.client.shape('pages.get', `property.${value.type}`, 'other', 'type', value);
    if (slash < 0 || value.type === 'title') {
      prepared.row.title = [];
      prepared.values.set(propertyId, { id: propertyId, type: 'title', title: [] });
      diagnostics.push(this.lost(record, 'property_loss', location, 'title-shape', 'A title that could not be converted is left empty.'));
    } else {
      prepared.values.set(propertyId, { id: propertyId, type: 'shape_mismatch' });
    }
    substituted.add(location);
    return true;
  }

  /** The caption of a block that is replaced, when it can be read. */
  private readableCaption(record: PageRecord, block: NotionBlock): unknown[] {
    const payload = block[block.type];
    if (!isObject(payload)) return [];
    const text = payload.caption ?? payload.rich_text;
    if (!Array.isArray(text)) return [];
    try {
      parseRichText(text, new Collector(this.context(record, new Map())));
      return text;
    } catch {
      return [];
    }
  }

  private async pageDraft(key: EntityKey, meta: EntityMeta, record: PageRecord, oversized: ReadonlyMap<BundleRef<'attachment'>, number>): Promise<Draft> {
    const { client, index } = this;
    const row = meta.parent.kind === 'data_source';
    const role = this.selection.roots.some((root) => `${root.kind}:${root.id}` === key) ? 'root' : row ? 'row' : 'child';
    const tree = await readBlockTree(client, meta.id, role, new IndexBudget(client.limits.indexBudgetBytes));
    if (tree.digest !== meta.treeDigest) throw fail('import.source.changed');
    const nodes = tree.nodes;
    const units: ConvertedUnit[] = [];
    const substituted = new Set<string>();
    const diagnostics: ImportDiagnostic[] = [];
    const originals = new Map<string, string>();

    for (const node of nodesOf(nodes)) {
      const block = node.block;
      const id = asUuid(block.id);
      this.rememberUrls(block);
      originals.set(id, block.type);
      units.push({ category: 'block', kind: typeOfBlock(block), location: id });
      if (block.type === 'child_page' && index.unreadablePages.has(id)) {
        node.block = noticeBlock(block, 'unreadable_page');
        substituted.add(id);
        continue;
      }
      const clean = redactBlock(block);
      if (clean.removed) diagnostics.push(this.credentialLoss(record, 'body_conversion', id));
      if (clean.signed) {
        substituted.add(id);
        if (block.type === 'embed') client.shape('blocks.children', 'embed.url.signature', 'string', 'format', '');
      }
      const verified = replaceUnverifiedBlockFile(clean.value);
      for (const host of verified.hosts) {
        diagnostics.push(this.unverifiedHost(record, 'blocks.children', id, null, host));
        substituted.add(id);
      }
      node.block = verified.value;
    }

    let prepared: PreparedRow | null = null;
    let columns: PropertyColumn[] = [];
    if (row) {
      prepared = this.prepareRow(record, meta, meta.id, diagnostics);
      this.rememberUrls([...prepared.values.values()]);
      for (const [id, value] of prepared.values) {
        // The type in the source, not the one a redaction left. A value without a type has none to name.
        const { type } = meta.properties.get(id) as PropertyValue;
        units.push({ category: 'property', kind: type === 'shape_mismatch' ? 'unsupported' : type, location: `${meta.id}/${id}` });
        const verified = replaceUnverifiedFiles(value);
        for (const { slot, host } of verified.unverified) {
          diagnostics.push(this.unverifiedHost(record, 'pages.get', `${meta.id}/${id}`, `slot:${slot}`, host));
        }
        prepared.values.set(id, verified.value);
      }
      const source = index.entities.get(`data_source:${meta.parent.id}`);
      const own = [...meta.propertyNames]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => Number(meta.properties.get(b.id)?.type === 'title') - Number(meta.properties.get(a.id)?.type === 'title') || compareText(a.id, b.id));
      columns = this.columnsOf(record, meta.id, source && source.columns.length > 0 ? source.columns : own, diagnostics);
    }

    let folder: ConvertedMarkdown | null = null;
    if (meta.folder !== 'none') {
      const notice: BlockNode = { kind: 'block', block: noticeBlock({ id: meta.id }, `folder_${meta.folder}`), children: [] };
      folder = convertBlocks([notice], this.context(record, oversized));
      if (meta.folder === 'unchecked') {
        folder = { ...folder, diagnostics: [] };
        diagnostics.push(
          diagnostic({
            suffix: 'folder_unchecked',
            sourceRef: record.ref as BundleRef,
            sourceLocation: meta.id,
            message: 'Whether the page holds a folder could not be checked.',
          }),
        );
      }
    }

    const attempts = new Map<string, number>();
    const valueAttempts = new Map<string, string>();
    const unreplaced = (location: string): false => {
      client.shape('blocks.children', `block.${originals.get(location) ?? 'unsupported'}`, 'object', 'type', undefined);
      return false;
    };
    return {
      units,
      substituted,
      diagnostics,
      render: () => {
        const context = this.context(record, oversized);
        return joinMarkdown(
          [...(prepared ? [renderRowProperties(prepared.row, columns, context)] : []), convertBlocks(nodes, context), ...(folder ? [folder] : [])],
          client.limits,
        );
      },
      substitute: (failure) => {
        if (failure.row !== null || failure.location.includes('/')) {
          return prepared === null ? unreplaced(failure.location) : this.substituteValue(record, prepared, failure, valueAttempts, substituted, diagnostics);
        }
        const { location } = failure;
        const count = attempts.get(location) ?? 0;
        if (count >= 2) return unreplaced(location);
        let found = false;
        for (const node of nodesOf(nodes)) {
          if (asUuid(node.block.id) !== location) continue;
          found = true;
          if (count === 0) {
            const type = originals.get(location) ?? node.block.type;
            client.shape('blocks.children', `block.${type}`, 'object', 'type', node.block[node.block.type]);
          }
          node.block = noticeBlock(node.block, 'shape_mismatch', count === 0 ? this.readableCaption(record, node.block) : []);
        }
        if (!found) return unreplaced(location);
        attempts.set(location, count + 1);
        substituted.add(location);
        return true;
      },
    };
  }

  private async tableDraft(meta: EntityMeta, record: PageRecord): Promise<Draft> {
    const { index, client } = this;
    const database = meta.kind === 'database' ? meta : meta.databaseId === null ? undefined : index.entities.get(`database:${meta.databaseId}`);
    const sources =
      meta.kind === 'database'
        ? meta.sources.map(({ id }) => {
            const source = index.entities.get(`data_source:${id}`);
            if (!source) throw fail('import.source.changed');
            return source;
          })
        : [meta];
    const holdsSources = meta.kind === 'database' && sources.length > 1;
    const diagnostics: ImportDiagnostic[] = [];
    const rowsOfSection = new Map<string, Map<string, PreparedRow>>();
    const sections: ({ notice: BlockNode } | { section: TableSection })[] = [];
    /** A title or description; one that cannot be converted leaves a line with what can be read of it. */
    const ownText = (owner: EntityMeta, field: 'title' | 'description'): readonly unknown[] => {
      const clean = redactCredentialUrls(field === 'title' ? owner.titleText : owner.description);
      if (clean.removed) diagnostics.push(this.credentialLoss(record, 'body_conversion', owner.id));
      try {
        parseRichText(clean.value, new Collector(this.context(record, new Map())));
        return clean.value;
      } catch (error) {
        if (!(error instanceof ImportSourceFailureError)) throw error;
      }
      client.shape(owner.kind === 'database' ? 'databases.get' : 'data_sources.get', field, 'array', 'type', clean.value);
      const content = redactText(wellFormed(plainText(clean.value)));
      const caption = content === '' ? [] : [{ type: 'text', plain_text: content, text: { content, link: null } }];
      sections.push({ notice: { kind: 'block', block: noticeBlock({ id: owner.id }, 'shape_mismatch', caption), children: [] } });
      return [];
    };

    const description = database ? ownText(database, 'description') : [];
    const childDatabases: string[] = [];
    const unreadable: string[] = [];
    for (const source of sources) {
      if (source.unreadable) {
        sections.push({ notice: { kind: 'block', block: noticeBlock({ id: source.id }, 'unreadable_data_source'), children: [] } });
        continue;
      }
      const rows = new Map<string, PreparedRow>();
      for (const id of source.rowIds) {
        const row = index.entities.get(`page:${id}`);
        if (!row) throw fail('import.source.changed');
        const prepared = this.prepareRow(record, row, source.id, diagnostics);
        this.budget.charge(indexEntryCharge(id));
        rows.set(id, prepared);
      }
      rowsOfSection.set(source.id, rows);
      const titled = database !== undefined && source.title !== database.title;
      const title = titled ? ownText(source, 'title') : [];
      const about = ownText(source, 'description');
      sections.push({
        section: {
          dataSourceId: source.id,
          ...(title.length > 0 && { title }),
          description: about,
          columns: this.columnsOf(record, source.id, source.columns, diagnostics),
          rows: [...rows.values()].map(({ row }) => row),
        },
      });
      if (!holdsSources) {
        for (const id of source.childDatabases) (index.entities.has(`database:${id}`) ? childDatabases : unreadable).push(id);
      }
    }
    for (const rows of rowsOfSection.values()) for (const { values } of rows.values()) await this.peopleOf(values.values());

    if (!holdsSources) {
      diagnostics.push(
        diagnostic({
          suffix: 'database_features',
          sourceRef: record.ref as BundleRef,
          sourceLocation: meta.id,
          message: 'Views, filters, sorts, formulas, relations, rollups and automations of the database do not keep working.',
        }),
      );
    }
    const links = holdsSources
      ? sources.map(({ id }) => ({ kind: 'data_source' as const, id }))
      : [...new Set(childDatabases)].map((id) => ({ kind: 'database' as const, id }));
    const notices: BlockNode[] = [...new Set(unreadable)].map((id) => ({
      kind: 'block',
      block: { id, type: 'child_database', child_database: { title: '' } },
      children: [],
    }));

    const attempts = new Map<string, string>();
    const substituted = new Set<string>();
    const tried = new Set<string>();
    /**
     * A property that fails in one row mostly fails in all of them: each row is tried by itself, so that the whole table
     * is not written again for every one.
     */
    const replaceInRows = (section: TableSection, rows: ReadonlyMap<string, PreparedRow>): boolean => {
      const context = this.context(record, new Map());
      for (const prepared of rows.values()) {
        for (;;) {
          try {
            renderTablePage({ description: [], sections: [{ ...section, title: [], description: [], rows: [prepared.row] }], links: [] }, context);
            break;
          } catch (error) {
            if (!(error instanceof LocatedSourceFailure) || error.row === null) throw error;
            if (!this.substituteValue(record, prepared, error, attempts, substituted, diagnostics)) return false;
          }
        }
      }
      return true;
    };
    return {
      units: [],
      substituted,
      diagnostics,
      render: () => {
        const context = this.context(record, new Map());
        const empty = { description: [], sections: [], links: [] };
        return joinMarkdown(
          [
            renderTablePage({ ...empty, description }, context),
            ...sections.map((part) =>
              'notice' in part ? convertBlocks([part.notice], context) : renderTablePage({ ...empty, sections: [part.section] }, context),
            ),
            renderTablePage({ ...empty, links }, context),
            convertBlocks(notices, context),
          ],
          client.limits,
        );
      },
      substitute: (failure) => {
        if (failure.row !== null)
          for (const [sourceId, rows] of rowsOfSection) {
            const prepared = rows.get(failure.row);
            if (!prepared || (failure.location.includes('/') && !failure.location.startsWith(`${sourceId}/`))) continue;
            if (!this.substituteValue(record, prepared, failure, attempts, substituted, diagnostics)) return false;
            const own = sections.find((part) => 'section' in part && part.section.dataSourceId === sourceId) as { section: TableSection };
            if (tried.has(sourceId)) return true;
            tried.add(sourceId);
            return replaceInRows(own.section, rows);
          }
        client.shape('data_sources.query', 'property.unsupported', 'other', 'type', undefined);
        return false;
      },
    };
  }

  /** Renders, replacing what fails, until every person it names has been read. */
  private async resolve(draft: Draft): Promise<ConvertedMarkdown> {
    for (;;) {
      this.client.signal.throwIfAborted();
      let converted: ConvertedMarkdown;
      try {
        converted = draft.render();
      } catch (error) {
        if (!(error instanceof LocatedSourceFailure)) throw error;
        if (draft.substitute(error)) continue;
        throw error;
      }
      const unread = converted.personIds.filter((id) => !this.fetched.has(id));
      if (unread.length === 0) return converted;
      for (const id of unread) await this.person(id);
    }
  }

  // --- one entity ------------------------------------------------------------

  private async attachments(
    record: PageRecord,
    draft: Draft,
    first: ConvertedMarkdown,
    oversized: Map<BundleRef<'attachment'>, number>,
  ): Promise<{ converted: ConvertedMarkdown; stored: { slot: FileSlot; blob: BlobDescriptor }[] }> {
    const slots = [...new Map(first.files.map((slot) => [slot.ref, slot])).values()];
    const stored: { slot: FileSlot; blob: BlobDescriptor }[] = [];
    if (slots.length > 0) this.client.observe?.({ type: 'phase', phase: 'attachments' });
    for (const slot of slots) {
      this.budget.charge(indexEntryCharge(slot.ref, slot.filename));
      const download = await downloadHostedFile(this.client, slot, (url) => this.rememberUrl(url));
      if (download.kind === 'oversized') {
        oversized.set(slot.ref, download.bytes);
        draft.diagnostics.push(
          diagnostic({
            suffix: 'oversized_file',
            sourceRef: record.currentRevision as BundleRef,
            sourceLocation: slot.blockId ?? `${decodeBundleRef(slot.ownerPage).sourceId}/${slot.propertyId}`,
            detailKey: `slot:${slot.slot}`,
            message: 'A file is larger than the limit and is not imported.',
          }),
        );
        continue;
      }
      try {
        stored.push({ slot, blob: await this.sink.blob(download.bytes) });
      } finally {
        await download.cancel();
      }
    }
    if (oversized.size === 0) return { converted: first, stored };
    this.client.observe?.({ type: 'phase', phase: 'content' });
    return { converted: await this.resolve(draft), stored };
  }

  private async policy(subject: BundleRef, loss: string): Promise<void> {
    const record: PolicyRecord = {
      kind: 'policy',
      ref: encodeBundleRef('policy', `derived:${sha256Hex(canonicalJson([subject], this.client.limits.lineBytes - 1))}`),
      subject: subject as PolicyRecord['subject'],
      coverage: 'absent',
      mode: 'explicit',
      bindings: [],
      expectedAccess: null,
      evidence: [ACL_EVIDENCE],
      losses: [loss],
    };
    await this.send(record);
  }

  private permissionLoss(sourceRef: BundleRef): Promise<string> {
    return this.report(diagnostic({ suffix: 'missing_permission', subject: 'permission', sourceRef, message: ACL_EVIDENCE }));
  }

  private missing(suffix: 'missing_author' | 'missing_dates', sourceRef: BundleRef): Promise<string> {
    const message = suffix === 'missing_author' ? 'The author is not known.' : 'The date is not known.';
    return this.report(diagnostic({ suffix, sourceRef, message }));
  }

  private async entity(key: EntityKey, meta: EntityMeta, record: PageRecord): Promise<void> {
    this.client.observe?.({ type: 'phase', phase: 'content' });
    this.secrets.clear();
    const oversized = new Map<BundleRef<'attachment'>, number>();
    const draft = meta.kind === 'page' ? await this.pageDraft(key, meta, record, oversized) : await this.tableDraft(meta, record);
    for (const id of [meta.creatorId, meta.editorId]) if (id !== null) await this.person(id);
    const first = await this.resolve(draft);
    const { converted, stored } = await this.attachments(record, draft, first, oversized);

    const pageRef = record.ref as BundleRef;
    for (const { slot, blob } of stored) {
      if (slot.authorId !== null) await this.person(slot.authorId);
      const attachment: AttachmentRecord = {
        kind: 'attachment',
        ref: slot.ref,
        page: record.ref,
        author: slot.authorId === null ? null : encodeBundleRef('person', slot.authorId),
        filename: slot.filename,
        declaredMime: null,
        size: blob.size,
        sha256: blob.sha256,
        accessCoverage: 'absent',
        accessEvidence: [ACL_EVIDENCE],
      };
      await this.send(attachment);
      if (slot.authorId === null) await this.missing('missing_author', slot.ref);
      await this.policy(slot.ref, await this.permissionLoss(slot.ref));
      this.attachmentCount += 1;
    }

    await this.send(record);
    await this.policy(pageRef, await this.permissionLoss(pageRef));

    const edited = isoMillis(meta.editedAt);
    const revision: RevisionRecord = {
      kind: 'revision',
      ref: record.currentRevision,
      page: record.ref,
      author: meta.editorId === null ? null : encodeBundleRef('person', meta.editorId),
      ordinal: 0,
      current: true,
      date: edited.date,
      dateKnown: edited.date !== null,
      historicalAccess: null,
      body: converted.body,
      bodySha256: sha256Hex(Buffer.from(converted.body, 'utf8')),
    };
    const linked = linkBody(revision, converted.written, {
      targets: this.targets,
      attachments: new Set(stored.map(({ slot }) => slot.ref)),
      isGenerated: () => true,
    });
    await this.send(revision);
    for (const link of linked.links) await this.send(link);

    for (const note of [...draft.diagnostics, ...converted.diagnostics, ...linked.diagnostics]) await this.report(note);
    await this.entityNotes(key, meta, record, edited);
    await this.omitted(meta, pageRef);
    reportConversions(this.client.observe, draft.units, [...draft.diagnostics, ...converted.diagnostics], draft.substituted);
  }

  private async entityNotes(key: EntityKey, meta: EntityMeta, record: PageRecord, edited: { date: string | null; rounded: boolean }): Promise<void> {
    const pageRef = record.ref as BundleRef;
    const revisionRef = record.currentRevision as BundleRef;
    await this.report(
      diagnostic({
        suffix: 'missing_history',
        subject: 'history-access',
        sourceRef: pageRef,
        message: 'Earlier versions cannot be read and are not imported.',
      }),
    );
    if (meta.creatorId === null) await this.missing('missing_author', pageRef);
    if (meta.editorId === null) await this.missing('missing_author', revisionRef);
    const created = isoMillis(meta.createdAt);
    if (created.date === null) await this.missing('missing_dates', pageRef);
    if (edited.date === null) await this.missing('missing_dates', revisionRef);
    for (const [ref, original, time] of [
      [pageRef, meta.createdAt, created],
      [revisionRef, meta.editedAt, edited],
    ] as const) {
      if (!time.rounded) continue;
      await this.report(
        diagnostic({
          suffix: 'date_precision',
          sourceRef: ref,
          kind: 'static',
          message: `The time ${original} is rounded to milliseconds, which is the precision of a page.`,
        }),
      );
    }
    if (meta.titleChanged) {
      await this.report(this.lost(record, 'body_conversion', meta.id, 'title-changed', 'A part of the title is not imported.'));
    }
    for (const note of this.index.notes) {
      if (note.suffix === 'outside_selection' || note.key !== key) continue;
      if (note.suffix === 'missing_parent') {
        await this.report(diagnostic({ suffix: 'missing_parent', sourceRef: pageRef, message: 'The stated parent is not the one the page was found under.' }));
      } else {
        await this.report(
          diagnostic({
            suffix: 'path_shortened',
            sourceRef: pageRef,
            detailKey: note.suffix === 'untitled' ? 'untitled' : null,
            kind: 'static',
            message:
              note.suffix === 'untitled'
                ? 'A page without a title is placed under a name made from its identifier.'
                : 'The path of the page is shortened. The title is kept.',
          }),
        );
      }
    }
  }

  /** The data that is known to be there and is not imported. */
  private async omitted(meta: EntityMeta, pageRef: BundleRef): Promise<void> {
    const found = new Set<string>();
    // Comments are looked for on pages and rows only.
    if (meta.kind === 'page') {
      try {
        const comments = await this.client.comments(meta.id);
        if (comments.count > 0) found.add('comment');
        else if (comments.hasMore) this.commentsUnconfirmed = true;
      } catch (error) {
        if (!statusIn(error, [403])) throw error;
        this.commentsUnconfirmed = true;
      }
    }
    // The only data source of a database has no page of its own, so what it holds is reported on the database page.
    const merged = meta.kind === 'database' && meta.sources.length === 1 ? this.index.entities.get(`data_source:${meta.sources[0].id}`) : undefined;
    for (const held of [meta, merged]) {
      if (held?.icon) found.add('icon');
      if (held?.cover) found.add('cover');
    }
    for (const kind of found) {
      await this.report(
        diagnostic({
          suffix: 'omitted_data',
          subject: 'omitted-page-data',
          sourceRef: pageRef,
          detailKey: kind,
          omittedDataKind: kind,
          message: `The ${kind} of the page is not imported.`,
        }),
      );
    }
  }

  private async selectionNotes(): Promise<void> {
    const workspaceVerified = this.selection.workspaceId !== undefined;
    const basis = workspaceVerified ? 'The workspace was checked against the connection.' : 'The workspace and dataset keys are what the operator stated.';
    this.gaps.push(
      await this.report(
        diagnostic({
          suffix: 'coverage_limit',
          detailKey: workspaceVerified ? 'workspace-checked' : 'workspace-stated',
          message: `Only what the named roots hold and the connection can read is taken, and the number of other roots is unknown. ${basis} Related items that are not shared may be missing from values.`,
        }),
      ),
    );
    this.gaps.push(
      await this.report(diagnostic({ suffix: 'snapshot_limit', message: 'The source is read while it can change; it is not a snapshot of one moment.' })),
    );
    await this.report(
      diagnostic({
        suffix: 'unavailable_page_data',
        detailKey: this.commentsUnconfirmed ? 'comments-unconfirmed' : 'comments',
        message: `Only open comments on a page itself are looked for; resolved ones and those on blocks are not.${this.commentsUnconfirmed ? ' Not every page could be checked.' : ''}`,
      }),
    );
    if (this.attachmentCount === 0) {
      await this.report(diagnostic({ suffix: 'missing_permissions_scope', subject: 'permission', message: ACL_EVIDENCE }));
    }
    for (const field of [...this.missingFields].sort()) {
      await this.report(diagnostic({ suffix: 'person_attributes', detailKey: field, message: `Some users have no ${field}.` }));
    }
    for (const note of this.index.notes) {
      if (note.suffix !== 'outside_selection') continue;
      await this.report(
        information({ suffix: 'outside_selection', sourceLocation: note.id, message: 'A parent or a root that was not selected is not imported.' }),
      );
    }
  }
}

// --- adapter -----------------------------------------------------------------

export function createNotionAdapter(runtime?: SourceRuntime) {
  async function check(request: ImportCheckRequest): Promise<ImportCheckResult> {
    try {
      const { selection, client } = await connect(request, runtime);
      await client.authenticate(selection.workspaceId);
      for (const root of selection.roots) await probe(client, root);
      return { source: { instance: selection.instance, dataset: selection.dataset }, capabilities: capabilities(HISTORY_BASIS.check), diagnostics: [] };
    } catch (error) {
      if (!(error instanceof ImportSourceFailureError || (error instanceof ImportBundleError && error.code === 'import.bound.exceeded'))) throw error;
      const { code } = error;
      return {
        source: null,
        capabilities: {
          pages: { permissions: 'absent', history: 'unavailable' },
          attachments: { permissions: 'absent' },
          consistency: { snapshot: 'unknown', basis: [] },
          checkpoint: 'none',
        },
        diagnostics: [
          {
            kind: 'diagnostic',
            id: `notion:${code}`,
            code,
            message: new ImportBundleError(code).message,
            severity: 'blocking',
            information: 'none',
            subject: 'other',
            scope: 'selection',
            disposition: 'blocking',
            decisionScope: 'none',
          },
        ],
      };
    }
  }

  async function read(request: ImportReadRequest, sink: ImportSink): Promise<ImportReadResult> {
    if (request.checkpoint !== null) throw new ImportCheckpointInvalidError();
    const { source, limits } = request;
    const { selection, client, token } = await connect(request, runtime);
    if (
      source.kind !== SOURCE_KIND ||
      source.instance !== selection.instance ||
      source.dataset !== selection.dataset ||
      source.adapter.name !== NAME ||
      source.adapter.version !== version ||
      source.contractVersion !== CONTRACT_VERSION
    ) {
      throw fail('import.source.invalid_selection');
    }
    const index = await scanSelection(client, selection, limits);
    const extraction = new Extraction(client, index, sink, token, selection);
    await extraction.extract();
    await verifySelection(client, selection, index, limits);
    return { capabilities: capabilities(HISTORY_BASIS.read), gaps: extraction.gaps, zeroWork: false };
  }

  return { check, read };
}
