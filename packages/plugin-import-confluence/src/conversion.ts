/**
 * The storage tree as a Crowi Markdown body. The tree is first read into blocks and pieces of text, which are then
 * written; places that hold one line (headings, cells, link labels) flatten the blocks. Everything recurses on the
 * tree, whose depth is bounded by the parse limits.
 */
import {
  type Atom,
  type BlockKind,
  ImportBundleError,
  type ImportDiagnostic,
  type ImportLimits,
  ImportSourceFailureError,
  joinBodies,
  linkAddress,
  longestRun,
  type MarkdownSink,
  MarkdownWriter,
  normalizeSourceText,
  plainAtom,
  type RenderOptions,
  renderAtoms,
  renderImage,
  sourceDiagnostic,
  startsWithScheme,
  type WrittenLink,
} from '@crowi/import-contract';
import { escapeHtml } from '@crowi/plugin-api';

import { STORAGE_MAX_CELLS } from './limits';
import { attachmentRef, downloadTargets, fileKey, oneLine, pct, type ReferenceContext, titleKey } from './references';
import { scrubTree, stillCarriesCredential } from './scrub';
import { attributeOf, childPath, elementChildren, StorageTree, validAccountId, type XmlElement, type XmlNode } from './storage';
import type { AttachmentTarget, Conversion, ConvertedBody, PageSource } from './types';

type LossKind = 'static' | 'lost' | 'unsupported';

type Result = Conversion['result'];
const SEVERITY: Record<Result, number> = { converted: 0, substituted: 1, unsupported: 2 };

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9:._-]{0,63}$/;
const safeName = (name: string): string => (SAFE_NAME.test(name) ? name : 'unknown');
const UNKNOWN_USER = '[Confluence: 不明な利用者]';
const IGNORED_ATTRIBUTES = new Set(['class', 'id', 'local-id', 'ac:local-id', 'ac:macro-id', 'ac:schema-version', 'ri:local-id', 'ri:version-at-save']);
const isIgnored = (name: string): boolean => IGNORED_ATTRIBUTES.has(name) || name.startsWith('data-');

/** The attributes each known element reads; any other one is diagnosed. A Map, as element names come from the input. */
const KNOWN_ATTRIBUTES = new Map<string, readonly string[]>([
  ['a', ['href']],
  ['img', ['src', 'alt', 'width', 'height', 'align']],
  ['ol', ['start']],
  ['td', ['colspan', 'rowspan']],
  ['th', ['colspan', 'rowspan']],
  ['time', ['datetime']],
  ['ac:link', ['ac:anchor']],
  ['ac:structured-macro', ['ac:name']],
  ['ac:macro', ['ac:name']],
  ['ac:parameter', ['ac:name']],
  ['ac:emoticon', ['ac:name', 'ac:emoji-shortname', 'ac:emoji-fallback', 'ac:emoji-id']],
  ['ac:inline-comment-marker', ['ac:ref']],
  ['ri:page', ['ri:space-key', 'ri:content-title']],
  ['ri:attachment', ['ri:filename']],
  ['ri:user', ['ri:account-id', 'ri:userkey']],
  ['ri:url', ['ri:value']],
]);

interface Format {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: string | null;
  /** Set inside the text of a link: images that are not embedded are kept here, to follow the link. */
  label: { trailing: Piece[] } | null;
}

const PLAIN: Format = { bold: false, italic: false, strike: false, code: false, link: null, label: null };

/** A piece of text with whether its whitespace is kept as it is (CDATA, breaks and text this package writes). */
type TextPiece = Atom & { keep?: boolean };
interface ImagePiece {
  image: true;
  alt: string;
  url: string;
  link: string | null;
}
type Piece = TextPiece | ImagePiece;

const isImage = (piece: Piece): piece is ImagePiece => 'image' in piece;
const isBlank = (piece: Piece): boolean => !isImage(piece) && !piece.prefix && /^[ \t\r\n]*$/.test(piece.text);

interface ListItem {
  task: { checked: boolean; note: string | null } | null;
  blocks: Block[];
}

type Block = { at: string } & (
  | { type: 'para'; pieces: Piece[] }
  | { type: 'heading'; level: number; pieces: Piece[] }
  | { type: 'hr' }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'list'; ordered: boolean; start: number | null; items: ListItem[] }
  | { type: 'code'; content: string; language: string }
  | { type: 'table'; header: boolean; width: number; rows: (Piece[] | undefined)[][] }
);

/** Collapses XHTML whitespace runs to one space and drops them at the edges of a block and around breaks. */
function collapse(pieces: readonly Piece[], trim: boolean): Piece[] {
  const out: Piece[] = [];
  let spaced = trim;
  const trimEnd = (): void => {
    while (out.length > 0) {
      const last = out[out.length - 1];
      if (isImage(last) || last.keep || last.prefix || !last.text.endsWith(' ')) return;
      const text = last.text.slice(0, -1);
      if (text === '') out.pop();
      else {
        out[out.length - 1] = { ...last, text };
        return;
      }
    }
  };
  for (const piece of pieces) {
    if (isImage(piece)) {
      out.push(piece);
      spaced = false;
    } else if (piece.keep) {
      if (piece.text === '\n') {
        trimEnd();
        spaced = true;
      } else if (piece.text !== '') spaced = false;
      out.push(piece);
    } else {
      let text = piece.text.replace(/[ \t\r\n]+/g, ' ');
      if (spaced && text.startsWith(' ')) text = text.slice(1);
      if (piece.prefix) spaced = false;
      if (text !== '') spaced = text.endsWith(' ');
      if (text !== '' || piece.prefix) out.push({ ...piece, text });
    }
  }
  if (trim) trimEnd();
  return out;
}

/** The blocks and the pending inline run of one container. */
class Flow {
  readonly blocks: Block[] = [];
  /** Grows whenever anything that shows was added. */
  produced = 0;
  private pieces: Piece[] = [];
  private at = '';

  /** `trim` is off inside the text of a link, whose edges are trimmed where the link is placed. */
  constructor(private readonly trim = true) {}

  add(piece: Piece, at: string): void {
    if (this.pieces.length === 0) this.at = at;
    this.pieces.push(piece);
    if (!isBlank(piece)) this.produced += 1;
  }

  block(block: Block): void {
    this.flush();
    this.blocks.push(block);
    this.produced += 1;
  }

  flush(): void {
    const pieces = collapse(this.pieces, this.trim);
    this.pieces = [];
    if (pieces.length > 0) this.blocks.push({ type: 'para', at: this.at, pieces });
  }

  /** The blocks, the inline run closed. */
  end(): Block[] {
    this.flush();
    return this.blocks;
  }
}

/** A flow for the content of a container, which keeps its edges inside the text of a link. */
const flowFor = (format: Format): Flow => new Flow(format.label === null);

interface Target {
  /** `null` for a URL of the reserved scheme, which is written as text. */
  address: string | null;
  url: string | null;
  /** The label when the link has none. */
  fallback: Piece[];
  /** The notice written instead of the link when the attachment is not imported. */
  notice: string | null;
}

function textContent(element: XmlElement): string {
  return element.children.map((child) => (child.type === 'text' ? child.value : textContent(child))).join('');
}

const normalized = (text: string): string => normalizeSourceText(text).text;

const hasContent = (element: XmlElement): boolean => element.children.some((child) => child.type === 'element' || !/^[ \t\r\n]*$/.test(child.value));

const isDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(value);

class Converter implements MarkdownSink {
  readonly written: WrittenLink[] = [];
  private readonly people = new Set<string>();
  private readonly diagnostics = new Map<string, ImportDiagnostic>();
  private readonly reported = new Set<string>();
  private readonly reportedAttributes = new Set<string>();
  private cellsLeft = STORAGE_MAX_CELLS;
  /** The worst outcome of the element at each path; absent means converted. */
  private readonly results = new Map<string, Result>();
  /** Where the block being written came from; `null` when it came from no node. */
  private location: string | null = null;

  constructor(
    private readonly page: PageSource,
    private readonly context: ReferenceContext,
    private readonly limits: ImportLimits,
  ) {}

  // --- what is reported ------------------------------------------------------

  link(address: string): void {
    this.written.push({ address });
  }

  inlineCode(): void {
    // A body loss has to name a node of the storage, so the lines added at the end, which come from none, report nothing.
    if (this.location === null) return;
    this.loss('inline-code', 'static', 'Text that would have been read as syntax is written as inline code.', this.location);
  }

  private mark(at: string, kind: LossKind): void {
    const result: Result = kind === 'unsupported' ? 'unsupported' : 'substituted';
    if (SEVERITY[result] > SEVERITY[this.results.get(at) ?? 'converted']) this.results.set(at, result);
  }

  private loss(detailKey: string, kind: LossKind, message: string, at: string): void {
    // The inline code of a block says nothing about the element the block came from.
    if (detailKey !== 'inline-code') this.mark(at, kind);
    const key = `${detailKey} ${at}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    const diagnostic = sourceDiagnostic('confluence', {
      suffix: 'body_conversion',
      subject: 'body-conversion',
      sourceRef: this.page.revision,
      sourceLocation: at,
      detailKey,
      message,
      information: kind === 'static' ? 'transformed' : 'missing',
      conversion: { kind, policy: 'visible-text' },
    });
    this.diagnostics.set(diagnostic.id, diagnostic);
  }

  private checkAttributes(element: XmlElement, at: string): void {
    const known = KNOWN_ATTRIBUTES.get(element.name) ?? [];
    for (const { name, value } of element.attributes) {
      if (known.includes(name) || isIgnored(name)) continue;
      if (name === 'style') {
        this.checkStyle(element, value, at);
        continue;
      }
      // `ac:image` reads its own attributes.
      if (element.name === 'ac:image' && name.startsWith('ac:')) continue;
      const pair = `${safeName(element.name)} ${safeName(name)}`;
      this.mark(at, 'lost');
      if (this.reportedAttributes.has(pair)) continue;
      this.reportedAttributes.add(pair);
      this.loss(`attribute:${pair}`, 'lost', `An attribute of an element is not kept (${safeName(element.name)}).`, at);
    }
  }

  private checkStyle(element: XmlElement, value: string, at: string): void {
    const rest = value
      .split(';')
      .map((declaration) => declaration.trim())
      .filter((declaration) => declaration !== '' && !(element.name === 'span' && isLineThrough(declaration)));
    if (rest.length > 0) this.loss('style', 'static', 'The styling of an element is not kept.', at);
  }

  // --- the walk --------------------------------------------------------------

  private walkChildren(element: XmlElement, flow: Flow, format: Format, at: string): void {
    element.children.forEach((child, index) => this.walk(child, flow, format, childPath(at, index)));
  }

  /**
   * What stands inside an element that is read only for its attributes (a break, a rule, an image, a resource
   * identifier) is kept after it. Identifiers inside are part of the outer one, so only their content is looked at;
   * the owner of an attachment is the one identifier that goes into what is written.
   */
  private leftover(element: XmlElement, flow: Flow, format: Format, at: string): void {
    element.children.forEach((child, index) => {
      const childAt = childPath(at, index);
      if (child.type === 'element' && child.name.startsWith('ri:')) {
        if (element.name !== 'ri:attachment') this.unwritten(childAt);
        this.leftover(child, flow, format, childAt);
      } else if (child.type === 'element' || child.cdata || !/^[ \t\r\n]*$/.test(child.value)) this.walk(child, flow, format, childAt);
    });
  }

  private unwritten(at: string): void {
    this.loss('dropped-reference', 'lost', 'A reference in a part that is not written is not kept.', at);
  }

  /** Diagnoses the macros of a part that is read only as a value or not at all, the part itself included. */
  private droppedMacros(element: XmlElement, at: string): void {
    if (element.name === 'ac:structured-macro' || element.name === 'ac:macro') {
      this.loss('dropped-macro', 'lost', 'A macro in a part that is not written is not kept.', at);
      return;
    }
    element.children.forEach((child, index) => {
      if (child.type === 'element') this.droppedMacros(child, childPath(at, index));
    });
  }

  private walk(node: XmlNode, flow: Flow, format: Format, at: string): void {
    if (node.type === 'text') {
      flow.add({ ...this.atom(normalized(node.value), format), keep: node.cdata }, at);
      return;
    }
    const element = node;
    this.checkAttributes(element, at);

    switch (element.name) {
      case 'p':
      // A plain wrapper: the content of a cell that holds an image or a macro always stands in one.
      case 'div':
        flow.flush();
        this.walkChildren(element, flow, format, at);
        flow.flush();
        return;
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const pieces = this.oneLineOf(element, format, at);
        flow.block({ type: 'heading', at, level: Number(element.name.slice(1)), pieces });
        return;
      }
      case 'br':
        flow.add({ ...this.atom('\n', format), keep: true }, at);
        this.leftover(element, flow, format, at);
        return;
      case 'hr':
        flow.block({ type: 'hr', at });
        this.leftover(element, flow, format, at);
        return;
      case 'strong':
      case 'b':
        this.walkChildren(element, flow, { ...format, bold: true }, at);
        return;
      case 'em':
      case 'i':
        this.walkChildren(element, flow, { ...format, italic: true }, at);
        return;
      case 's':
      case 'del':
        this.walkChildren(element, flow, { ...format, strike: true }, at);
        return;
      case 'code':
      case 'tt':
        this.walkChildren(element, flow, { ...format, code: true }, at);
        return;
      case 'span': {
        const struck = (attributeOf(element, 'style') ?? '').split(';').some((declaration) => isLineThrough(declaration.trim()));
        this.walkChildren(element, flow, struck ? { ...format, strike: true } : format, at);
        return;
      }
      case 'u':
      case 'sup':
      case 'sub':
      case 'big':
      case 'small':
        this.loss('text-style', 'static', 'Underline, superscript, subscript and text size are not kept.', at);
        this.walkChildren(element, flow, format, at);
        return;
      case 'a':
        this.anchor(element, flow, format, at);
        return;
      case 'blockquote': {
        const inner = flowFor(format);
        this.walkChildren(element, inner, format, at);
        flow.block({ type: 'quote', at, blocks: inner.end() });
        return;
      }
      case 'ul':
      case 'ol':
        this.list(element, flow, format, at);
        return;
      case 'pre':
        this.preformatted(element, flow, format, at);
        return;
      case 'table':
        this.table(element, flow, format, at);
        return;
      case 'ac:layout':
      case 'ac:layout-section':
      case 'ac:layout-cell':
        this.loss('layout', 'lost', 'The side by side layout is not kept.', at);
        flow.flush();
        this.walkChildren(element, flow, format, at);
        flow.flush();
        return;
      case 'ac:task-list':
        this.taskList(element, flow, format, at);
        return;
      case 'ac:structured-macro':
      case 'ac:macro':
        this.macro(element, flow, format, at);
        return;
      case 'ac:link':
        this.storageLink(element, flow, format, at);
        return;
      case 'ac:image':
        this.storageImage(element, flow, format, at);
        return;
      case 'img':
        this.htmlImage(element, flow, format, at);
        return;
      case 'time': {
        const datetime = attributeOf(element, 'datetime');
        if (datetime !== undefined && isDate(datetime) && !hasContent(element)) flow.add({ ...this.atom(datetime, format), keep: true }, at);
        else this.unknown(element, flow, format, at);
        return;
      }
      case 'ac:emoticon':
        this.emoticon(element, flow, format, at);
        return;
      case 'ac:inline-comment-marker':
        if (element.attributes.every((attribute) => attribute.name === 'ac:ref' || isIgnored(attribute.name))) {
          this.walkChildren(element, flow, format, at);
        } else this.unknown(element, flow, format, at);
        return;
      case 'ac:adf-extension': {
        const index = element.children.findIndex((child) => child.type === 'element' && child.name === 'ac:adf-fallback');
        if (index < 0) {
          this.unknown(element, flow, format, at);
          return;
        }
        this.loss('adf', 'static', 'Only the fallback of an extension is kept.', at);
        this.walkChildren(element.children[index] as XmlElement, flow, format, childPath(at, index));
        return;
      }
      case 'script':
      case 'style':
        this.loss(`script:${element.name}`, 'lost', `The content of an element is not written (${element.name}).`, at);
        this.note(`[Confluence: 未対応の要素 ${element.name}]`, flow, format, at);
        return;
      case 'ri:user':
        this.emitLink(flow, format, this.describe(element), [], at);
        this.leftover(element, flow, format, at);
        return;
      default:
        if (element.name.startsWith('ri:')) {
          this.reportElement(element, at);
          this.emitLink(flow, format, this.describe(element), [], at);
          this.leftover(element, flow, format, at);
          return;
        }
        this.unknown(element, flow, format, at);
    }
  }

  private atom(text: string, format: Format): Atom {
    return plainAtom(text, { bold: format.bold, italic: format.italic, strike: format.strike, code: format.code, link: format.link });
  }

  private note(text: string, flow: Flow, format: Format, at: string): void {
    flow.add({ ...this.atom(text, format), keep: true }, at);
  }

  private reportElement(element: XmlElement, at: string): void {
    const name = safeName(element.name);
    this.loss(`element:${name}`, 'unsupported', `An element that is not supported is written as its content (${name}).`, at);
  }

  private unknown(element: XmlElement, flow: Flow, format: Format, at: string): void {
    this.reportElement(element, at);
    const before = flow.produced;
    this.walkChildren(element, flow, format, at);
    if (flow.produced === before) this.note(`[Confluence: 未対応の要素 ${safeName(element.name)}]`, flow, format, at);
  }

  private emoticon(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const fallback = attributeOf(element, 'ac:emoji-fallback');
    const named = attributeOf(element, 'ac:emoji-shortname') || attributeOf(element, 'ac:name');
    if (hasContent(element) || (!fallback && !named)) {
      this.unknown(element, flow, format, at);
      return;
    }
    if (fallback) {
      flow.add({ ...this.atom(oneLine(fallback), format), keep: true }, at);
      return;
    }
    this.loss('emoji', 'static', 'An emoji is written as its name.', at);
    flow.add({ ...this.atom(oneLine(named as string), format), code: true, keep: true }, at);
  }

  // --- places that hold one line ---------------------------------------------

  private oneLineOf(element: XmlElement, format: Format, at: string): Piece[] {
    const inner = flowFor(format);
    this.walkChildren(element, inner, format, at);
    return this.flatten(inner.end(), format, at);
  }

  /** Blocks as the pieces of one line, separated by breaks. */
  private flatten(blocks: readonly Block[], format: Format, at: string): Piece[] {
    if (blocks.length === 1 && blocks[0].type === 'para') return blocks[0].pieces;
    if (blocks.length === 0) return [];
    this.loss('table-cell-blocks', 'static', 'Blocks in a place that holds one line are written with line breaks.', at);
    const out: Piece[] = [];
    this.flattenInto(blocks, format, out);
    return out;
  }

  private flattenInto(blocks: readonly Block[], format: Format, out: Piece[]): void {
    const written = (text: string, extra: Partial<Atom> = {}): TextPiece => ({ ...this.atom(text, format), ...extra, keep: true });
    const push = (pieces: readonly Piece[]): void => {
      for (const piece of pieces) out.push(piece);
    };
    blocks.forEach((block, index) => {
      if (index > 0) out.push(written('\n'));
      switch (block.type) {
        case 'para':
        case 'heading':
          push(block.pieces);
          return;
        case 'hr':
          out.push(written('***'));
          return;
        case 'quote':
          this.flattenInto(block.blocks, format, out);
          return;
        case 'list':
          block.items.forEach((item, position) => {
            if (position > 0) out.push(written('\n'));
            const task = item.task ? `${item.task.checked ? '[x]' : '[ ]'} ${item.task.note ? `${item.task.note} ` : ''}` : '';
            out.push(written(`• ${task}`));
            this.flattenInto(item.blocks, format, out);
          });
          return;
        case 'code':
          out.push(written(block.content, { code: true }));
          return;
        case 'table':
          block.rows.forEach((row, position) => {
            if (position > 0) out.push(written('\n'));
            row.forEach((cell, column) => {
              if (column > 0) out.push(written(' ／ '));
              push(cell ?? []);
            });
          });
      }
    });
  }

  // --- links and images ------------------------------------------------------

  private urlTarget(url: string): Target {
    const text = [{ ...plainAtom(oneLine(url)), keep: true }];
    if (url.trim() === '') return { address: null, url: null, fallback: [], notice: null };
    if (startsWithScheme(url, 'confluence-')) return { address: null, url, fallback: [], notice: null };
    if (url.trimStart().startsWith('#')) {
      const anchor = url.trimStart().slice(1);
      return { address: `confluence-page:${pct(this.page.id)}#${pct(anchor)}`, url: null, fallback: text, notice: null };
    }
    const downloads = downloadTargets(url, this.context);
    const only = downloads?.length === 1 ? downloads[0] : undefined;
    return { address: url, url: null, fallback: text, notice: only ? this.noticeOf(only) : null };
  }

  private noticeOf(attachment: AttachmentTarget): string | null {
    const reason = attachment.unpublished ?? (attachment.sizeBytes > this.limits.blobBytes ? 'oversized' : null);
    if (reason === null) return null;
    return reason === 'oversized' ? oversizedNotice(attachment) : unavailableNotice(attachment);
  }

  private attachmentTarget(element: XmlElement): Target {
    const filename = oneLine(attributeOf(element, 'ri:filename') ?? '');
    const target = (address: string, notice: string | null = null): Target => ({
      address,
      url: null,
      fallback: [{ ...plainAtom(filename || address), keep: true }],
      notice,
    });
    if (filename === '') return target('confluence-unsupported:attachment');
    const owners = elementChildren(element);
    let owner = this.page.id;
    if (owners.length > 1 || (owners.length === 1 && owners[0].name !== 'ri:page')) {
      const kind = owners.length > 1 ? 'multiple' : kindOf(owners[0].name);
      const value = owners.length > 1 ? undefined : identifier(owners[0]);
      return target(`confluence-attachment-unsupported:${kind}/${pct(filename)}${value ? `/${pct(value)}` : ''}`);
    }
    if (owners.length === 1) {
      const space = oneLine(attributeOf(owners[0], 'ri:space-key') ?? this.page.spaceKey);
      const title = oneLine(attributeOf(owners[0], 'ri:content-title') ?? '');
      if (title === '') return target(`confluence-attachment-unsupported:page/${pct(filename)}`);
      const ids = this.context.pagesByTitle.get(titleKey(space, title)) ?? [];
      if (ids.length !== 1) return target(`confluence-attachment-owner:${pct(space)}/${pct(title)}/${pct(filename)}`);
      owner = ids[0];
    }
    const matches = this.context.attachmentsByName.get(fileKey(owner, filename)) ?? [];
    const notice = matches.length === 1 ? this.noticeOf(matches[0]) : null;
    return target(`confluence-attachment:${pct(owner)}/${pct(filename)}`, notice);
  }

  /** What a resource identifier points at. */
  private describe(element: XmlElement): Target {
    const internal = (address: string, label: string, extra: Partial<Atom> = {}): Target => ({
      address,
      url: null,
      fallback: [{ ...plainAtom(label || address), keep: true, ...extra }],
      notice: null,
    });
    switch (element.name) {
      case 'ri:page': {
        const title = oneLine(attributeOf(element, 'ri:content-title') ?? '');
        if (title === '') return internal('confluence-unsupported:page', '');
        const space = oneLine(attributeOf(element, 'ri:space-key') ?? this.page.spaceKey);
        return internal(`confluence-title:${pct(space)}/${pct(title)}`, title);
      }
      case 'ri:user': {
        const id = attributeOf(element, 'ri:account-id');
        if (validAccountId(id)) {
          this.people.add(id);
          const name = this.context.people.get(id);
          const address = `confluence-user:${pct(id)}`;
          return name ? internal(address, name, { prefix: '@' }) : internal(address, `Confluence user ${id}`);
        }
        const key = attributeOf(element, 'ri:userkey');
        return internal(key ? `confluence-user-key:${pct(key)}` : 'confluence-unsupported:user', UNKNOWN_USER);
      }
      case 'ri:attachment':
        return this.attachmentTarget(element);
      case 'ri:url':
        return this.urlTarget(normalized(attributeOf(element, 'ri:value') ?? ''));
      default: {
        const value = identifier(element);
        return internal(`confluence-unsupported:${kindOf(element.name)}${value ? `/${pct(value)}` : ''}`, value ? oneLine(value) : '');
      }
    }
  }

  private anchor(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const href = normalized(attributeOf(element, 'href') ?? '');
    if (href.trim() === '') {
      this.walkChildren(element, flow, format, at);
      return;
    }
    this.emitLink(flow, format, this.urlTarget(href), element.children, at);
  }

  private storageLink(element: XmlElement, flow: Flow, format: Format, at: string): void {
    let resource: XmlElement | undefined;
    let resourceAt = at;
    let body: { element: XmlElement; index: number } | undefined;
    const others: number[] = [];
    element.children.forEach((child, index) => {
      if (child.type !== 'element') {
        if (child.value.trim() !== '') others.push(index);
        return;
      }
      if (child.name.startsWith('ri:') && !resource) {
        resource = child;
        resourceAt = childPath(at, index);
        this.checkAttributes(child, resourceAt);
      } else if ((child.name === 'ac:link-body' || child.name === 'ac:plain-text-link-body') && !body) body = { element: child, index };
      else others.push(index);
    });
    const anchor = attributeOf(element, 'ac:anchor');
    let target: Target | null = null;
    if (resource) {
      target = this.describe(resource);
      if (anchor !== undefined && target.address?.startsWith('confluence-')) target = { ...target, address: `${target.address}#${pct(anchor)}` };
    } else if (anchor !== undefined) {
      const address = `confluence-page:${pct(this.page.id)}#${pct(anchor)}`;
      target = {
        address,
        url: null,
        fallback: [{ ...plainAtom(oneLine(anchor).trim() || address), keep: true }],
        notice: null,
      };
    }
    const bodyAt = body ? childPath(at, body.index) : at;
    if (target) this.emitLink(flow, format, target, body?.element.children ?? [], bodyAt);
    else if (body) {
      this.reportElement(element, at);
      this.walkChildren(body.element, flow, format, bodyAt);
    } else this.unknown({ ...element, children: [] }, flow, format, at);
    if (resource) this.leftover(resource, flow, format, resourceAt);
    for (const index of others) this.walk(element.children[index], flow, format, childPath(at, index));
  }

  /** The link of `target` whose text is `body`, or the fallback of the target when the body shows nothing. */
  private emitLink(flow: Flow, format: Format, target: Target, body: readonly XmlNode[], at: string): void {
    const nested = format.label !== null;
    const trailing: Piece[] = format.label?.trailing ?? [];
    const link = nested ? format.link : target.address;
    const label: Format = { ...format, link: target.notice !== null && !nested ? null : link, label: { trailing } };
    if (nested) this.loss('nested-link', 'lost', 'A link inside the text of a link is written as text.', at);

    const inner = new Flow(false);
    body.forEach((child, index) => this.walk(child, inner, label, childPath(at, index)));
    let pieces = this.flatten(inner.end(), label, at);
    if (pieces.every(isBlank)) {
      pieces = target.fallback.map((piece) => ({
        ...(piece as TextPiece),
        bold: format.bold,
        italic: format.italic,
        strike: format.strike,
        code: format.code,
        link: label.link,
      }));
    }

    const add = (piece: Piece): void => flow.add(piece, at);
    // An empty URL leads nowhere and may leave nothing to show.
    if (target.address === null && target.url === null && pieces.length === 0 && trailing.length === 0) {
      this.loss('empty-link', 'lost', 'A link without a target or text is written as a notice.', at);
      this.note('[Confluence: 未対応の要素 ac:link]', flow, format, at);
    }
    if (target.notice !== null) {
      if (inner.produced > 0) {
        pieces.forEach(add);
        add({ ...this.atom(' ', format), keep: true });
      }
      this.note(target.notice, flow, nested ? format : { ...format, link: null }, at);
    } else if (target.url !== null) {
      // A URL of the reserved scheme: its text and the URL as code.
      this.loss('reserved-scheme', 'static', 'A link with a confluence- scheme is written as text.', at);
      pieces.forEach(add);
      if (pieces.length > 0) add({ ...this.atom(' ', format), keep: true });
      add({ ...this.atom(oneLine(target.url), format), code: true, keep: true });
    } else pieces.forEach(add);

    if (nested) return;
    for (const piece of trailing) add(piece);
  }

  private imageLabel(flow: Flow, format: Format, url: string, alt: string, at: string): void {
    const label = alt || oneLine(url);
    const target = this.urlTarget(url);
    if (format.label) {
      // Not embedded in a link: the link to the image follows the outer link.
      const trailing = format.label.trailing;
      const plain = { ...PLAIN, bold: format.bold, italic: format.italic, strike: format.strike };
      trailing.push({ ...this.atom(' ', plain), keep: true });
      if (target.notice !== null) trailing.push({ ...this.atom(target.notice, plain), keep: true });
      else if (target.url !== null) {
        this.loss('reserved-scheme', 'static', 'A link with a confluence- scheme is written as text.', at);
        trailing.push({ ...this.atom(`${label} `, plain), keep: true }, { ...this.atom(oneLine(url), plain), code: true, keep: true });
      } else trailing.push({ ...this.atom(label, { ...plain, link: target.address }), keep: true });
      return;
    }
    const inner = new Flow(false);
    this.note(label, inner, PLAIN, at);
    this.emitLink(flow, format, { ...target, fallback: this.flatten(inner.end(), format, at) }, [], at);
  }

  private storageImage(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const index = element.children.findIndex((child) => child.type === 'element' && (child.name === 'ri:attachment' || child.name === 'ri:url'));
    if (index < 0) {
      this.unknown(element, flow, format, at);
      return;
    }
    const resource = element.children[index] as XmlElement;
    this.checkAttributes(resource, childPath(at, index));
    if (element.attributes.some(({ name }) => name.startsWith('ac:') && name !== 'ac:alt' && name !== 'ac:title' && !isIgnored(name))) {
      this.loss('image-display', 'lost', 'The size and position of an image are not kept.', at);
    }
    const alt = oneLine(attributeOf(element, 'ac:alt') ?? '');

    if (resource.name === 'ri:url') {
      const url = normalized(attributeOf(resource, 'ri:value') ?? '');
      if (url.trim() === '') this.unknown({ ...element, children: [] }, flow, format, at);
      else this.imageLabel(flow, format, url, alt, at);
    } else {
      const target = this.attachmentTarget(resource);
      const filename = oneLine(attributeOf(resource, 'ri:filename') ?? '');
      if (target.notice !== null) this.note(target.notice, flow, format, at);
      else flow.add({ image: true, alt: alt || filename, url: target.address as string, link: format.link }, at);
    }
    element.children.forEach((child, position) => {
      if (child.type !== 'element' || !child.name.startsWith('ri:')) return;
      if (position !== index) this.unwritten(childPath(at, position));
      this.leftover(child, flow, format, childPath(at, position));
    });
    this.afterImage(element, index, flow, format, at);
  }

  /** The title and the other content of an image, as a paragraph of its own. */
  private afterImage(element: XmlElement, resource: number, flow: Flow, format: Format, at: string): void {
    const title = oneLine(attributeOf(element, 'ac:title') ?? '');
    const rest = element.children
      .map((child, index) => ({ child, index }))
      .filter(
        ({ child, index }) =>
          index !== resource && !(child.type === 'element' && child.name.startsWith('ri:')) && (child.type === 'element' || child.value.trim() !== ''),
      );
    if (title === '' && rest.length === 0) return;
    flow.flush();
    if (title !== '') this.note(title, flow, format, at);
    for (const { child, index } of rest) {
      flow.flush();
      this.walk(child, flow, format, childPath(at, index));
    }
    flow.flush();
  }

  private htmlImage(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const url = normalized(attributeOf(element, 'src') ?? '');
    const alt = oneLine(attributeOf(element, 'alt') ?? '');
    if (['width', 'height', 'align'].some((name) => attributeOf(element, name) !== undefined)) {
      this.loss('image-display', 'lost', 'The size and position of an image are not kept.', at);
    }
    if (url.trim() !== '') this.imageLabel(flow, format, url, alt, at);
    else if (alt !== '') this.note(alt, flow, format, at);
    else {
      this.unknown(element, flow, format, at);
      return;
    }
    this.leftover(element, flow, format, at);
  }

  // --- blocks ----------------------------------------------------------------

  private list(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const ordered = element.name === 'ol';
    const declared = attributeOf(element, 'start');
    const start = ordered && declared !== undefined && /^[1-9]\d{0,8}$/.test(declared) ? Number(declared) : null;
    const items: ListItem[] = [];
    element.children.forEach((child, index) => {
      if (child.type === 'text' && child.value.trim() === '') return;
      const item = flowFor(format);
      const childAt = childPath(at, index);
      if (child.type === 'element' && child.name === 'li') {
        this.checkAttributes(child, childAt);
        this.walkChildren(child, item, format, childAt);
        items.push({ task: null, blocks: item.end() });
        return;
      }
      // Content directly in a list, such as a nested list, belongs to the item before it.
      this.walk(child, item, format, childAt);
      const blocks = item.end();
      const previous = items[items.length - 1];
      if (previous) for (const block of blocks) previous.blocks.push(block);
      else items.push({ task: null, blocks });
    });
    if (items.length > 0) flow.block({ type: 'list', at, ordered, start, items });
  }

  private taskList(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const items: ListItem[] = [];
    element.children.forEach((child, index) => {
      if (child.type === 'text' && child.value.trim() === '') return;
      const childAt = childPath(at, index);
      if (!(child.type === 'element' && child.name === 'ac:task')) {
        const extra = flowFor(format);
        this.walk(child, extra, format, childAt);
        const previous = items[items.length - 1];
        if (previous) for (const block of extra.end()) previous.blocks.push(block);
        else items.push({ task: null, blocks: extra.end() });
        return;
      }
      this.checkAttributes(child, childAt);
      let status = '';
      const body = flowFor(format);
      child.children.forEach((part, position) => {
        if (part.type !== 'element') return;
        const partAt = childPath(childAt, position);
        if (part.name === 'ac:task-body') {
          this.walkChildren(part, body, format, partAt);
          return;
        }
        if (part.name === 'ac:task-status') status = oneLine(textContent(part)).trim();
        this.droppedMacros(part, partAt);
      });
      const known = status === 'complete' || status === 'incomplete';
      if (!known) this.loss('task-status', 'static', 'An unknown task status is written as text.', childAt);
      items.push({ task: { checked: status === 'complete', note: known ? null : `(状態: ${status})` }, blocks: body.end() });
    });
    if (items.length > 0) flow.block({ type: 'list', at, ordered: false, start: null, items });
  }

  private preformattingLoss(at: string): void {
    this.loss('pre-formatting', 'static', 'Formatting inside preformatted text is not kept.', at);
  }

  private preformatted(element: XmlElement, flow: Flow, format: Format, at: string): void {
    let content = '';
    const kept: { node: XmlElement; at: string }[] = [];
    /** `collect` is off inside an element that is already kept, which carries what is inside it. */
    const gather = (parent: XmlElement, parentAt: string, collect: boolean): void => {
      parent.children.forEach((child, index) => {
        if (child.type === 'text') {
          content += child.value;
          return;
        }
        const childAt = childPath(parentAt, index);
        if (child.name === 'script' || child.name === 'style') kept.push({ node: child, at: childAt });
        else if (child.name === 'br') {
          content += '\n';
          gather(child, childAt, collect);
        } else {
          const reference = ['a', 'img', 'ac:link', 'ac:image', 'ac:emoticon', 'time'].includes(child.name) || child.name.startsWith('ri:');
          if (reference && collect) kept.push({ node: child, at: childAt });
          else if (!reference && child.name !== 'code' && child.name !== 'span') {
            this.preformattingLoss(childAt);
          }
          gather(child, childAt, collect && !reference);
        }
      });
    };
    gather(element, at, true);
    flow.block({ type: 'code', at, content: normalized(content), language: '' });
    // Links and other references inside the block follow it.
    for (const item of kept) {
      this.preformattingLoss(item.at);
      this.walk(item.node, flow, format, item.at);
      flow.flush();
    }
  }

  private macro(element: XmlElement, flow: Flow, format: Format, at: string): void {
    const name = macroName(element);
    const parameters = new Map<string, string>();
    let rich: { element: XmlElement; at: string } | undefined;
    let plain: XmlElement | undefined;
    const others: { node: XmlNode; at: string }[] = [];
    element.children.forEach((child, index) => {
      const childAt = childPath(at, index);
      if (child.type === 'text') {
        if (child.value.trim() !== '') others.push({ node: child, at: childAt });
      } else if (child.name === 'ac:parameter') {
        this.droppedMacros(child, childAt);
        const key = attributeOf(child, 'ac:name') ?? '';
        if (!parameters.has(key)) parameters.set(key, oneLine(textContent(child)).trim());
      } else if (child.name === 'ac:rich-text-body' && !rich) rich = { element: child, at: childAt };
      else if (child.name === 'ac:plain-text-body' && !plain) {
        plain = child;
        this.droppedMacros(child, childAt);
      } else others.push({ node: child, at: childAt });
    });
    const title = parameters.get('title') ?? '';
    const loss = (kind: LossKind, message: string): void => this.loss(`macro:${name}`, kind, message, at);
    const changed = (kind: LossKind): void => loss(kind, `A macro is written in another form (${name}).`);
    /** The bold line that names a macro. */
    const heading = (text: string): Block[] => {
      const head = new Flow();
      this.note(text, head, { ...format, bold: true }, at);
      return head.end();
    };
    const body = (into: Flow): void => {
      if (rich) this.walkChildren(rich.element, into, format, rich.at);
      if (plain) into.block({ type: 'code', at, content: normalized(textContent(plain)), language: '' });
      for (const other of others) this.walk(other.node, into, format, other.at);
    };
    const hasBody = rich !== undefined || plain !== undefined || others.length > 0;
    /** The body and, when the macro has none, a line that may stay within a paragraph. */
    const line = (text: string): void => {
      if (hasBody) flow.flush();
      this.note(text, flow, format, at);
      if (hasBody) {
        flow.flush();
        body(flow);
        flow.flush();
      }
    };

    switch (name) {
      case 'info':
      case 'note':
      case 'warning':
      case 'tip': {
        changed('static');
        const label = name.charAt(0).toUpperCase() + name.slice(1);
        const blocks = heading(title === '' ? label : `${label}: ${title}`);
        const inner = flowFor(format);
        body(inner);
        flow.block({ type: 'quote', at, blocks: [...blocks, ...inner.end()] });
        return;
      }
      case 'expand':
      case 'panel': {
        changed(name === 'expand' ? 'static' : 'lost');
        const head = title || (name === 'expand' ? (parameters.get('') ?? '') : '');
        if (head === '' && !hasBody) return;
        flow.flush();
        if (head !== '') for (const block of heading(head)) flow.block(block);
        body(flow);
        flow.flush();
        return;
      }
      case 'toc':
        changed('lost');
        line('[Confluence: 目次]');
        return;
      case 'anchor':
        changed('lost');
        line(`[Confluence: anchor ${parameters.get('') ?? ''}]`);
        return;
      case 'status':
        changed('lost');
        line(`[Confluence: ステータス ${title}]`);
        return;
      case 'code': {
        const language = parameters.get('language') ?? '';
        const usable = /^[A-Za-z0-9+#.-]{1,32}$/.test(language);
        const lossy = (language !== '' && !usable) || rich !== undefined || [...parameters.keys()].some((key) => key !== 'language' && key !== 'title');
        if (lossy) changed('lost');
        flow.flush();
        if (title !== '') for (const block of heading(title)) flow.block(block);
        flow.block({ type: 'code', at, content: plain ? normalized(textContent(plain)) : '', language: usable ? language : '' });
        if (rich) this.walkChildren(rich.element, flow, format, rich.at);
        for (const other of others) this.walk(other.node, flow, format, other.at);
        flow.flush();
        return;
      }
      default:
        loss('unsupported', `A macro that is not supported is written as a notice (${name}).`);
        line(`[Confluence: 未対応 macro ${name}]${title === '' ? '' : ` — ${title}`}`);
    }
  }

  // --- tables ----------------------------------------------------------------

  /** Fails when a rectangle of this size would exceed what is left for the page; checked before anything is allocated. */
  private checkArea(height: number, width: number): void {
    if (width > 0 && height > Math.floor(this.cellsLeft / width)) throw new ImportSourceFailureError('import.source.result_limit');
  }

  private spanOf(cell: XmlElement, name: 'colspan' | 'rowspan'): number {
    const value = attributeOf(cell, name);
    if (value === undefined) return 1;
    const span = /^\d{1,20}$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isSafeInteger(span) || span < 1) throw new ImportSourceFailureError('import.source.invalid_encoding');
    return span;
  }

  private table(element: XmlElement, flow: Flow, format: Format, at: string): void {
    interface Row {
      cells: { element: XmlElement; at: string }[];
      header: boolean;
    }
    const rows: Row[] = [];
    const outside: { node: XmlNode; at: string }[] = [];
    /** Column widths, which almost every table carries, hold nothing to show. */
    const beside = (node: XmlNode, nodeAt: string): void => {
      if (node.type === 'element' && (node.name === 'colgroup' || node.name === 'col')) {
        node.children.forEach((child, index) => beside(child, childPath(nodeAt, index)));
      } else if (node.type === 'element' || node.value.trim() !== '') outside.push({ node, at: nodeAt });
    };
    const addRow = (row: XmlElement, rowAt: string, inHead: boolean): void => {
      this.checkAttributes(row, rowAt);
      const cells: Row['cells'] = [];
      row.children.forEach((child, index) => {
        const childAt = childPath(rowAt, index);
        if (child.type === 'element' && (child.name === 'td' || child.name === 'th')) cells.push({ element: child, at: childAt });
        else beside(child, childAt);
      });
      rows.push({ cells, header: inHead || (cells.length > 0 && cells.every((cell) => cell.element.name === 'th')) });
    };
    element.children.forEach((child, index) => {
      const childAt = childPath(at, index);
      if (child.type === 'text') beside(child, childAt);
      else if (child.name === 'tr') addRow(child, childAt, false);
      else if (child.name === 'thead' || child.name === 'tbody' || child.name === 'tfoot') {
        this.checkAttributes(child, childAt);
        child.children.forEach((row, position) => {
          const rowAt = childPath(childAt, position);
          if (row.type === 'element' && row.name === 'tr') addRow(row, rowAt, child.name === 'thead');
          else beside(row, rowAt);
        });
      } else beside(child, childAt);
    });

    // Where each cell starts, before its content is read, so that the area is bounded first.
    let spans: { from: number; to: number; until: number }[] = [];
    const placed: { element: XmlElement; at: string; row: number; column: number }[] = [];
    let height = 0;
    let width = 0;
    let merged = false;
    let headers = false;
    rows.forEach((row, r) => {
      height = Math.max(height, r + 1);
      this.checkArea(height, width);
      const live = spans.filter((span) => span.until > r);
      const added: typeof spans = [];
      let cursor = 0;
      let next = 0;
      for (const cell of row.cells) {
        this.checkAttributes(cell.element, cell.at);
        const colspan = this.spanOf(cell.element, 'colspan');
        const rowspan = this.spanOf(cell.element, 'rowspan');
        while (next < live.length && live[next].from <= cursor) {
          cursor = Math.max(cursor, live[next].to);
          next += 1;
        }
        if (next < live.length && live[next].from < cursor + colspan) throw new ImportSourceFailureError('import.source.invalid_encoding');
        const column = cursor;
        cursor += colspan;
        width = Math.max(width, cursor);
        height = Math.max(height, r + rowspan);
        this.checkArea(height, width);
        placed.push({ element: cell.element, at: cell.at, row: r, column });
        if (colspan > 1 || rowspan > 1) merged = true;
        if (cell.element.name === 'th' && !(r === 0 && row.header)) headers = true;
        if (rowspan > 1) added.push({ from: column, to: cursor, until: r + rowspan });
      }
      spans = added.length === 0 ? live : [...live, ...added].sort((a, b) => a.from - b.from);
    });

    const header = rows.length > 0 && rows[0].header;
    const total = width === 0 ? 0 : height + (header ? 0 : 1);
    this.checkArea(total, width);
    this.cellsLeft -= total * width;

    for (const item of outside) {
      this.loss('table-content', 'static', 'Content outside the cells of a table is written before it.', item.at);
      this.walk(item.node, flow, format, item.at);
    }
    flow.flush();
    if (width === 0) {
      this.loss('empty-table', 'lost', 'A table without cells is not written.', at);
      return;
    }
    if (merged || headers) this.loss('table-layout', 'lost', 'Row headers and merged cells of a table are not kept.', at);
    const matrix = Array.from({ length: height }, () => new Array<Piece[] | undefined>(width).fill(undefined));
    for (const cell of placed) matrix[cell.row][cell.column] = this.oneLineOf(cell.element, format, cell.at);
    flow.block({ type: 'table', at, header, width, rows: matrix });
  }

  // --- writing ---------------------------------------------------------------

  private renderPieces(pieces: readonly Piece[], options: RenderOptions = {}): string {
    let out = '';
    let run: TextPiece[] = [];
    let afterImage = false;
    const flushRun = (): void => {
      const first = run.findIndex((atom) => atom.text !== '' || atom.prefix);
      const lead = run[first];
      // Text starting with `{` after an image, also behind whitespace, would be read as the attributes of the image.
      const brace = lead && lead.link === null && !lead.code && !lead.prefix ? /^\s*(?=\{)/.exec(lead.text) : null;
      if (afterImage && lead && brace) {
        const at = brace[0].length;
        run.splice(first, 1, { ...lead, text: lead.text.slice(0, at) }, { ...lead, text: '{', code: true }, { ...lead, text: lead.text.slice(at + 1) });
      }
      out += renderAtoms(run, this, options);
      if (first >= 0) afterImage = false;
      run = [];
    };
    for (const piece of pieces) {
      if (!isImage(piece)) {
        // Outside a link, the `@` of a user would be a mention of a Crowi user.
        run.push(piece.prefix && piece.link === null ? { ...piece, prefix: undefined, text: `${piece.prefix}${piece.text}` } : piece);
        continue;
      }
      flushRun();
      out += this.renderPicture(piece, options.table === true);
      afterImage = piece.link === null;
    }
    flushRun();
    return out;
  }

  private renderPicture(piece: ImagePiece, table: boolean): string {
    if (piece.link === null) return renderImage(piece.alt, piece.url, this, table);
    const encode = (url: string): string => linkAddress(url).replace(/[\s<>]/g, (c) => encodeURIComponent(c));
    const attribute = (value: string): string => (table ? escapeHtml(value).replace(/\|/g, '&#124;') : escapeHtml(value));
    const href = encode(piece.link);
    const src = encode(piece.url);
    this.link(href);
    this.link(src);
    return `<a href="${attribute(href)}"><img src="${attribute(src)}" alt="${attribute(piece.alt)}"></a>`;
  }

  private writeBlocks(writer: MarkdownWriter, blocks: readonly Block[]): void {
    for (const block of blocks) this.writeBlock(writer, block);
  }

  private writeBlock(writer: MarkdownWriter, block: Block): void {
    this.location = block.at;
    switch (block.type) {
      case 'para': {
        const text = this.renderPieces(block.pieces);
        if (text === '') writer.nothing();
        else writer.block(text);
        return;
      }
      case 'heading': {
        const text = this.renderPieces(block.pieces, { br: true });
        writer.block(`${'#'.repeat(block.level)}${text === '' ? '' : ` ${text}`}`);
        return;
      }
      case 'hr':
        writer.block('***');
        return;
      case 'quote':
        writer.begin('other');
        writer.openQuote('none');
        this.writeBlocks(writer, block.blocks);
        if (!writer.opened) writer.line('');
        writer.close();
        return;
      case 'code': {
        const fence = '`'.repeat(Math.max(2, longestRun(block.content, '`')) + 1);
        writer.block(`${fence}${block.language}`, ...(block.content === '' ? [] : [block.content]), fence);
        return;
      }
      case 'list':
        this.writeList(writer, block);
        return;
      case 'table': {
        writer.begin('other');
        const line = (cells: readonly (Piece[] | undefined)[]): string =>
          `| ${cells.map((cell) => (cell ? this.renderPieces(cell, { table: true, br: true }) : '')).join(' | ')} |`;
        const head = block.header ? block.rows[0] : new Array<undefined>(block.width).fill(undefined);
        writer.line(line(head));
        writer.line(`|${' --- |'.repeat(block.width)}`);
        for (const row of block.header ? block.rows.slice(1) : block.rows) writer.line(line(row));
      }
    }
  }

  private writeList(writer: MarkdownWriter, list: Extract<Block, { type: 'list' }>): void {
    const kind: BlockKind = list.ordered ? 'ordered' : 'bullet';
    list.items.forEach((item, position) => {
      const restart = position === 0;
      const number = list.ordered ? writer.orderedNumber(restart ? list.start : null, restart) : 0;
      const [head, ...rest] = item.blocks;
      const inline = head?.type === 'para' ? head : null;
      this.location = head?.at ?? list.at;
      const pieces: Piece[] = inline ? inline.pieces : [];
      const note: Piece[] = item.task?.note ? [{ ...plainAtom(pieces.length > 0 ? `${item.task.note} ` : item.task.note), keep: true }] : [];
      const text = this.renderPieces([...note, ...pieces]);
      const checkbox = item.task ? (item.task.checked ? '[x]' : '[ ]') : null;
      const tight = (checkbox !== null || text !== '') && (!list.ordered || number === 1);
      writer.begin(kind, { restart, tight });
      const lone = /^(?:<br>)+$/.test(text);
      const opening = checkbox !== null ? 'text' : text === '' ? 'empty' : lone ? 'none' : 'text';
      writer.openItem(list.ordered ? `${number}.` : '-', opening);
      if (checkbox === null) writer.line(text);
      else if (text !== '') writer.line(`${checkbox} ${text}`);
      else {
        // A checkbox needs something after it.
        writer.line(checkbox);
        writer.line('<br>');
      }
      this.writeBlocks(writer, inline || !head ? rest : item.blocks);
      writer.close();
    });
  }

  private noticeLines(): string[] {
    const attachments = [...(this.context.attachmentsByPage.get(this.page.id) ?? [])].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version,
    );
    const seen = new Set<string>();
    const lines: string[] = [];
    this.location = null;
    for (const attachment of attachments) {
      const notice = this.noticeOf(attachment);
      if (notice === null) continue;
      const ref = attachmentRef(attachment.id, attachment.version);
      if (seen.has(ref)) continue;
      seen.add(ref);
      lines.push(this.renderPieces([{ ...plainAtom(notice), keep: true }]));
    }
    return lines;
  }

  // --- what became of each element --------------------------------------------

  private resultOfUser(element: XmlElement): Result {
    const id = attributeOf(element, 'ri:account-id');
    return validAccountId(id) && this.context.people.has(id) ? 'converted' : 'unsupported';
  }

  private conversionOf(element: XmlElement, at: string): Conversion {
    const marked = this.results.get(at) ?? 'converted';
    if (element.name === 'ac:structured-macro' || element.name === 'ac:macro') {
      return { category: 'macro', kind: macroName(element), result: marked };
    }
    if (element.name === 'ri:user') {
      const id = attributeOf(element, 'ri:account-id');
      const kind = validAccountId(id) ? 'account-id' : attributeOf(element, 'ri:userkey') ? 'userkey' : 'none';
      const resolved = this.resultOfUser(element);
      return { category: 'element', kind: `ri:user:${kind}`, result: SEVERITY[resolved] > SEVERITY[marked] ? resolved : marked };
    }
    return { category: 'element', kind: element.name, result: marked };
  }

  private conversionsOf(root: XmlElement): Conversion[] {
    const out: Conversion[] = [];
    const visit = (element: XmlElement, at: string): void => {
      // Only the fallback of an extension is read.
      const fallbackOnly =
        element.name === 'ac:adf-extension' && element.children.some((child) => child.type === 'element' && child.name === 'ac:adf-fallback');
      element.children.forEach((child, index) => {
        if (child.type !== 'element' || (fallbackOnly && child.name !== 'ac:adf-fallback')) return;
        const childAt = childPath(at, index);
        out.push(this.conversionOf(child, childAt));
        visit(child, childAt);
      });
    };
    visit(root, '');
    return out;
  }

  convert(root: XmlElement): Omit<ConvertedBody, 'removedCredentialUrls'> {
    const flow = new Flow();
    this.walkChildren(root, flow, PLAIN, '');
    const writer = new MarkdownWriter(this.limits.bodyBytes);
    this.writeBlocks(writer, flow.end());
    const body = joinBodies([writer.text(), ...this.noticeLines()], this.limits.bodyBytes);
    return { body, written: this.written, personIds: [...this.people], diagnostics: [...this.diagnostics.values()], conversions: this.conversionsOf(root) };
  }
}

const isLineThrough = (declaration: string): boolean => /^text-decoration(?:-line)?\s*:[^:]*\bline-through\b/i.test(declaration);

const macroName = (element: XmlElement): string => {
  const declared = attributeOf(element, 'ac:name') ?? '';
  return /^[A-Za-z0-9._-]{1,64}$/.test(declared) ? declared : 'unknown';
};

const kindOf = (name: string): string => {
  const kind = name.slice(name.indexOf(':') + 1);
  return /^[A-Za-z0-9-]{1,64}$/.test(kind) ? kind : 'unknown';
};

/** The value that tells which object a resource identifier means, when there is one. */
const identifier = (element: XmlElement): string | undefined =>
  element.attributes.find((attribute) => attribute.value !== '' && attribute.name.startsWith('ri:') && !isIgnored(attribute.name))?.value;

const oversizedNotice = (attachment: AttachmentTarget): string =>
  `[Confluence: 大きすぎて取り込めない添付 ${attachment.filename} (${attachment.sizeBytes} bytes)]`;

const unavailableNotice = (attachment: AttachmentTarget): string => `[Confluence: 取得できなかった添付 ${attachment.filename}]`;

export function convertStorage(page: PageSource, tree: StorageTree, context: ReferenceContext, limits: ImportLimits): ConvertedBody {
  try {
    const { root, positions } = scrubTree(StorageTree.rootOf(tree));
    const converter = new Converter(page, context, limits);
    const converted = converter.convert(root);
    if (
      stillCarriesCredential(
        converted.body,
        converted.written.map((link) => link.address),
      )
    ) {
      throw new ImportSourceFailureError('import.source.invalid_encoding');
    }
    const removals = positions.map((at) =>
      sourceDiagnostic('confluence', {
        suffix: 'body_conversion',
        subject: 'body-conversion',
        sourceRef: page.revision,
        sourceLocation: at,
        detailKey: 'credential-url',
        message: 'A URL carrying credentials is not imported.',
        information: 'missing',
        conversion: { kind: 'lost', policy: 'visible-text' },
      }),
    );
    const diagnostics = new Map([...converted.diagnostics, ...removals].map((diagnostic) => [diagnostic.id, diagnostic]));
    return { ...converted, diagnostics: [...diagnostics.values()], removedCredentialUrls: positions.length };
  } catch (error) {
    // A body over its size is what the source cannot give in full.
    if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw new ImportSourceFailureError('import.source.result_limit');
    throw error;
  }
}
