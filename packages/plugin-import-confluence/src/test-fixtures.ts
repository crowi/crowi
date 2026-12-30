// Hand-written storage format and the reading back of a converted body; not part of the public API.
import {
  applyFrontmatter,
  applyGithubAlerts,
  applyImageAttrs,
  applyMentions,
  applyNormalizeHtmlBreaks,
  applyRawSpaceLinks,
  applyWikiLinks,
  createCrowiProfileProcessor,
  encodeBundleRef,
  enumerateBodyRewriteSites,
  IMPORT_LIMITS,
  type ImportLimits,
  type RevisionRecord,
  sha256Hex,
} from '@crowi/import-contract';

import { convertStorage } from './conversion';
import { createReferenceContext, linkBody } from './references';
import { parseStorage } from './storage';
import type { AttachmentTarget, ConvertedBody, PageSource, PageTarget } from './types';

export const SITE = 'https://wiki.example.test';

export const page: PageSource = { id: '100', spaceKey: 'DOC', revision: encodeBundleRef('revision', '100:current') };

export const PAGES: PageTarget[] = [
  { id: '100', spaceKey: 'DOC', title: 'Source' },
  { id: '200', spaceKey: 'DOC', title: 'Target page' },
  { id: '300', spaceKey: 'OTHER', title: 'Target page' },
  { id: '400', spaceKey: 'DOC', title: 'Twin' },
  { id: '401', spaceKey: 'DOC', title: 'Twin' },
];

export const ATTACHMENTS: AttachmentTarget[] = [
  { id: 'a1', pageId: '100', version: 1, filename: 'photo.png', sizeBytes: 10 },
  { id: 'a2', pageId: '200', version: 3, filename: 'photo.png', sizeBytes: 10 },
  { id: 'a3', pageId: '100', version: 1, filename: "Bob's.png", sizeBytes: 10 },
];

export const PEOPLE = new Map([['acc-1', 'Alice Example']]);

export const context = (
  overrides: { pages?: readonly PageTarget[]; attachments?: readonly AttachmentTarget[]; people?: ReadonlyMap<string, string>; site?: string } = {},
) => createReferenceContext({ site: SITE, pages: PAGES, attachments: ATTACHMENTS, people: PEOPLE, ...overrides });

export const limits = (overrides: Partial<Record<keyof ImportLimits, number>> = {}): ImportLimits => ({ ...IMPORT_LIMITS, ...overrides }) as ImportLimits;

export const convert = (storage: string, references = context(), bounds: ImportLimits = IMPORT_LIMITS): ConvertedBody =>
  convertStorage(page, parseStorage(storage, bounds), references, bounds);

export const revisionOf = (body: string): RevisionRecord => ({
  kind: 'revision',
  ref: page.revision,
  page: encodeBundleRef('page', page.id),
  author: null,
  ordinal: 0,
  date: null,
  dateKnown: false,
  current: true,
  body,
  bodySha256: sha256Hex(Buffer.from(body, 'utf8')),
  historicalAccess: null,
});

/** Converts and checks that the parser reads exactly the written destinations. */
export function convertAndLink(storage: string, references = context()) {
  const converted = convert(storage, references);
  expect(enumerateBodyRewriteSites(converted.body).sites.map((site) => site.destination.address)).toEqual(converted.written.map((link) => link.address));
  return { ...converted, linked: linkBody(revisionOf(converted.body), converted.written, references) };
}

export interface Run {
  t: string;
  /** Sorted letters of `b`old, `c`ode, `i`talic and `s`trikethrough. */
  m: string;
  l?: string;
  img?: boolean;
}

export type Shape =
  | { type: 'p'; runs: Run[] }
  | { type: 'h'; depth: number; runs: Run[] }
  | { type: 'list'; ordered: boolean; start: number | null; items: { checked: boolean | null; children: Shape[] }[] }
  | { type: 'quote'; alert: string | null; children: Shape[] }
  | { type: 'code'; lang: string | null; value: string }
  | { type: 'table'; rows: Run[][][] }
  | { type: 'hr' }
  | { type: 'comment' }
  | { type: 'other'; name: string };

interface Node {
  type: string;
  value?: string;
  children?: Node[];
  url?: string;
  alt?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  lang?: string | null;
  variant?: string;
}

const TAG_MARKS: Record<string, string> = { strong: 'b', em: 'i', del: 's' };
const attribute = (html: string, name: string): string =>
  (new RegExp(`${name}="([^"]*)"`).exec(html)?.[1] ?? '')
    .replace(/&#124;/g, '|')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

function runsOf(nodes: Node[]): Run[] {
  const runs: Run[] = [];
  const add = (run: Run): void => {
    if (run.t === '' && !run.img) return;
    const last = runs[runs.length - 1];
    if (last && !last.img && !run.img && last.m === run.m && last.l === run.l) last.t += run.t;
    else runs.push(run);
  };
  const open: string[] = [];
  let anchor: string | undefined;
  const visit = (node: Node, marks: string[], link: string | undefined): void => {
    const target = link ?? anchor;
    const run = (t: string, extra: string[] = []): void =>
      add({ t, m: [...new Set([...marks, ...open, ...extra])].sort().join(''), ...(target === undefined ? {} : { l: target }) });
    if (node.type === 'text') run(node.value as string);
    else if (node.type === 'break') run('\n');
    else if (node.type === 'inlineCode') run(node.value as string, ['c']);
    else if (node.type === 'html') {
      const html = node.value as string;
      const tag = /^<(\/?)([a-z]+)>$/.exec(html);
      if (tag?.[2] === 'br') run('\n');
      else if (tag && TAG_MARKS[tag[2]]) {
        if (tag[1]) open.splice(open.lastIndexOf(TAG_MARKS[tag[2]]), 1);
        else open.push(TAG_MARKS[tag[2]]);
      } else if (html.startsWith('<a ')) anchor = attribute(html, 'href');
      else if (html === '</a>') anchor = undefined;
      else if (html.startsWith('<img ')) add({ t: attribute(html, 'alt'), m: '', l: `${anchor} ${attribute(html, 'src')}`, img: true });
      else run(`<unexpected html ${html}>`);
    } else if (node.type === 'image') add({ t: node.alt ?? '', m: '', l: node.url, img: true });
    else {
      const mark = node.type === 'strong' ? 'b' : node.type === 'emphasis' ? 'i' : node.type === 'delete' ? 's' : null;
      if (node.type === 'link') for (const child of node.children ?? []) visit(child, marks, node.url);
      else if (mark) for (const child of node.children ?? []) visit(child, [...marks, mark], link);
      else run(`<unexpected ${node.type}>`);
    }
  };
  for (const node of nodes) visit(node, [], undefined);
  return runs;
}

function shapeOf(node: Node): Shape {
  const children = node.children ?? [];
  if (node.type === 'paragraph') return { type: 'p', runs: runsOf(children) };
  if (node.type === 'crowiFigure') return { type: 'p', runs: runsOf(children) };
  if (node.type === 'heading') return { type: 'h', depth: node.depth as number, runs: runsOf(children) };
  if (node.type === 'blockquote') return { type: 'quote', alert: null, children: children.map(shapeOf) };
  if (node.type === 'crowiAlert') return { type: 'quote', alert: node.variant ?? '', children: children.map(shapeOf) };
  if (node.type === 'code') return { type: 'code', lang: node.lang ?? null, value: node.value as string };
  if (node.type === 'table') return { type: 'table', rows: children.map((row) => (row.children ?? []).map((cell) => runsOf(cell.children ?? []))) };
  if (node.type === 'thematicBreak') return { type: 'hr' };
  if (node.type === 'html' && node.value === '<!-- -->') return { type: 'comment' };
  if (node.type === 'html' && /^(<br>)+$/.test(node.value as string)) {
    return { type: 'p', runs: [{ t: '\n'.repeat((node.value as string).length / 4), m: '' }] };
  }
  if (node.type === 'list') {
    return {
      type: 'list',
      ordered: node.ordered === true,
      start: node.start ?? null,
      items: children.map((item) => ({ checked: item.checked ?? null, children: (item.children ?? []).map(shapeOf) })),
    };
  }
  return { type: 'other', name: `${node.type} ${node.value ?? ''}` };
}

function parse(body: string, profile: 'core' | 'katex'): Shape[] {
  const tree = createCrowiProfileProcessor(profile).parse(body);
  applyFrontmatter(tree);
  applyGithubAlerts(tree, body);
  applyRawSpaceLinks(tree, body, { rawSpaceLinks: [] });
  applyImageAttrs(tree);
  applyWikiLinks(tree, { wikiLinks: [] });
  applyMentions(tree, { mentions: [] });
  applyNormalizeHtmlBreaks(tree);
  return (tree.children as unknown as Node[]).map(shapeOf);
}

/** The body as the parser reads it, with the math plugin and without. */
export function readBack(body: string): Shape[] {
  const shapes = parse(body, 'core');
  expect(parse(body, 'katex')).toEqual(shapes);
  return shapes;
}

export const textOf = (runs: Run[]): string => runs.map((run) => run.t).join('');

/** XML text or attribute content. */
export const xml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// --- a fake Confluence Cloud --------------------------------------------------

/*
 * The responses below are made by hand from the official descriptions of the REST API:
 *   https://developer.atlassian.com/cloud/confluence/rest/v2/
 *   https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-users/
 *   https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-content---attachments/
 * 公式の説明に基づく。実物の応答で確認していない (the README lists the points that are unconfirmed, U1 to U11).
 * Every name, address and secret is made up. No request leaves the process: an unexpected one is rejected.
 */

export const CLOUD = 'https://example.atlassian.net';
export const LOCATOR = `${CLOUD}/wiki`;
export const EMAIL = 'migration@example.com';
export const TOKEN = 'made-up-token-0123456789';
export const SIGNATURE = 'made-up-signature-abcdefghij';

export interface SpaceDto {
  id: string;
  key: string;
  name: string;
  status: string;
  homepageId?: string | null;
}

export interface ItemDto {
  id: string;
  status: string;
  title?: string;
  spaceId: string;
  parentId?: string | null;
  parentType?: string | null;
  position?: number | null;
  authorId?: string | null;
  createdAt?: string | null;
  version?: { number: number; authorId?: string | null; createdAt?: string | null };
  subtype?: string | null;
}

export interface PageDto extends ItemDto {
  storage: string;
  /** Left out of the listing of its space. */
  unlisted?: boolean;
}

export interface ContainerDto extends ItemDto {
  kind: 'folder' | 'whiteboard' | 'database' | 'embed';
}

export interface AttachmentDto {
  id: string;
  pageId: string;
  title: string;
  version: number;
  mediaType?: string | null;
  fileId?: string | null;
  authorId?: string | null;
  createdAt?: string | null;
  bytes: Uint8Array;
  /** Declared instead of the length of `bytes`. */
  fileSize?: number;
  /** Answers the download with this status. */
  status?: number;
}

export interface SiteModel {
  me: { type: string; accountId?: string };
  spaces: SpaceDto[];
  pages: PageDto[];
  containers: ContainerDto[];
  attachments: AttachmentDto[];
  users: Record<string, { displayName?: string | null; email?: string | null; status?: number }>;
  /** Children the listing of an item reports beside those of the model. */
  extraChildren: Record<string, { id: string; status: string; title?: string; type: string; spaceId: string; childPosition?: number }[]>;
}

export const spaceDto = (overrides: Partial<SpaceDto> = {}): SpaceDto => ({
  id: '10',
  key: 'DOC',
  name: 'Handbook',
  status: 'current',
  homepageId: '101',
  ...overrides,
});

export const pageDto = (id: string, overrides: Partial<PageDto> = {}): PageDto => ({
  id,
  status: 'current',
  title: `Page ${id}`,
  spaceId: '10',
  parentId: null,
  parentType: null,
  position: Number(id),
  authorId: 'account-a',
  createdAt: '2024-01-02T03:04:05.000Z',
  version: { number: 7, authorId: 'account-b', createdAt: '2024-02-03T04:05:06.000Z' },
  subtype: null,
  storage: `<p>Body of ${id}</p>`,
  ...overrides,
});

export const folderDto = (id: string, overrides: Partial<ContainerDto> = {}): ContainerDto => ({
  kind: 'folder',
  id,
  status: 'current',
  title: `Folder ${id}`,
  spaceId: '10',
  parentId: null,
  parentType: null,
  position: Number(id),
  authorId: 'account-a',
  createdAt: '2024-01-02T03:04:05.000Z',
  ...overrides,
});

export const attachmentDto = (id: string, pageId: string, overrides: Partial<AttachmentDto> = {}): AttachmentDto => ({
  id,
  pageId,
  title: `file-${id}.bin`,
  version: 2,
  mediaType: 'application/octet-stream',
  fileId: `file-id-${id}`,
  authorId: 'account-a',
  createdAt: '2024-01-02T03:04:05.000Z',
  bytes: Buffer.from(`bytes of ${id}`),
  ...overrides,
});

/** The example of the operations page: a homepage 101, a folder 102 and, under it, page 103 with an attachment. */
export const handbook = (): SiteModel => ({
  me: { type: 'known', accountId: 'account-me' },
  spaces: [spaceDto()],
  pages: [pageDto('101', { title: 'Home', storage: '<p>Welcome</p>' }), pageDto('103', { parentId: '102', parentType: 'folder' })],
  containers: [folderDto('102', { parentId: '101', parentType: 'page' })],
  attachments: [attachmentDto('200', '103')],
  users: {
    'account-me': { displayName: 'Example Migrator', email: null },
    'account-a': { displayName: 'Example Author A', email: 'author-a@example.com' },
    'account-b': { displayName: 'Example Editor B', email: null },
  },
  extraChildren: {},
});

export interface Call {
  url: URL;
  headers: Record<string, string>;
}

export type Override = (url: URL, call: Call) => Response | undefined | Promise<Response | undefined>;

export const jsonResponse = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

export const statusResponse = (status: number): Response => new Response('', { status });

export const redirectResponse = (location: string): Response => new Response('', { status: 302, headers: { location } });

export const fileResponse = (bytes: Uint8Array, headers: Record<string, string> = {}): Response =>
  new Response(Buffer.from(bytes), { status: 200, headers: { 'content-length': String(bytes.byteLength), ...headers } });

/** A clock that passes every short wait at once; the timeouts never fire unless aborted. */
export function testClock() {
  let time = 1_000_000;
  const slept: number[] = [];
  return {
    slept,
    now: () => time,
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      if (ms >= 30_000) return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      slept.push(ms);
      time += ms;
      return Promise.resolve();
    },
  };
}

const CHILD_KINDS = ['page', 'folder', 'whiteboard', 'database', 'embed'] as const;

const itemOf = (item: ItemDto) => {
  const { storage: _storage, unlisted: _unlisted, kind: _kind, ...fields } = item as Partial<PageDto> & ContainerDto;
  return fields;
};

const attachmentOf = (item: AttachmentDto) => ({
  id: item.id,
  status: 'current',
  title: item.title,
  pageId: item.pageId,
  mediaType: item.mediaType,
  fileId: item.fileId,
  fileSize: item.fileSize ?? item.bytes.byteLength,
  createdAt: item.createdAt,
  version: { number: item.version, authorId: item.authorId, createdAt: item.createdAt },
});

function answer(model: SiteModel, url: URL): Response {
  if (url.hostname === 'api.media.atlassian.com') {
    const item = model.attachments.find((attachment) => attachment.id === url.pathname.split('/')[2]);
    return item ? fileResponse(item.bytes) : statusResponse(404);
  }
  if (url.origin !== CLOUD) throw new TypeError(`unexpected request ${url.origin}${url.pathname}`);
  const path = url.pathname;
  const list = (items: unknown[]) => jsonResponse({ results: items });
  let match: RegExpExecArray | null;
  if (path === '/wiki/rest/api/user/current') return jsonResponse(model.me);
  if (path === '/wiki/rest/api/user') {
    const accountId = url.searchParams.get('accountId') as string;
    const user = model.users[accountId];
    if (!user || user.status) return statusResponse(user?.status ?? 404);
    return jsonResponse({ type: 'known', accountId, displayName: user.displayName, email: user.email });
  }
  if ((match = /^\/wiki\/api\/v2\/spaces\/(\d+)$/.exec(path))) {
    const space = model.spaces.find((item) => item.id === match?.[1]);
    return space ? jsonResponse(space) : statusResponse(404);
  }
  if ((match = /^\/wiki\/api\/v2\/spaces\/(\d+)\/pages$/.exec(path))) {
    return list(model.pages.filter((page) => page.spaceId === match?.[1] && !page.unlisted).map(itemOf));
  }
  if ((match = /^\/wiki\/api\/v2\/pages\/(\d+)\/attachments$/.exec(path))) {
    return list(model.attachments.filter((item) => item.pageId === match?.[1]).map(attachmentOf));
  }
  if ((match = /^\/wiki\/api\/v2\/(page|folder|whiteboard|database|embed)s\/(\d+)\/direct-children$/.exec(path))) {
    const [, kind, id] = match;
    const children = [
      ...model.pages.filter((page) => page.parentId === id && page.parentType === kind).map((page) => ({ item: page as ItemDto, type: 'page' })),
      ...model.containers.filter((item) => item.parentId === id && item.parentType === kind).map((item) => ({ item: item as ItemDto, type: item.kind })),
    ].map(({ item, type }) => ({ id: item.id, status: item.status, title: item.title, type, spaceId: item.spaceId, childPosition: item.position }));
    return list([...children, ...(model.extraChildren[id] ?? [])]);
  }
  if ((match = /^\/wiki\/api\/v2\/(page|folder|whiteboard|database|embed)s\/(\d+)$/.exec(path))) {
    const [, kind, id] = match;
    if (!(CHILD_KINDS as readonly string[]).includes(kind)) return statusResponse(404);
    const item = kind === 'page' ? model.pages.find((page) => page.id === id) : model.containers.find((found) => found.id === id && found.kind === kind);
    if (!item) return statusResponse(404);
    if (kind !== 'page' || url.searchParams.get('body-format') !== 'storage') return jsonResponse(itemOf(item));
    return jsonResponse({ ...itemOf(item), body: { storage: { value: (item as PageDto).storage, representation: 'storage' } } });
  }
  if ((match = /^\/wiki\/rest\/api\/content\/(\d+)\/child\/attachment\/([^/]+)\/download$/.exec(path))) {
    const item = model.attachments.find((attachment) => attachment.id === decodeURIComponent(match?.[2] as string) && attachment.pageId === match?.[1]);
    if (!item || item.status) return statusResponse(item?.status ?? 404);
    return redirectResponse(`https://api.media.atlassian.com/file/${item.id}/binary?token=${SIGNATURE}-${item.id}&name=x`);
  }
  throw new TypeError(`unexpected request ${path}`);
}

export function fakeCloud(model: SiteModel = handbook(), override?: Override) {
  const calls: Call[] = [];
  const clock = testClock();
  const fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const call = { url, headers: { ...(init.headers as Record<string, string>) } };
    calls.push(call);
    return (await override?.(url, call)) ?? answer(model, url);
  }) as unknown as typeof globalThis.fetch;
  return { model, calls, clock, runtime: { fetch, now: clock.now, sleep: clock.sleep } };
}

export const basicOf = (email: string, token: string): string => Buffer.from(`${email}:${token}`).toString('base64');
