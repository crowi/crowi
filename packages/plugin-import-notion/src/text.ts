/** Notion rich text written with the shared Markdown writing of `@crowi/import-contract`. */
import {
  type Atom,
  credentialUrlRanges,
  type ImportDiagnostic,
  type ImportLimits,
  joinBodies,
  type MarkdownSink,
  normalizeSourceText,
  plainAtom,
  type RenderOptions,
  renderAtoms,
  startsWithScheme,
} from '@crowi/import-contract';

export { type Atom, longestRun, MarkdownWriter, plainAtom, type RenderOptions, renderAtoms, renderImage } from '@crowi/import-contract';

import { notionDiagnostic } from './diagnostics';
import { asArray, asObject, asString, asUuid, optionalBoolean, optionalString } from './input';
import type { ConvertContext, ConvertedMarkdown, EntityKind, FileSlot, WrittenLink } from './types';

export type LossKind = 'static' | 'lost' | 'unsupported' | 'unreadable';

const MESSAGES = {
  'inline-code': 'Text that would have been read as syntax is written as inline code.',
  underline: 'Underline is not kept.',
  color: 'Text color is not kept.',
  nul: 'A NUL character was replaced.',
  'notion-scheme-link': 'A link with the notion: scheme is written as text.',
  'mention-text': 'A mention is written as text.',
  'unknown-rich-text': 'An unknown kind of text is written as plain text.',
  'custom-emoji': 'A custom emoji is written as its name.',
  indent: 'The indentation of child blocks is not kept.',
  'toggle-heading': 'The open and closed state of a heading is not kept.',
  'list-format': 'The numbering style of a list is not kept.',
  callout: 'The appearance of a callout is not kept.',
  toggle: 'The open and closed state of a toggle is not kept.',
  'code-language': 'The language of a code block is not kept.',
  equation: 'The rendering of an equation is not kept.',
  columns: 'The side by side layout is not kept.',
  'table-layout': 'Row headers and merged cells of a table are not kept.',
  'empty-table': 'A table without columns is not written.',
  'synced-block': 'The synchronization of a block is not kept.',
  'database-view': 'The embedded view of a database is not kept.',
  'database-unavailable': 'A database cannot be shown.',
  'comment-link': 'A link to a comment is not kept.',
  'media-display': 'The size, position and player of a file are not kept.',
  'oversized-file': 'A file is too large to import.',
  preview: 'The preview of a link is not kept.',
  dynamic: 'A block that follows the page is not kept.',
  operation: 'The operation of a block is not kept.',
  tab: 'The tab switching is not kept.',
  'meeting-notes': 'The recording, schedule and state of meeting notes are not kept.',
  'custom-content': 'Content that depends on a custom definition is not kept.',
  unsupported: 'A block that is not supported is written as a notice.',
  unreadable: 'A block could not be read.',
  'nesting-depth': 'Lists and quotes nested too deeply are placed at the deepest supported level.',
  'property-unavailable': 'A property value is not available.',
  'property-incomplete': 'A property value is incomplete.',
  'property-unknown-column': 'A property without a column is added at the end.',
  'property-unsupported': 'A property type is not supported.',
  'related-not-shared': 'Values of related items that are not shared may be missing.',
} as const;

export type DetailKey = keyof typeof MESSAGES;

/** What a conversion gathers besides the body. */
export class Collector implements MarkdownSink {
  readonly written: WrittenLink[] = [];
  readonly files: FileSlot[] = [];
  private readonly people = new Set<string>();
  private readonly diagnostics = new Map<string, ImportDiagnostic>();
  /** The diagnostics already built, so a repeated loss is not hashed again. */
  private readonly reported = new Set<string>();
  /** The `sourceLocation` of what is being converted. */
  location = '';

  constructor(readonly context: ConvertContext) {}

  link(address: string): void {
    this.written.push({ address });
  }

  inlineCode(): void {
    this.loss('inline-code', 'static');
  }

  addPerson(id: string): void {
    this.people.add(id);
  }

  private add(suffix: 'body_conversion' | 'property_loss', detailKey: DetailKey, kind: LossKind, location: string): void {
    const key = `${suffix} ${detailKey} ${location}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    const diagnostic = notionDiagnostic({
      suffix,
      subject: 'body-conversion',
      sourceRef: this.context.revision,
      sourceLocation: location,
      detailKey,
      message: MESSAGES[detailKey],
      information: kind === 'static' ? 'transformed' : 'missing',
      conversion: { kind, policy: 'visible-text' },
    });
    this.diagnostics.set(diagnostic.id, diagnostic);
  }

  loss(detailKey: DetailKey, kind: LossKind = 'lost'): void {
    this.add('body_conversion', detailKey, kind, this.location);
  }

  propertyLoss(detailKey: DetailKey, location = this.location): void {
    this.add('property_loss', detailKey, 'lost', location);
  }

  result(body: string): ConvertedMarkdown {
    return { body, written: this.written, files: this.files, personIds: [...this.people], diagnostics: [...this.diagnostics.values()] };
  }
}

/** A source string as it may be written: well formed, without NUL, with LF line ends. */
export function cleanText(value: unknown, out: Collector): string {
  const { text, replacedNul } = normalizeSourceText(asString(value));
  if (replacedNul) out.loss('nul');
  return text;
}

/** The title of a target as it may be written; empty when there is none. */
export function targetTitle(kind: EntityKind, id: string, out: Collector): string {
  const title = out.context.targets.get(`${kind}:${id}`)?.title;
  return title === undefined ? '' : cleanText(title, out);
}

/** What stands where a URL with credentials was. */
export const CREDENTIAL_NOTICE = '[Notion: 認証情報を含む URL は移行していません]';

export function redactText(text: string): string {
  let result = text;
  for (const { from, to } of credentialUrlRanges(text).reverse()) result = `${result.slice(0, from)}${CREDENTIAL_NOTICE}${result.slice(to)}`;
  return result;
}

export const isNotionScheme = (url: string): boolean => startsWithScheme(url, 'notion:');

// --- rich text ---------------------------------------------------------------

/** Atoms that link to a URL the source wrote. The `notion:` scheme is reserved for links this package builds. */
export function sourceLinkAtoms(label: readonly Atom[], url: string, out: Collector, single = false): Atom[] {
  if (url === '') return [...label];
  if (!isNotionScheme(url)) return label.map((atom) => ({ ...atom, link: url, single }));
  out.loss('notion-scheme-link');
  return [...label.map((atom) => ({ ...atom, link: null, single: false })), plainAtom(' '), plainAtom(url, { code: true })];
}

function annotationsOf(item: Record<string, unknown>, out: Collector): Pick<Atom, 'bold' | 'italic' | 'strike' | 'code'> {
  const annotations = item.annotations === undefined ? {} : asObject(item.annotations);
  const flag = (name: string): boolean => optionalBoolean(annotations[name]);
  if (flag('underline')) out.loss('underline');
  if ((optionalString(annotations.color) ?? 'default') !== 'default') out.loss('color');
  return { bold: flag('bold'), italic: flag('italic'), strike: flag('strikethrough'), code: flag('code') };
}

function mentionAtoms(item: Record<string, unknown>, plain: string, format: Atom, out: Collector): Atom[] {
  const mention = asObject(item.mention);
  const type = asString(mention.type);
  const atom = (text: string, extra: Partial<Atom> = {}): Atom => ({ ...format, text, ...extra });
  const linkAtoms = (url: string, label: string): Atom[] => sourceLinkAtoms([atom(label)], url, out, true);

  if (type === 'page' || type === 'database') {
    const id = asUuid(asObject(mention[type]).id);
    const label = targetTitle(type, id, out) || plain || `Notion ${type} ${id}`;
    return [atom(label, { link: `notion:${type}/${id}`, single: true })];
  }
  if (type === 'user') {
    const user = asObject(mention.user);
    const id = asUuid(user.id);
    const name = out.context.people.get(id) ?? optionalString(user.name) ?? `Notion user ${id}`;
    out.addPerson(id);
    return [atom(cleanText(name, out), { prefix: '@', link: `notion:user/${id}`, single: true })];
  }
  if (type === 'date') return [atom(plain)];
  if (type === 'link_preview') {
    const url = cleanText(asObject(mention.link_preview).url, out);
    return linkAtoms(url, plain || url);
  }
  if (type === 'link_mention') {
    const data = asObject(mention.link_mention);
    const url = cleanText(data.href, out);
    const title = optionalString(data.title);
    return linkAtoms(url, (title !== null && cleanText(title, out)) || plain || url);
  }
  if (type === 'custom_emoji') {
    out.loss('custom-emoji', 'static');
    return [atom(`:${cleanText(asObject(mention.custom_emoji).name, out)}:`, { code: true })];
  }
  out.loss('mention-text', 'static');
  return [atom(plain)];
}

/** The official rich text array as atoms. */
export function parseRichText(input: unknown, out: Collector): Atom[] {
  const atoms: Atom[] = [];
  for (const value of asArray(input)) {
    const item = asObject(value);
    const type = asString(item.type);
    const plain = cleanText(item.plain_text, out);
    const format = plainAtom('', annotationsOf(item, out));
    if (type === 'text') {
      const text = asObject(item.text);
      const link = text.link === undefined || text.link === null ? null : cleanText(asObject(text.link).url, out);
      const atom = { ...format, text: plain };
      atoms.push(...(link === null ? [atom] : sourceLinkAtoms([atom], link, out)));
    } else if (type === 'mention') {
      atoms.push(...mentionAtoms(item, plain, format, out));
    } else if (type === 'equation') {
      const expression = cleanText(asObject(item.equation).expression, out);
      out.loss('equation', 'static');
      atoms.push({ ...format, text: expression, code: true });
    } else {
      out.loss('unknown-rich-text', 'unsupported');
      atoms.push({ ...format, text: plain });
    }
  }
  return atoms;
}

/** The characters of a rich text array, without formatting. */
export function plainTextOf(input: unknown, out: Collector): string {
  return asArray(input)
    .map((value) => cleanText(asObject(value).plain_text, out))
    .join('');
}

export function renderRichText(input: unknown, out: Collector, options: RenderOptions = {}): string {
  return renderAtoms(parseRichText(input, out), out, options);
}

/** A plain source string. */
export const renderPlain = (text: string, out: Collector, options: RenderOptions = {}): string => renderAtoms([plainAtom(text)], out, options);

/** Concatenates bodies; adjacent lists stay apart. */
export function joinMarkdown(parts: readonly ConvertedMarkdown[], limits: ImportLimits): ConvertedMarkdown {
  const body = joinBodies(
    parts.map((part) => part.body),
    limits.bodyBytes,
  );
  const written: WrittenLink[] = [];
  const files: FileSlot[] = [];
  const people = new Set<string>();
  const diagnostics = new Map<string, ImportDiagnostic>();
  for (const part of parts) {
    for (const link of part.written) written.push(link);
    for (const file of part.files) files.push(file);
    for (const id of part.personIds) people.add(id);
    for (const diagnostic of part.diagnostics) diagnostics.set(diagnostic.id, diagnostic);
  }
  return { body, written, files, personIds: [...people], diagnostics: [...diagnostics.values()] };
}
