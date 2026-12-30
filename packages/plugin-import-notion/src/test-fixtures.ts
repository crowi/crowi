// Hand-written Notion objects and the reading back of a converted body; not part of the public API.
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
} from '@crowi/import-contract';

import type { BlockNode, ConvertContext, ConvertedMarkdown, NotionTarget } from './types';

export const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

let nextId = 0x1000;

export const block = (type: string, payload: unknown = {}, children: BlockNode[] = [], extra: Record<string, unknown> = {}): BlockNode => ({
  kind: 'block',
  block: { id: uuid(nextId++), type, [type]: payload, ...extra },
  children,
});

export const idOf = (node: BlockNode): string => (node.kind === 'block' ? node.block.id : node.id);

export interface Annotations {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  color?: string;
}

export const richText = (content: string, annotations: Annotations = {}, link: string | null = null) => ({
  type: 'text',
  plain_text: content,
  href: link,
  annotations,
  text: { content, link: link === null ? null : { url: link } },
});

export const rt = (content: string, annotations: Annotations = {}, link: string | null = null) => [richText(content, annotations, link)];

export const mention = (mentionValue: Record<string, unknown>, plain: string, annotations: Annotations = {}) => ({
  type: 'mention',
  plain_text: plain,
  href: null,
  annotations,
  mention: mentionValue,
});

export const para = (content: string, children: BlockNode[] = []): BlockNode => block('paragraph', { rich_text: rt(content) }, children);

export const target = (title: string, sourceId: string, url?: string): NotionTarget => ({ ref: encodeBundleRef('page', sourceId), title, url });

export const context = (overrides: Partial<ConvertContext> = {}): ConvertContext => ({
  limits: IMPORT_LIMITS,
  page: encodeBundleRef('page', uuid(1)),
  revision: encodeBundleRef('revision', `${uuid(1)}:current`),
  targets: new Map(),
  people: new Map(),
  hostedFiles: {
    isHostedFileUrl: (url) => url.startsWith('https://files.example.test/'),
    filenameFromUrl: (url) => new URL(url).pathname.split('/').pop() || null,
  },
  oversized: new Map(),
  ...overrides,
});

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

function runsOf(nodes: Node[]): Run[] {
  const runs: Run[] = [];
  const add = (run: Run): void => {
    if (run.t === '' && !run.img) return;
    const last = runs[runs.length - 1];
    if (last && !last.img && !run.img && last.m === run.m && last.l === run.l) last.t += run.t;
    else runs.push(run);
  };
  const open: string[] = [];
  const visit = (node: Node, marks: string[], link: string | undefined): void => {
    const run = (t: string, extra: string[] = []): void =>
      add({ t, m: [...new Set([...marks, ...open, ...extra])].sort().join(''), ...(link === undefined ? {} : { l: link }) });
    if (node.type === 'text') run(node.value as string);
    else if (node.type === 'break') run('\n');
    else if (node.type === 'inlineCode') run(node.value as string, ['c']);
    else if (node.type === 'html') {
      const tag = /^<(\/?)([a-z]+)>$/.exec(node.value as string);
      if (tag?.[2] === 'br') run('\n');
      else if (tag && TAG_MARKS[tag[2]]) {
        if (tag[1]) open.splice(open.lastIndexOf(TAG_MARKS[tag[2]]), 1);
        else open.push(TAG_MARKS[tag[2]]);
      } else run(`<unexpected html ${node.value}>`);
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

/** The tree the renderer shows, for one parser profile. */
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

/** The body leads nowhere but where it was written to lead, and nothing became an emoji. */
export function expectOnlyWritten(converted: ConvertedMarkdown): void {
  const inventory = enumerateBodyRewriteSites(converted.body);
  expect(inventory.sites.map((site) => site.destination.address)).toEqual(converted.written.map((link) => link.address));
  expect(inventory.rendered.filter((entry) => entry.tagName === 'span')).toEqual([]);
}

export const textOf = (runs: Run[]): string => runs.map((run) => run.t).join('');
