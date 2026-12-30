/**
 * The selection and the requests of the Notion source. Every request goes through the shared HTTP layer, which pins the
 * origin, spaces and retries requests and bounds sizes; only reading endpoints are allowed.
 */
import {
  canonicalJson,
  createSourceHttp,
  ImportBundleError,
  type ImportJsonType,
  type ImportLimits,
  type ImportObserve,
  type ImportShapeProblem,
  ImportSourceFailureError,
  IndexBudget,
  indexEntryCharge,
  type JsonValue,
  type SourceFile,
  type SourceHttp,
  SourceHttpError,
  type SourceRequest,
  type SourceRoute,
  type SourceRuntime,
} from '@crowi/import-contract';

import { asUuid } from './input';
import type { FieldName, RequestLabel } from './observations';
import type { EntityKind } from './types';

export const NOTION_ORIGIN = 'https://api.notion.com';
export const NOTION_VERSION = '2026-12-01';
/** Notion allows 180 requests a minute for one connection. */
export const MIN_INTERVAL_MS = 334;
/** The most rows one query returns. */
export const QUERY_RESULT_LIMIT = 10_000;
const PAGE_SIZE = 100;

export type Root = { kind: EntityKind; id: string };
export type NotionSelection = { instance: string; dataset: string; roots: Root[]; workspaceId?: string };

export type Json = Record<string, unknown>;

const SELECTION_KEYS = ['instance', 'dataset', 'roots', 'workspaceId'];
const ROOT_KINDS: readonly EntityKind[] = ['page', 'database', 'data_source'];
const CONTROL_OR_LONE_SURROGATE = /[\p{Cc}\p{Cs}]/u;

const invalidSelection = (): ImportSourceFailureError => new ImportSourceFailureError('import.source.invalid_selection');

const isStableName = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value !== '' && value.trim() === value && !CONTROL_OR_LONE_SURROGATE.test(value) && Buffer.byteLength(value, 'utf8') <= limit;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseRoot(value: unknown): Root {
  if (!isObject(value) || Object.keys(value).some((key) => key !== 'kind' && key !== 'id')) throw invalidSelection();
  const kind = ROOT_KINDS.find((candidate) => candidate === value.kind);
  if (kind === undefined) throw invalidSelection();
  try {
    return { kind, id: asUuid(value.id) };
  } catch {
    throw invalidSelection();
  }
}

export function parseSelection(value: JsonValue | undefined, limits: ImportLimits): NotionSelection {
  if (!isObject(value)) throw invalidSelection();
  try {
    canonicalJson(value, limits.selectionBytes, limits.jsonNodes);
  } catch (error) {
    if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw error;
    throw invalidSelection();
  }
  if (Object.keys(value).some((key) => !SELECTION_KEYS.includes(key))) throw invalidSelection();
  const { instance, dataset, roots, workspaceId } = value as Json;
  if (!isStableName(instance, limits.refFieldBytes) || !isStableName(dataset, limits.refFieldBytes)) throw invalidSelection();
  if (workspaceId !== undefined && !isStableName(workspaceId, limits.refFieldBytes)) throw invalidSelection();
  if (!Array.isArray(roots) || roots.length === 0) throw invalidSelection();
  const parsed = roots.map(parseRoot);
  if (new Set(parsed.map((root) => `${root.kind}:${root.id}`)).size !== parsed.length) throw invalidSelection();
  return { instance, dataset, roots: parsed, ...(workspaceId !== undefined && { workspaceId }) };
}

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const route = (method: 'GET' | 'POST', path: string, label: RequestLabel): SourceRoute => ({ method, path: new RegExp(`/v1/${path}`), label });

const ROUTES: readonly SourceRoute[] = [
  route('GET', 'users/me', 'users.me'),
  route('GET', `users/${ID}`, 'users.get'),
  route('GET', `pages/${ID}`, 'pages.get'),
  route('GET', `pages/${ID}/markdown`, 'pages.markdown'),
  route('GET', `pages/${ID}/properties/[^/]+`, 'pages.properties'),
  route('GET', `blocks/${ID}/children`, 'blocks.children'),
  route('GET', `blocks/${ID}`, 'blocks.get'),
  route('GET', `databases/${ID}`, 'databases.get'),
  route('GET', `data_sources/${ID}`, 'data_sources.get'),
  route('POST', `data_sources/${ID}/query`, 'data_sources.query'),
  route('GET', 'comments', 'comments.list'),
];

export interface NotionClientOptions {
  token: string | undefined;
  signal: AbortSignal;
  limits: ImportLimits;
  /** Passed to the HTTP layer as it is, so that it can report requests. */
  observe?: ImportObserve;
  runtime?: SourceRuntime;
}

export interface Principal {
  userId: string;
  workspaceId: string | null;
}

export type PropertyResponse = { kind: 'item'; item: Json } | { kind: 'list'; items: readonly Json[]; propertyItem: Json };

export class NotionClient {
  readonly limits: ImportLimits;
  readonly signal: AbortSignal;
  readonly observe: ImportObserve | undefined;
  private readonly http: SourceHttp;

  constructor(options: NotionClientOptions) {
    const { token, signal, limits, observe, runtime } = options;
    if (token === undefined || token === '' || /[\s\p{Cc}]/u.test(token)) throw new ImportSourceFailureError('import.source.access_denied');
    this.limits = limits;
    this.signal = signal;
    this.observe = observe;
    this.http = createSourceHttp({
      origin: NOTION_ORIGIN,
      routes: ROUTES,
      headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NOTION_VERSION },
      minIntervalMs: MIN_INTERVAL_MS,
      maxJsonBytes: limits.lineBytes,
      maxJsonNodes: limits.manifestJsonNodes,
      signal,
      runtime,
      observe,
    });
  }

  /** Reports something about the shape of a response; it changes nothing. */
  shape(request: RequestLabel, field: FieldName, expected: ImportJsonType, problem: ImportShapeProblem, value: unknown): void {
    this.observe?.({ type: 'shape', request, field, expected, problem, value });
  }

  /** The failure of a response that does not have the expected shape, reported before it is thrown. */
  invalid(request: RequestLabel, field: FieldName, expected: ImportJsonType, problem: ImportShapeProblem, value: unknown): ImportSourceFailureError {
    this.shape(request, field, expected, problem, value);
    return new ImportSourceFailureError('import.source.invalid_response');
  }

  asObject(request: RequestLabel, field: FieldName, value: unknown): Json {
    if (isObject(value)) return value;
    throw this.invalid(request, field, 'object', 'type', value);
  }

  asArray(request: RequestLabel, field: FieldName, value: unknown): readonly unknown[] {
    if (Array.isArray(value)) return value;
    throw this.invalid(request, field, 'array', 'type', value);
  }

  asString(request: RequestLabel, field: FieldName, value: unknown): string {
    if (typeof value === 'string') return value;
    throw this.invalid(request, field, 'string', 'type', value);
  }

  asBoolean(request: RequestLabel, field: FieldName, value: unknown): boolean {
    if (typeof value === 'boolean') return value;
    throw this.invalid(request, field, 'boolean', 'type', value);
  }

  asId(request: RequestLabel, field: FieldName, value: unknown): string {
    const text = this.asString(request, field, value);
    try {
      return asUuid(text);
    } catch {
      throw this.invalid(request, field, 'string', 'format', value);
    }
  }

  private async send(request: SourceRequest): Promise<unknown> {
    try {
      return await this.http.json({ ...request, numbers: 'text' });
    } catch (error) {
      // Only `authenticate` means a refused connection; elsewhere the status decides what the caller does.
      if (error instanceof SourceHttpError && error.code === 'import.source.access_denied') {
        throw new SourceHttpError('import.source.read_failed', error.status, error.reason);
      }
      throw error;
    }
  }

  /** A single object of the expected kind; a mismatched id would mean another object was returned. */
  private async object(request: RequestLabel, kind: string, path: string, id?: string): Promise<Json> {
    const response = this.asObject(request, 'object', await this.send({ path }));
    if (response.object !== kind) throw this.invalid(request, 'object', 'string', 'enum', response.object);
    if (id !== undefined && this.asId(request, 'id', response.id) !== id) throw this.invalid(request, 'id', 'string', 'inconsistent', response.id);
    return response;
  }

  /** `GET /users/me`: the connection the token belongs to, checked against the workspace the operator named. */
  async authenticate(workspaceId?: string): Promise<Principal> {
    let response: unknown;
    try {
      response = await this.http.json({ path: '/v1/users/me', numbers: 'text' });
    } catch (error) {
      if (error instanceof SourceHttpError && error.status === 401) throw new SourceHttpError('import.source.access_denied', 401, error.reason);
      throw error;
    }
    const user = this.asObject('users.me', 'object', response);
    if (user.object !== 'user') throw this.invalid('users.me', 'object', 'string', 'enum', user.object);
    const userId = this.asId('users.me', 'id', user.id);
    const bot = user.bot === undefined || user.bot === null ? {} : this.asObject('users.me', 'bot.workspace_id', user.bot);
    const found = bot.workspace_id;
    const actual = typeof found === 'string' ? found : null;
    if (workspaceId !== undefined && actual !== workspaceId) {
      this.shape('users.me', 'bot.workspace_id', 'string', actual === null ? 'type' : 'inconsistent', found);
      throw invalidSelection();
    }
    return { userId, workspaceId: actual };
  }

  user(id: string): Promise<Json> {
    return this.object('users.get', 'user', `/v1/users/${id}`, id);
  }

  page(id: string): Promise<Json> {
    return this.object('pages.get', 'page', `/v1/pages/${id}`, id);
  }

  /** A flag the response lacks is `null`: what it tells could not be checked. */
  async pageMarkdown(id: string): Promise<{ markdown: string; truncated: boolean | null; unknownBlockIds: readonly string[] | null }> {
    const response = this.asObject('pages.markdown', 'object', await this.send({ path: `/v1/pages/${id}/markdown` }));
    const markdown = this.asString('pages.markdown', 'markdown', response.markdown);
    const truncated = response.truncated === undefined ? null : this.asBoolean('pages.markdown', 'markdown.truncated', response.truncated);
    const unknown = response.unknown_block_ids === undefined ? null : this.asArray('pages.markdown', 'results[].id', response.unknown_block_ids);
    return { markdown, truncated, unknownBlockIds: unknown?.map((value) => this.asId('pages.markdown', 'results[].id', value)) ?? null };
  }

  /** The pages of a listing, each with its results; a repeated or missing cursor stops the run. */
  private async *listing(request: RequestLabel, make: (cursor: string | null) => SourceRequest): AsyncGenerator<Json> {
    const seen = new Set<string>();
    const budget = new IndexBudget(this.limits.indexBudgetBytes);
    let cursor: string | null = null;
    do {
      const response = this.asObject(request, 'object', await this.send(make(cursor)));
      if (response.object !== 'list') throw this.invalid(request, 'object', 'string', 'enum', response.object);
      this.asArray(request, 'results', response.results);
      const more = this.asBoolean(request, 'has_more', response.has_more);
      yield response;
      cursor = more ? this.nextCursor(request, response, seen, budget) : null;
    } while (cursor !== null);
  }

  private nextCursor(request: RequestLabel, response: Json, seen: Set<string>, budget: IndexBudget): string {
    const next = response.next_cursor;
    if (typeof next !== 'string' || next === '') throw this.invalid(request, 'next_cursor', 'string', 'type', next);
    if (seen.has(next)) throw this.invalid(request, 'next_cursor', 'string', 'inconsistent', next);
    budget.charge(indexEntryCharge(next));
    seen.add(next);
    return next;
  }

  private results(request: RequestLabel, response: Json): readonly Json[] {
    return (response.results as readonly unknown[]).map((value) => this.asObject(request, 'results[]', value));
  }

  private paged(path: string, cursor: string | null): SourceRequest {
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor !== null) query.set('start_cursor', cursor);
    return { path, query };
  }

  /** The blocks of one block or page, one response at a time. */
  async *children(blockId: string): AsyncGenerator<readonly Json[]> {
    for await (const response of this.listing('blocks.children', (cursor) => this.paged(`/v1/blocks/${blockId}/children`, cursor))) {
      yield this.results('blocks.children', response);
    }
  }

  block(id: string): Promise<Json> {
    return this.object('blocks.get', 'block', `/v1/blocks/${id}`, id);
  }

  database(id: string): Promise<Json> {
    return this.object('databases.get', 'database', `/v1/databases/${id}`, id);
  }

  dataSource(id: string): Promise<Json> {
    return this.object('data_sources.get', 'data_source', `/v1/data_sources/${id}`, id);
  }

  /** The results of an unfiltered query, archived rows included, one response at a time. */
  async *query(dataSourceId: string): AsyncGenerator<readonly Json[]> {
    const request = 'data_sources.query';
    const pages = this.listing(request, (cursor) => ({
      method: 'POST',
      path: `/v1/data_sources/${dataSourceId}/query`,
      body: { archive_status: 'all', page_size: PAGE_SIZE, ...(cursor !== null && { start_cursor: cursor }) },
    }));
    let total = 0;
    for await (const response of pages) {
      const results = this.results(request, response);
      const status = response.request_status;
      total += results.length;
      if (status !== undefined && status !== null) {
        const type = this.asObject(request, 'request_status.type', status).type;
        if (type !== 'complete') {
          this.shape(request, 'request_status.type', 'string', 'enum', type);
          throw new ImportSourceFailureError('import.source.result_limit');
        }
      } else if (total >= QUERY_RESULT_LIMIT) {
        throw new ImportSourceFailureError('import.source.result_limit');
      }
      yield results;
    }
  }

  /** One property of a page: a single item, or every item of a paginated list with the last `property_item`. */
  async property(pageId: string, propertyId: string): Promise<PropertyResponse> {
    const request = 'pages.properties';
    // The id is already URL encoded; it is one segment and is sent as it is.
    if (!/^[^/?#\\\s]+$/.test(propertyId) || propertyId === '.' || propertyId === '..') {
      throw this.invalid(request, 'properties[].id', 'string', 'format', propertyId);
    }
    const path = `/v1/pages/${pageId}/properties/${propertyId}`;
    const items: Json[] = [];
    let propertyItem: Json = {};
    let cursor: string | null = null;
    const seen = new Set<string>();
    const budget = new IndexBudget(this.limits.indexBudgetBytes);
    for (;;) {
      const response = this.asObject(request, 'object', await this.send(this.paged(path, cursor)));
      if (response.object === 'property_item' && cursor === null) return { kind: 'item', item: response };
      if (response.object !== 'list') throw this.invalid(request, 'object', 'string', 'enum', response.object);
      propertyItem = this.asObject(request, 'property_item.type', response.property_item);
      for (const value of this.asArray(request, 'results', response.results)) {
        const item = this.asObject(request, 'results[]', value);
        budget.charge(indexEntryCharge(JSON.stringify(item)));
        items.push(item);
      }
      if (!this.asBoolean(request, 'has_more', response.has_more)) return { kind: 'list', items, propertyItem };
      cursor = this.nextCursor(request, response, seen, budget);
    }
  }

  /** Whether the page has an open comment of its own. Needs the capability to read comments. */
  async comments(pageId: string): Promise<{ count: number; hasMore: boolean }> {
    const query = new URLSearchParams({ block_id: pageId, page_size: '1' });
    const response = this.asObject('comments.list', 'object', await this.send({ path: '/v1/comments', query }));
    if (response.object !== 'list') throw this.invalid('comments.list', 'object', 'string', 'enum', response.object);
    const results = this.asArray('comments.list', 'results', response.results);
    return { count: results.length, hasMore: this.asBoolean('comments.list', 'has_more', response.has_more) };
  }

  /** A file of a signed URL. The token stays with the API: the HTTP layer sends no authorization header here. */
  openFile(url: URL): Promise<SourceFile> {
    const label: RequestLabel = 'files.download';
    return this.http.openFile({ url, allowedHosts: [url.hostname], maxBytes: this.limits.blobBytes, label });
  }
}
