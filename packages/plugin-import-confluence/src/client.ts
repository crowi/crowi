/**
 * The selection, the site and the requests of one run. Every response is checked field by field; a field that does not
 * fit is reported as a `shape` before the run fails, and nothing of a response appears in a failure.
 */
import {
  createSourceHttp,
  type ImportJsonType,
  type ImportLimits,
  type ImportObserve,
  type ImportShapeProblem,
  type ImportSourceFailureCode,
  ImportSourceFailureError,
  type JsonValue,
  type SourceFile,
  type SourceHttp,
  SourceHttpError,
  type SourceRoute,
  type SourceRuntime,
} from '@crowi/import-contract';

import type { BudgetScope } from './budget';
import { CONFLUENCE_REQUESTS } from './observation';

export type Root = { kind: 'space' | 'page'; id: string };
export type ConfluenceSelection = { instance: string; dataset: string; email: string; roots: Root[] };

export type EntityKind = 'page' | 'folder' | 'whiteboard' | 'database' | 'embed' | 'other';
/** The kinds that can be read, listed and be a parent. */
export type ReadableKind = Exclude<EntityKind, 'other'>;
export type ContainerKind = Exclude<ReadableKind, 'page'>;

export interface SpaceMeta {
  id: string;
  key: string;
  name: string;
  status: 'current' | 'archived';
  homepageId: string | null;
}

export interface VersionMeta {
  number: number;
  authorId: string | null;
  createdAt: string | null;
}

/** A page or a non-page item as the service describes it. */
export interface EntityMeta {
  kind: ReadableKind;
  id: string;
  /** Empty when a non-page item has none. */
  title: string;
  status: 'current' | 'archived';
  spaceId: string;
  parentId: string | null;
  /** `unknown` for a parent type this source does not know. */
  parentKind: ReadableKind | 'unknown' | null;
  position: number | null;
  authorId: string | null;
  createdAt: string | null;
  version: VersionMeta | null;
  subtype: string | null;
  /** The storage format, only when it was asked for. */
  body: string | null;
}

export interface ChildMeta {
  id: string;
  status: 'current' | 'archived';
  title: string;
  type: string;
  spaceId: string;
  childPosition: number | null;
}

export interface AttachmentMeta {
  id: string;
  pageId: string;
  version: number;
  filename: string;
  fileSize: number;
  mediaType: string | null;
  fileId: string | null;
  authorId: string | null;
  createdAt: string | null;
}

export interface UserMeta {
  accountId: string;
  displayName: string | null;
  email: string | null;
}

const READABLE_KINDS: readonly ReadableKind[] = ['page', 'folder', 'whiteboard', 'database', 'embed'];
export const isReadableKind = (value: string): value is ReadableKind => (READABLE_KINDS as readonly string[]).includes(value);

const PLURAL: Record<ReadableKind, string> = { page: 'pages', folder: 'folders', whiteboard: 'whiteboards', database: 'databases', embed: 'embeds' };
export const CHILD_LABELS: Record<ReadableKind, string> = {
  page: CONFLUENCE_REQUESTS.pagesChildren,
  folder: CONFLUENCE_REQUESTS.foldersChildren,
  whiteboard: CONFLUENCE_REQUESTS.whiteboardsChildren,
  database: CONFLUENCE_REQUESTS.databasesChildren,
  embed: CONFLUENCE_REQUESTS.embedsChildren,
};
export const CONTAINER_LABELS: Record<ContainerKind, string> = {
  folder: CONFLUENCE_REQUESTS.foldersGet,
  whiteboard: CONFLUENCE_REQUESTS.whiteboardsGet,
  database: CONFLUENCE_REQUESTS.databasesGet,
  embed: CONFLUENCE_REQUESTS.embedsGet,
};

const V2 = '/wiki/api/v2';
const V1 = '/wiki/rest/api';
const MIN_INTERVAL_MS = 500;
const TITLE_BYTES = 64 * 1024;
const CURRENT_USER_TYPE = 'known';

const SEGMENT = '[^/]+';
const route = (path: string, label: string): SourceRoute => ({ method: 'GET', path: new RegExp(path), label });
const ROUTES: readonly SourceRoute[] = [
  route(`${V1}/user/current`, CONFLUENCE_REQUESTS.usersCurrent),
  route(`${V1}/user`, CONFLUENCE_REQUESTS.usersGet),
  route(`${V2}/spaces/${SEGMENT}`, CONFLUENCE_REQUESTS.spacesGet),
  route(`${V2}/spaces/${SEGMENT}/pages`, CONFLUENCE_REQUESTS.spacesPages),
  route(`${V2}/pages/${SEGMENT}`, CONFLUENCE_REQUESTS.pagesGet),
  ...READABLE_KINDS.map((kind) => route(`${V2}/${PLURAL[kind]}/${SEGMENT}/direct-children`, CHILD_LABELS[kind])),
  ...(Object.keys(CONTAINER_LABELS) as ContainerKind[]).map((kind) => route(`${V2}/${PLURAL[kind]}/${SEGMENT}`, CONTAINER_LABELS[kind])),
  route(`${V2}/pages/${SEGMENT}/attachments`, CONFLUENCE_REQUESTS.pagesAttachments),
  route(`${V1}/content/${SEGMENT}/child/attachment/${SEGMENT}/download`, CONFLUENCE_REQUESTS.attachmentsDownload),
  route(`/wiki/download/attachments/${SEGMENT}/${SEGMENT}`, CONFLUENCE_REQUESTS.attachmentsDownloadSite),
];

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const POSITIVE_ID = /^[1-9]\d*$/;
const DATE_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)$/;

const invalidSelection = () => new ImportSourceFailureError('import.source.invalid_selection');

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const bytesOf = (value: string): number => Buffer.byteLength(value, 'utf8');

/** A name of a selection: a non-empty, bounded string without surrounding space or control characters. */
const isName = (value: unknown, limits: ImportLimits): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value.trim() === value &&
  !LONE_SURROGATE.test(value) &&
  !CONTROL.test(value) &&
  bytesOf(value) <= limits.refFieldBytes;

export function parseSelection(value: JsonValue | undefined, limits: ImportLimits): ConfluenceSelection {
  if (!isObject(value) || Object.keys(value).sort().join() !== 'dataset,email,instance,roots') throw invalidSelection();
  const { instance, dataset, email, roots } = value as Record<string, unknown>;
  if (!isName(instance, limits) || !isName(dataset, limits)) throw invalidSelection();
  if (typeof email !== 'string' || email === '' || CONTROL.test(email) || LONE_SURROGATE.test(email) || /[\s:]/u.test(email)) throw invalidSelection();
  if (!Array.isArray(roots) || roots.length === 0) throw invalidSelection();
  const seen = new Set<string>();
  const parsed = roots.map((root: unknown): Root => {
    if (!isObject(root) || Object.keys(root).sort().join() !== 'id,kind') throw invalidSelection();
    const { kind, id } = root;
    if ((kind !== 'space' && kind !== 'page') || typeof id !== 'string' || !POSITIVE_ID.test(id) || id.length > limits.refFieldBytes) throw invalidSelection();
    const key = `${kind}:${id}`;
    if (seen.has(key)) throw invalidSelection();
    seen.add(key);
    return { kind, id };
  });
  return { instance, dataset, email, roots: parsed };
}

/** The https origin of `https://<site>.atlassian.net`, with or without `/wiki`. */
export function parseSite(locator: string): string {
  const url = URL.parse(locator);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    /[?#@]/.test(locator) ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/.test(url.hostname) ||
    !['/', '/wiki', '/wiki/'].includes(url.pathname)
  ) {
    throw invalidSelection();
  }
  return url.origin;
}

export interface ClientOptions {
  site: string;
  email: string;
  token: string;
  signal: AbortSignal;
  limits: ImportLimits;
  observe?: ImportObserve;
  runtime?: SourceRuntime;
}

/** The value of the `Authorization` header: the base64 of UTF-8 `email:token`. */
export const basicCredential = (email: string, token: string): string => Buffer.from(`${email}:${token}`, 'utf8').toString('base64');

export class ConfluenceClient {
  readonly site: string;
  private readonly http: SourceHttp;
  private readonly observe?: ImportObserve;
  private readonly limits: ImportLimits;

  constructor(options: ClientOptions) {
    this.site = options.site;
    this.limits = options.limits;
    this.observe = options.observe;
    this.http = createSourceHttp({
      origin: options.site,
      routes: ROUTES,
      headers: { Authorization: `Basic ${basicCredential(options.email, options.token)}`, Accept: 'application/json' },
      minIntervalMs: MIN_INTERVAL_MS,
      maxJsonBytes: options.limits.lineBytes,
      maxJsonNodes: options.limits.jsonNodes,
      signal: options.signal,
      observe: options.observe,
      runtime: options.runtime,
    });
  }

  // --- what is reported -------------------------------------------------------

  shape(request: string, field: string, problem: ImportShapeProblem, value: unknown, expected: ImportJsonType = 'string'): void {
    this.observe?.({ type: 'shape', request, field, expected, problem, value });
  }

  /** Reports a field that does not fit and fails. */
  private bad(request: string, field: string, problem: ImportShapeProblem, value: unknown, expected: ImportJsonType = 'string'): never {
    this.shape(request, field, problem, value, expected);
    throw new ImportSourceFailureError('import.source.invalid_response');
  }

  private object(request: string, field: string, value: unknown): Record<string, unknown> {
    if (!isObject(value)) this.bad(request, field, 'type', value, 'object');
    return value as Record<string, unknown>;
  }

  private text(request: string, field: string, value: unknown, options: { max?: number; empty?: boolean } = {}): string {
    if (typeof value !== 'string') this.bad(request, field, 'type', value);
    const text = value as string;
    if ((!options.empty && text === '') || LONE_SURROGATE.test(text) || bytesOf(text) > (options.max ?? TITLE_BYTES)) this.bad(request, field, 'format', value);
    return text;
  }

  private identifier(request: string, field: string, value: unknown): string {
    const text = this.text(request, field, value, { max: this.limits.refFieldBytes });
    if (CONTROL.test(text)) this.bad(request, field, 'format', value);
    return text;
  }

  private optionalId(request: string, field: string, value: unknown): string | null {
    return value === undefined || value === null || value === '' ? null : this.identifier(request, field, value);
  }

  private optionalText(request: string, field: string, value: unknown, max?: number): string | null {
    return value === undefined || value === null ? null : this.text(request, field, value, { max, empty: true });
  }

  private date(request: string, field: string, value: unknown): string | null {
    const text = this.optionalText(request, field, value, 64);
    if (text === null || text === '') return null;
    const match = DATE_TIME.exec(text);
    if (!match) this.bad(request, field, 'format', value);
    const [, year, month, day, hour, minute, second] = match as RegExpExecArray;
    const check = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
    if (
      check.getUTCFullYear() !== Number(year) ||
      check.getUTCMonth() !== Number(month) - 1 ||
      check.getUTCDate() !== Number(day) ||
      check.getUTCHours() !== Number(hour) ||
      check.getUTCMinutes() !== Number(minute) ||
      check.getUTCSeconds() !== Number(second) ||
      Number.isNaN(Date.parse(text))
    ) {
      this.bad(request, field, 'format', value);
    }
    return text;
  }

  private position(request: string, field: string, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) this.bad(request, field, 'type', value, 'number');
    return value as number;
  }

  private integer(request: string, field: string, value: unknown, minimum: number): number {
    if (typeof value !== 'number') this.bad(request, field, 'type', value, 'number');
    if (!Number.isSafeInteger(value) || (value as number) < minimum) this.bad(request, field, 'format', value, 'number');
    return value as number;
  }

  private status<T extends string>(request: string, field: string, value: unknown, known: readonly T[]): T {
    const text = this.text(request, field, value, { max: 64 });
    if (!(known as readonly string[]).includes(text)) this.bad(request, field, 'enum', value);
    return text as T;
  }

  private version(request: string, prefix: string, value: unknown, required: boolean): VersionMeta | null {
    if ((value === undefined || value === null) && !required) return null;
    const version = this.object(request, `${prefix}version`, value);
    return {
      number: this.integer(request, `${prefix}version.number`, version.number, 1),
      authorId: this.optionalId(request, `${prefix}version.authorId`, version.authorId),
      createdAt: this.date(request, `${prefix}version.createdAt`, version.createdAt),
    };
  }

  private entity(request: string, prefix: string, raw: unknown, kind: ReadableKind, statuses: readonly ('current' | 'archived')[]): EntityMeta {
    const item = this.object(request, `${prefix}id`, raw);
    const at = (field: string) => `${prefix}${field}`;
    const page = kind === 'page';
    const id = this.identifier(request, at('id'), item.id);
    const parentType = this.optionalText(request, at('parentType'), item.parentType, 64);
    const parentId = this.optionalId(request, at('parentId'), item.parentId);
    const parentKind = parentId === null ? null : parentType !== null && isReadableKind(parentType) ? parentType : 'unknown';
    // Not a failure: the item is kept with an unknown parent.
    if (parentKind === 'unknown') this.shape(request, at('parentType'), 'enum', item.parentType);
    const title = page ? this.text(request, at('title'), item.title) : (this.optionalText(request, at('title'), item.title) ?? '');
    return {
      kind,
      id,
      title,
      status: this.status(request, at('status'), item.status, statuses),
      spaceId: this.identifier(request, at('spaceId'), item.spaceId),
      parentId,
      parentKind,
      position: this.position(request, at('position'), item.position),
      authorId: this.optionalId(request, at('authorId'), item.authorId),
      createdAt: this.date(request, at('createdAt'), item.createdAt),
      version: this.version(request, prefix, item.version, page),
      subtype: this.optionalText(request, at('subtype'), item.subtype, 64),
      body: null,
    };
  }

  // --- single objects ---------------------------------------------------------

  private get(path: string, query?: Record<string, string>): Promise<unknown> {
    return this.http.json({ path, query: query && new URLSearchParams(query) });
  }

  /** The account of the credentials; anything but a known user is refused. */
  async getMe(): Promise<string> {
    const label = CONFLUENCE_REQUESTS.usersCurrent;
    const user = this.object(label, 'type', await this.get(`${V1}/user/current`));
    const refuse = (field: string, problem: ImportShapeProblem, value: unknown): never => {
      this.shape(label, field, problem, value);
      throw new ImportSourceFailureError('import.source.access_denied');
    };
    if (user.type !== CURRENT_USER_TYPE) refuse('type', 'enum', user.type);
    const { accountId } = user;
    if (typeof accountId !== 'string' || accountId === '' || CONTROL.test(accountId) || bytesOf(accountId) > this.limits.refFieldBytes) {
      refuse('accountId', 'type', accountId);
    }
    return accountId as string;
  }

  async getUser(accountId: string): Promise<UserMeta> {
    const label = CONFLUENCE_REQUESTS.usersGet;
    const user = this.object(label, 'accountId', await this.get(`${V1}/user`, { accountId }));
    return {
      accountId: this.identifier(label, 'accountId', user.accountId),
      displayName: this.optionalText(label, 'displayName', user.displayName),
      email: this.optionalText(label, 'email', user.email, this.limits.refFieldBytes),
    };
  }

  async getSpace(id: string): Promise<SpaceMeta> {
    const label = CONFLUENCE_REQUESTS.spacesGet;
    const space = this.object(label, 'id', await this.get(`${V2}/spaces/${encodeURIComponent(id)}`));
    const spaceId = this.identifier(label, 'id', space.id);
    if (spaceId !== id) this.bad(label, 'id', 'inconsistent', spaceId);
    return {
      id: spaceId,
      key: this.identifier(label, 'key', space.key),
      name: this.optionalText(label, 'name', space.name) ?? '',
      status: this.status(label, 'status', space.status, ['current', 'archived']),
      homepageId: this.optionalId(label, 'homepageId', space.homepageId),
    };
  }

  async getPage(id: string, options: { body?: boolean } = {}): Promise<EntityMeta> {
    const label = CONFLUENCE_REQUESTS.pagesGet;
    const query: Record<string, string> = { status: 'current', ...(options.body && { 'body-format': 'storage' }) };
    const raw = await this.get(`${V2}/pages/${encodeURIComponent(id)}`, query);
    const page = this.entity(label, '', raw, 'page', ['current']);
    if (page.id !== id) this.bad(label, 'id', 'inconsistent', page.id);
    if (!options.body) return page;
    const body = this.object(label, 'body', (raw as Record<string, unknown>).body);
    const storage = this.object(label, 'body.storage', body.storage);
    if (typeof storage.value !== 'string') this.bad(label, 'body.storage.value', 'type', storage.value);
    return { ...page, body: storage.value as string };
  }

  async getContainer(kind: ContainerKind, id: string): Promise<EntityMeta> {
    const label = CONTAINER_LABELS[kind];
    const item = this.entity(label, '', await this.get(`${V2}/${PLURAL[kind]}/${encodeURIComponent(id)}`), kind, ['current', 'archived']);
    if (item.id !== id) this.bad(label, 'id', 'inconsistent', item.id);
    return item;
  }

  // --- lists ------------------------------------------------------------------

  /**
   * Follows the `cursor` of the next page URL until neither `_links.next` nor the `Link` header gives one. Only the
   * cursor of that URL is used, with the query of the first request.
   */
  private async *list<T extends { id: string }>(
    label: string,
    path: string,
    query: Record<string, string>,
    scope: BudgetScope,
    parse: (item: unknown) => T,
  ): AsyncGenerator<T> {
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const search = new URLSearchParams(cursor === null ? query : { ...query, cursor });
      const response = await this.http.jsonPage({ path, query: search });
      const body = this.object(label, 'results', response.body);
      if (!Array.isArray(body.results)) this.bad(label, 'results', 'type', body.results, 'array');
      for (const raw of body.results as unknown[]) {
        const item = parse(raw);
        if (seen.has(item.id)) this.bad(label, 'results[].id', 'inconsistent', item.id);
        scope.charge(128 + 2 * bytesOf(item.id));
        seen.add(item.id);
        yield item;
      }
      const next = this.nextCursor(label, body, response.nextLink, `${this.site}${path}?${search.toString()}`);
      if (next === null) return;
      if (cursors.has(next)) this.bad(label, 'links.next', 'inconsistent', next);
      scope.charge(128 + 2 * bytesOf(next));
      cursors.add(next);
      cursor = next;
    }
  }

  private nextCursor(label: string, body: Record<string, unknown>, header: string | null, current: string): string | null {
    let links: Record<string, unknown> = {};
    if (body._links !== undefined && body._links !== null) links = this.object(label, 'links.next', body._links);
    let written: string | null = null;
    if (links.next !== undefined && links.next !== null) {
      if (typeof links.next !== 'string') this.bad(label, 'links.next', 'type', links.next);
      written = links.next as string;
    }
    if (written === null && header === null) return null;
    const cursorOf = (reference: string): string => {
      const url = URL.parse(reference, current);
      const base = new URL(current);
      const cursors = url?.searchParams.getAll('cursor');
      if (!url || url.origin !== base.origin || url.pathname !== base.pathname || cursors?.length !== 1 || cursors[0] === '') {
        this.bad(label, 'links.next', 'format', reference);
      }
      return (cursors as string[])[0];
    };
    const fromBody = written === null ? null : cursorOf(written);
    const fromHeader = header === null ? null : cursorOf(header);
    if (fromBody !== null && fromHeader !== null && fromBody !== fromHeader) this.bad(label, 'links.next', 'inconsistent', header);
    // Both are documented; only the header giving it is reported, and followed.
    if (fromBody === null) this.shape(label, 'links.next', 'inconsistent', undefined);
    return fromBody ?? fromHeader;
  }

  listSpacePages(spaceId: string, scope: BudgetScope): AsyncGenerator<EntityMeta> {
    const label = CONFLUENCE_REQUESTS.spacesPages;
    return this.list(label, `${V2}/spaces/${encodeURIComponent(spaceId)}/pages`, { status: 'current', limit: '250' }, scope, (item) =>
      this.entity(label, 'results[].', item, 'page', ['current']),
    );
  }

  listChildren(kind: ReadableKind, id: string, scope: BudgetScope): AsyncGenerator<ChildMeta> {
    const label = CHILD_LABELS[kind];
    return this.list(label, `${V2}/${PLURAL[kind]}/${encodeURIComponent(id)}/direct-children`, { limit: '250' }, scope, (raw): ChildMeta => {
      const item = this.object(label, 'results[].id', raw);
      return {
        id: this.identifier(label, 'results[].id', item.id),
        status: this.status(label, 'results[].status', item.status, ['current', 'archived']),
        title: this.optionalText(label, 'results[].title', item.title) ?? '',
        type: this.text(label, 'results[].type', item.type, { max: 128 }),
        spaceId: this.identifier(label, 'results[].spaceId', item.spaceId),
        childPosition: this.position(label, 'results[].childPosition', item.childPosition),
      };
    });
  }

  listAttachments(pageId: string, scope: BudgetScope): AsyncGenerator<AttachmentMeta> {
    const label = CONFLUENCE_REQUESTS.pagesAttachments;
    return this.list(label, `${V2}/pages/${encodeURIComponent(pageId)}/attachments`, { status: 'current', limit: '250' }, scope, (raw): AttachmentMeta => {
      const item = this.object(label, 'results[].id', raw);
      this.status(label, 'results[].status', item.status, ['current']);
      const version = this.version(label, 'results[].', item.version, true) as VersionMeta;
      const owner = this.identifier(label, 'results[].pageId', item.pageId);
      if (owner !== pageId) this.bad(label, 'results[].pageId', 'inconsistent', owner);
      return {
        id: this.identifier(label, 'results[].id', item.id),
        pageId: owner,
        version: version.number,
        filename: this.text(label, 'results[].title', item.title),
        fileSize: this.integer(label, 'results[].fileSize', item.fileSize, 0),
        mediaType: this.optionalText(label, 'results[].mediaType', item.mediaType, 256),
        fileId: this.optionalText(label, 'results[].fileId', item.fileId, this.limits.refFieldBytes),
        authorId: version.authorId,
        createdAt: this.date(label, 'results[].createdAt', item.createdAt),
      };
    });
  }

  // --- files ------------------------------------------------------------------

  /** Where the current version of an attachment is downloaded from. The URL may be signed: never record it. */
  attachmentLocation(pageId: string, attachmentId: string, version: number): Promise<URL> {
    const path = `${V1}/content/${encodeURIComponent(pageId)}/child/attachment/${encodeURIComponent(attachmentId)}/download`;
    return this.http.redirectLocation({ path, query: new URLSearchParams({ version: String(version), status: 'current' }) });
  }

  /** The same-site download path: the bytes, or one more redirect. */
  siteAttachmentLocation(location: URL, options: { maxBytes: number; expectedBytes: number }) {
    return this.http.openRoute({ path: location.pathname, query: location.searchParams, ...options });
  }

  openFile(url: URL, options: { label: string; maxBytes: number; expectedBytes: number }): Promise<SourceFile> {
    return this.http.openFile({ url, allowedHosts: [url.hostname], ...options });
  }
}

/**
 * What a failed request means here: with `missing`, a 403 or 404 means that code; any other status is a read failure.
 * A response that could not be understood, or one over its bound, keeps its own code.
 */
export function asSourceFailure(error: unknown, missing?: ImportSourceFailureCode): never {
  if (!(error instanceof SourceHttpError) || error.code === 'import.source.invalid_response' || error.code === 'import.source.result_limit') throw error;
  if (missing !== undefined && isForbiddenOrMissing(error)) throw new ImportSourceFailureError(missing);
  throw new ImportSourceFailureError('import.source.read_failed');
}

export const isForbiddenOrMissing = (error: unknown): boolean => error instanceof SourceHttpError && (error.status === 403 || error.status === 404);
