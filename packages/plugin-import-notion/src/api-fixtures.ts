/**
 * Anonymous responses built by hand from the examples of the official reference, and a fake `fetch` that serves them.
 * None of them has been checked against the running service, and nothing here settles what the documents leave open
 * (folders, file hosts, signed embeds, synced copies, wiki databases, custom pages, meeting notes, partial users).
 *
 * https://developers.notion.com/reference/page
 * https://developers.notion.com/reference/block
 * https://developers.notion.com/reference/database
 * https://developers.notion.com/reference/data-source
 * https://developers.notion.com/reference/query-a-data-source
 * https://developers.notion.com/reference/property-item-object
 * https://developers.notion.com/reference/pagination
 */
import type { SourceRuntime } from '@crowi/import-contract';

import { rt, uuid } from './test-fixtures';

export { rt, uuid };

export const TOKEN = 'ntn_EXAMPLE-not-a-real-token';

export type Fixture = Record<string, unknown>;

export const parentPage = (id: string) => ({ type: 'page_id', page_id: id });
export const parentDatabase = (id: string) => ({ type: 'database_id', database_id: id });
export const parentDataSource = (id: string) => ({ type: 'data_source_id', data_source_id: id });
export const parentBlock = (id: string) => ({ type: 'block_id', block_id: id });
export const WORKSPACE = { type: 'workspace', workspace: true };

const EDITED = '2025-01-02T03:04:05.000Z';
const AUTHOR = { object: 'user', id: uuid(0xa1) };

const titleValue = (title: string) => ({ id: 'title', type: 'title', title: rt(title) });

const pageObject = (id: string, parent: unknown, title: string, extra: Fixture = {}): Fixture => ({
  object: 'page',
  id,
  parent,
  created_time: EDITED,
  last_edited_time: EDITED,
  created_by: AUTHOR,
  last_edited_by: AUTHOR,
  in_trash: false,
  is_archived: false,
  url: `https://www.notion.so/example/${id.replace(/-/g, '')}`,
  icon: null,
  cover: null,
  properties: { Name: titleValue(title) },
  ...extra,
});

const blockObject = (id: string, type: string, payload: unknown = {}, extra: Fixture = {}): Fixture => ({
  object: 'block',
  id,
  type,
  [type]: payload,
  has_children: false,
  in_trash: false,
  last_edited_time: EDITED,
  created_by: AUTHOR,
  ...extra,
});

const paragraph = (id: string, text: string, extra: Fixture = {}) => blockObject(id, 'paragraph', { rich_text: rt(text) }, extra);
const childPage = (id: string, title: string) => blockObject(id, 'child_page', { title }, { has_children: true });
const childDatabase = (id: string, title: string) => blockObject(id, 'child_database', { title });

const databaseObject = (id: string, parent: unknown, title: string, sources: readonly { id: string; name: string }[], extra: Fixture = {}): Fixture => ({
  object: 'database',
  id,
  parent,
  title: rt(title),
  description: [],
  data_sources: sources,
  in_trash: false,
  url: `https://www.notion.so/example/${id.replace(/-/g, '')}`,
  ...extra,
});

const dataSourceObject = (id: string, database: string, title: string, extra: Fixture = {}): Fixture => ({
  object: 'data_source',
  id,
  parent: parentDatabase(database),
  database_parent: WORKSPACE,
  title: rt(title),
  description: [],
  properties: {
    Status: { id: 'b%3Fc', name: 'Status', type: 'status' },
    Name: { id: 'title', name: 'Name', type: 'title' },
  },
  in_trash: false,
  ...extra,
});

const list = (results: readonly unknown[], extra: Fixture = {}): Fixture => ({
  object: 'list',
  results,
  has_more: false,
  next_cursor: null,
  ...extra,
});

/** The builders of the objects the service answers with. */
export const apiFixtures = { titleValue, pageObject, blockObject, paragraph, childPage, childDatabase, databaseObject, dataSourceObject, list };

export interface World {
  me?: Fixture;
  users?: Record<string, Fixture>;
  pages?: Record<string, Fixture>;
  /** By page id; a page without one answers with an empty Markdown. */
  markdown?: Record<string, Fixture>;
  /** By block or page id; a container without one has no children. */
  blocks?: Record<string, readonly Fixture[]>;
  databases?: Record<string, Fixture>;
  dataSources?: Record<string, Fixture>;
  rows?: Record<string, readonly Fixture[]>;
  /** By `<page id>/<property id>`. */
  properties?: Record<string, Fixture>;
  /** Answers before the tables above; a number is that status. */
  answer?: (call: Call) => Fixture | number | undefined;
  /** Answers a file download, which is a request to another host and carries no token. */
  files?: (url: URL) => Response;
}

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Fixture | null;
  headers: Record<string, string>;
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const defaultMe: Fixture = { object: 'user', id: uuid(0xb0), type: 'bot', name: 'Example connection', bot: { workspace_id: uuid(0xc0) } };

function route(world: World, call: Call): Fixture | number | undefined {
  const [head, id, rest, property] = call.path.slice('/v1/'.length).split('/');
  if (head === 'users') return id === 'me' ? (world.me ?? defaultMe) : (world.users?.[id] ?? 404);
  if (head === 'pages' && rest === undefined) return world.pages?.[id] ?? 404;
  if (head === 'pages' && rest === 'markdown') {
    return world.markdown?.[id] ?? { object: 'page_markdown', id, markdown: '', truncated: false, unknown_block_ids: [] };
  }
  if (head === 'pages' && rest === 'properties') return world.properties?.[`${id}/${property}`] ?? 404;
  if (head === 'blocks' && rest === 'children') return list(world.blocks?.[id] ?? []);
  if (head === 'databases') return world.databases?.[id] ?? 404;
  if (head === 'blocks' && rest === undefined)
    return (
      Object.values(world.blocks ?? {})
        .flat()
        .find((block) => block.id === id) ?? 404
    );
  if (head === 'comments') return list([]);
  if (head === 'data_sources' && rest === 'query') return list(world.rows?.[id] ?? []);
  if (head === 'data_sources') return world.dataSources?.[id] ?? 404;
  return undefined;
}

export function fakeNotion(world: World): { calls: Call[]; downloads: string[]; runtime: SourceRuntime; world: World } {
  const calls: Call[] = [];
  const downloads: string[] = [];
  let time = 0;
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = { ...(init.headers as Record<string, string>) };
    if (url.origin !== 'https://api.notion.com' && world.files && headers.Authorization === undefined) {
      downloads.push(url.href);
      return world.files(url);
    }
    if (url.origin !== 'https://api.notion.com' || headers.Authorization !== `Bearer ${TOKEN}` || headers['Notion-Version'] !== '2026-12-01') {
      throw new Error('unexpected request');
    }
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: init.body ? (JSON.parse(String(init.body)) as Fixture) : null,
      headers,
    };
    calls.push(call);
    const answer = world.answer?.(call) ?? route(world, call);
    if (answer === undefined) throw new Error('unexpected request');
    return typeof answer === 'number' ? json({ object: 'error', status: answer }, answer) : json(answer);
  };
  const runtime: SourceRuntime = {
    fetch: fetch as typeof globalThis.fetch,
    now: () => time,
    // A request timeout stays pending; every other wait passes at once and moves the clock.
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        const aborted = () => reject(new Error('aborted'));
        if (signal.aborted) return aborted();
        signal.addEventListener('abort', aborted, { once: true });
        if (ms >= 30_000) return;
        time += ms;
        resolve();
      }),
  };
  return { calls, downloads, runtime, world };
}
