/** A fetched block tree as a Markdown body. The walk keeps its own stack, so input depth does not grow the call stack. */
import { canonicalJson, encodeBundleRef, IMPORT_LIMITS, ImportBundleError, sha256Hex } from '@crowi/import-contract';

import { asArray, asCount, asObject, asString, asUuid, invalidResponse, locateFailure, optionalArray, optionalBoolean, optionalString } from './input';
import {
  Collector,
  cleanText,
  longestRun,
  MarkdownWriter,
  parseRichText,
  plainAtom,
  plainTextOf,
  type RenderOptions,
  renderAtoms,
  renderImage,
  renderPlain,
  renderRichText,
  sourceLinkAtoms,
  targetTitle,
} from './text';
import type { BlockNode, ConvertContext, ConvertedMarkdown, FileSlot } from './types';

/** How many list items and quotes are nested before deeper ones are placed at this level. */
const MAX_DEPTH = 32;

/** A line that is only this tag starts an HTML block, which takes in whatever follows without a blank line. */
const LONE_BREAK = '<br>';

export function fileSlotDigest(kind: FileSlot['kind'], name: string | null, caption: string, lastEditedTime: string | null): string {
  return sha256Hex(canonicalJson([kind, name, caption, lastEditedTime], IMPORT_LIMITS.lineBytes - 1));
}

export interface FilePlacement {
  /** The official file object. */
  file: Record<string, unknown>;
  name: string | null;
  blockId: string | null;
  propertyId: string | null;
  slot: number;
  kind: FileSlot['kind'];
  /** The plain caption. */
  caption: string;
  /** The label of an external file when it has a caption. */
  captionAtoms?: ReturnType<typeof parseRichText>;
  lastEditedTime: string | null;
  authorId: string | null;
  table?: boolean;
}

/** The caption as the label of a link, which cannot hold another link; `fallback` when it is empty. */
function captionLabel(captionAtoms: ReturnType<typeof parseRichText> | undefined, fallback: string): ReturnType<typeof parseRichText> {
  if (!captionAtoms?.some((atom) => atom.text !== '')) return [plainAtom(fallback)];
  return captionAtoms.map((atom) => ({ ...atom, link: null, single: false }));
}

/**
 * The Markdown that stands where a file is, or `null` for an unknown file type or an external file without a URL.
 * A hosted file becomes a `FileSlot`; its signed URL is written nowhere.
 */
export function placeFile(placement: FilePlacement, out: Collector): string | null {
  const { context } = out;
  const { file, name, blockId, propertyId, slot, kind, caption, table } = placement;
  const options = { table, br: table };
  const type = asString(file.type);
  if (type === 'external') {
    const url = cleanText(asObject(file.external).url, out);
    if (url === '') return null;
    return renderAtoms(sourceLinkAtoms(captionLabel(placement.captionAtoms, name || url), url, out), out, options);
  }
  if (type !== 'file') return null;

  const url = asString(asObject(file.file).url);
  const derived = context.hostedFiles.filenameFromUrl(url);
  const filename = name || (derived !== null && cleanText(derived, out)) || cleanText(`file-${blockId ?? propertyId}-${slot}`, out);
  const lastEditedTime = placement.lastEditedTime === null ? null : cleanText(placement.lastEditedTime, out);
  const ref = encodeBundleRef(
    'attachment',
    `derived:${sha256Hex(canonicalJson([context.page, blockId, propertyId, null, slot], IMPORT_LIMITS.lineBytes - 1))}`,
  );
  const bytes = context.oversized.get(ref);
  if (bytes !== undefined) {
    out.loss('oversized-file');
    return renderPlain(`[Notion: 大きすぎて取り込めないファイル「${filename}」(${Math.ceil(bytes / (1024 * 1024))} MB)]`, out, options);
  }
  out.files.push({
    ref,
    ownerPage: context.page,
    blockId,
    propertyId,
    slot,
    kind,
    filename,
    authorId: placement.authorId,
    metadataDigest: fileSlotDigest(kind, name, caption, lastEditedTime),
  });
  const address = `notion:attachment/${ref.slice('attachment/'.length)}`;
  if (kind === 'image') return renderImage(caption || filename, address, out, table);
  // Rendered as rich text, so a name that reads as syntax becomes code in the label.
  return renderAtoms([plainAtom(filename.replace(/\n/g, ' '), { link: address, single: true })], out, options);
}

type Block = Record<string, unknown>;

const authorOf = (block: Block): string | null => (block.created_by === undefined || block.created_by === null ? null : asUuid(asObject(block.created_by).id));

interface Current {
  id: string;
  type: string;
  block: Block;
  children: readonly BlockNode[];
}

class BlockConverter {
  private readonly writer: MarkdownWriter;
  private readonly stack: (() => void)[] = [];
  private tooDeep = false;

  constructor(private readonly out: Collector) {
    this.writer = new MarkdownWriter(out.context.limits.bodyBytes);
  }

  convert(nodes: readonly BlockNode[]): string {
    this.pushNodes(nodes);
    while (this.stack.length > 0) (this.stack.pop() as () => void)();
    return this.writer.text();
  }

  /** Visits `nodes` in order, then runs `after`. */
  private pushNodes(nodes: readonly BlockNode[], after?: () => void, visit = (node: BlockNode) => this.visit(node)): void {
    if (after) this.stack.push(after);
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      this.stack.push(() => visit(node));
    }
  }

  private current(node: BlockNode): Current | null {
    const value = asObject(node);
    if (value.kind === 'unreadable') {
      const id = asUuid(value.id);
      this.out.location = id;
      this.out.loss('unreadable', 'unreadable');
      this.paragraph(renderPlain(`[Notion: 読み取れないブロック (${id})]`, this.out));
      return null;
    }
    if (value.kind !== 'block') throw invalidResponse();
    const block = asObject(value.block);
    const id = asUuid(block.id);
    this.out.location = id;
    return { id, type: asString(block.type), block, children: asArray(value.children) as readonly BlockNode[] };
  }

  private paragraph(markdown: string): void {
    if (markdown === '') {
      this.writer.nothing();
      return;
    }
    this.writer.block(markdown);
  }

  private captionParagraph(atoms: ReturnType<typeof parseRichText>): void {
    if (atoms.length > 0) this.paragraph(renderAtoms(atoms, this.out));
  }

  private notice(text: string): void {
    this.paragraph(renderPlain(text, this.out));
  }

  private rich(value: unknown, options?: RenderOptions): string {
    return renderRichText(value, this.out, options);
  }

  /** `false` when lists and quotes are already nested as deep as they go. */
  private canNest(): boolean {
    if (this.writer.depth < MAX_DEPTH) return true;
    if (!this.tooDeep) this.out.loss('nesting-depth', 'static');
    this.tooDeep = true;
    return false;
  }

  private visit(node: BlockNode): void {
    const current = this.current(node);
    if (!current) return;
    const { id, type, block, children } = current;
    const payload = (): Block => asObject(block[type]);

    switch (type) {
      case 'paragraph': {
        const text = this.rich(payload().rich_text);
        if (children.length > 0) this.out.loss('indent');
        this.paragraph(text);
        this.pushNodes(children);
        return;
      }
      case 'heading_1':
      case 'heading_2':
      case 'heading_3':
      case 'heading_4': {
        const { rich_text, is_toggleable } = payload();
        const toggleable = optionalBoolean(is_toggleable);
        const text = this.rich(rich_text, { br: true });
        if (toggleable) this.out.loss('toggle-heading');
        this.paragraph(`${'#'.repeat(Number(type.slice(-1)))}${text === '' ? '' : ` ${text}`}`);
        this.pushNodes(children);
        return;
      }
      case 'bulleted_list_item':
      case 'numbered_list_item':
      case 'to_do':
        this.listItem(current);
        return;
      case 'quote':
      case 'callout':
        this.quote(current);
        return;
      case 'toggle': {
        const atoms = parseRichText(payload().rich_text, this.out).map((atom) => ({ ...atom, bold: true }));
        this.out.loss('toggle');
        this.paragraph(renderAtoms(atoms, this.out));
        this.pushNodes(children);
        return;
      }
      case 'code':
        this.code(payload());
        this.pushNodes(children);
        return;
      case 'equation': {
        const expression = cleanText(payload().expression, this.out);
        this.out.loss('equation', 'static');
        this.fence(expression, 'latex');
        this.pushNodes(children);
        return;
      }
      case 'divider':
        this.paragraph('***');
        this.pushNodes(children);
        return;
      case 'column_list':
      case 'column':
      case 'synced_block':
        if (type !== 'column') this.out.loss(type === 'synced_block' ? 'synced-block' : 'columns');
        this.writer.nothing();
        this.pushNodes(children, () => this.writer.nothing());
        return;
      case 'table':
        this.table(current);
        return;
      case 'table_row':
        // A row outside a table still shows its cells.
        this.paragraph(
          asArray(payload().cells)
            .map((cell) => this.rich(cell, { br: true }))
            .filter((cell) => cell !== '')
            .join(' '),
        );
        this.out.loss('unsupported', 'unsupported');
        this.pushNodes(children);
        return;
      case 'child_page': {
        const title = cleanText(payload().title, this.out) || `Untitled (${id.slice(0, 8)})`;
        this.paragraph(renderAtoms([plainAtom(title, { link: `notion:page/${id}`, single: true })], this.out));
        this.pushNodes(children);
        return;
      }
      case 'child_database': {
        const title = cleanText(payload().title, this.out);
        if (this.out.context.targets.has(`database:${id}`)) {
          this.out.loss('database-view');
          const label = title || targetTitle('database', id, this.out) || `Notion database ${id}`;
          this.paragraph(renderAtoms([plainAtom(label, { link: `notion:database/${id}`, single: true })], this.out));
        } else {
          this.out.loss('database-unavailable');
          this.notice(`[Notion: 表示できないデータベース「${title}」(${id})]`);
        }
        this.pushNodes(children);
        return;
      }
      case 'link_to_page': {
        const link = payload();
        const kind = asString(link.type);
        if (kind === 'comment_id') {
          this.out.loss('comment-link');
          this.notice(`[Notion: コメントへのリンク (${asUuid(link.comment_id)})]`);
        } else if (kind === 'page_id' || kind === 'database_id') {
          const entity = kind === 'page_id' ? 'page' : 'database';
          const target = asUuid(link[kind]);
          const label = targetTitle(entity, target, this.out) || `Notion ${entity} ${target}`;
          this.paragraph(renderAtoms([plainAtom(label, { link: `notion:${entity}/${target}`, single: true })], this.out));
        } else {
          this.unknown(current);
          return;
        }
        this.pushNodes(children);
        return;
      }
      case 'image':
      case 'file':
      case 'pdf':
      case 'video':
      case 'audio':
        this.file(current, type);
        return;
      case 'bookmark':
      case 'embed':
      case 'link_preview':
        this.linkBlock(current);
        return;
      case 'breadcrumb':
      case 'table_of_contents':
        this.out.loss('dynamic');
        this.notice(type === 'breadcrumb' ? '[Notion: パンくず]' : '[Notion: 目次]');
        this.pushNodes(children);
        return;
      case 'template': {
        const text = this.rich(payload().rich_text);
        this.out.loss('operation');
        this.paragraph(text);
        this.pushNodes(children, () => this.notice('[Notion: 操作は移行されません]'));
        return;
      }
      case 'tab':
        this.out.loss('tab');
        this.pushNodes(children, undefined, (child) => this.tabPage(child));
        return;
      case 'meeting_notes':
      case 'custom_block':
      case 'custom_page': {
        const meeting = type === 'meeting_notes';
        const { title } = payload();
        this.out.loss(meeting ? 'meeting-notes' : 'custom-content');
        this.notice(meeting ? `[Notion: 会議メモ (${id})]` : `[Notion: カスタムブロック (${id})]`);
        if (typeof title === 'string') this.notice(cleanText(title, this.out));
        else if (title !== undefined && title !== null) this.paragraph(this.rich(title));
        this.pushNodes(children);
        return;
      }
      case 'unsupported':
        if (asObject(block.unsupported).block_type === 'button') {
          this.out.loss('operation');
          this.notice('[Notion: 操作は移行されません]');
          this.pushNodes(children);
          return;
        }
        this.unknown(current);
        return;
      default:
        this.unknown(current);
    }
  }

  private unknown({ id, type, block, children }: Current): void {
    const payload = typeof block[type] === 'object' && block[type] !== null ? (block[type] as Block) : {};
    const named = type === 'unsupported' ? (payload.block_type ?? type) : type;
    const name = typeof named === 'string' && /^[a-z0-9_]{1,64}$/.test(named) ? named : 'unknown';
    this.out.loss('unsupported', 'unsupported');
    this.notice(`[Notion: 未対応のブロック (${name}) (${id})]`);
    if (payload.rich_text !== undefined) this.paragraph(this.rich(payload.rich_text));
    this.pushNodes(children);
  }

  private listItem({ type, block, children }: Current): void {
    const payload = asObject(block[type]);
    const text = this.rich(payload.rich_text);
    const ordered = type === 'numbered_list_item';
    const todo = type === 'to_do';
    const checkbox = todo && optionalBoolean(payload.checked) ? '[x]' : '[ ]';
    const start = payload.list_start_index === undefined || payload.list_start_index === null ? null : asCount(payload.list_start_index);
    const format = optionalString(payload.list_format);
    if (format === 'letters' || format === 'roman') this.out.loss('list-format', 'static');

    if (!this.canNest()) {
      this.paragraph(todo ? `\\${checkbox.slice(0, -1)}\\]${text === '' ? '' : ` ${text}`}` : text);
      this.pushNodes(children);
      return;
    }
    const restart = ordered && (start !== null || format !== null);
    const number = ordered ? this.writer.orderedNumber(start, restart) : 0;
    const tight = (todo || text !== '') && (!ordered || number === 1);
    this.writer.begin(ordered ? 'ordered' : 'bullet', { restart, tight });
    const opening = text === '' ? 'empty' : text === LONE_BREAK ? 'none' : 'text';
    this.writer.openItem(ordered ? `${number}.` : '-', todo ? 'text' : opening);
    if (!todo) this.writer.line(text);
    else if (text !== '') this.writer.line(`${checkbox} ${text}`);
    else {
      // A checkbox needs something after it.
      this.writer.line(checkbox);
      this.writer.line('<br>');
    }
    this.pushNodes(children, () => this.writer.close());
  }

  private quote({ type, block, children }: Current): void {
    const payload = asObject(block[type]);
    let text = this.rich(payload.rich_text);
    if (type === 'callout') {
      this.out.loss('callout');
      const icon = this.iconText(payload.icon);
      if (icon !== '') text = text === '' ? icon : `${icon} ${text}`;
    }
    if (!this.canNest()) {
      this.paragraph(text);
      this.pushNodes(children);
      return;
    }
    this.writer.begin('other');
    this.writer.openQuote(text === '' || text === LONE_BREAK ? 'none' : 'text');
    if (text !== '') this.writer.line(text);
    this.pushNodes(children, () => {
      if (!this.writer.opened) this.writer.line('');
      this.writer.close();
    });
  }

  /** The emoji of an icon, escaped; other icons are dropped. */
  private iconText(value: unknown): string {
    if (value === undefined || value === null) return '';
    const icon = asObject(value);
    if (icon.type !== 'emoji') {
      this.out.loss('callout');
      return '';
    }
    return renderPlain(cleanText(icon.emoji, this.out), this.out, { br: true });
  }

  private tabPage(node: BlockNode): void {
    const value = asObject(node);
    if (value.kind !== 'block' || asObject(value.block).type !== 'paragraph') {
      this.visit(node);
      return;
    }
    const current = this.current(node) as Current;
    const paragraph = asObject(current.block.paragraph);
    const atoms = parseRichText(paragraph.rich_text, this.out);
    const icon = paragraph.icon === undefined || paragraph.icon === null ? null : asObject(paragraph.icon);
    if (icon?.type === 'emoji') atoms.unshift(plainAtom(`${cleanText(icon.emoji, this.out)} `));
    this.paragraph(
      renderAtoms(
        atoms.map((atom) => ({ ...atom, bold: true })),
        this.out,
      ),
    );
    this.pushNodes(current.children);
  }

  private fence(content: string, language: string): void {
    const fence = '`'.repeat(Math.max(2, longestRun(content, '`')) + 1);
    // `line` splits the content at its newlines.
    this.writer.block(`${fence}${language}`, ...(content === '' ? [] : [content]), fence);
  }

  private code(payload: Block): void {
    const content = plainTextOf(payload.rich_text, this.out);
    const language = optionalString(payload.language);
    const usable = language !== null && language !== 'plain text' && /^[A-Za-z0-9+#.-]{1,32}$/.test(language);
    if (!usable && language !== null && language !== 'plain text') this.out.loss('code-language', 'static');
    this.fence(content, usable ? language : '');
    const caption = optionalArray(payload.caption);
    if (caption.length > 0) this.paragraph(this.rich(caption));
  }

  private table({ block, children }: Current): void {
    const payload = asObject(block.table);
    const declared = asCount(payload.table_width);
    const columnHeader = optionalBoolean(payload.has_column_header);
    const rowHeader = optionalBoolean(payload.has_row_header);
    const rows: { id: string; cells: readonly unknown[] }[] = [];
    const others: BlockNode[] = [];
    let merged = payload.merged_cells !== undefined;
    for (const child of children) {
      const value = asObject(child);
      const row = value.kind === 'block' ? asObject(value.block) : null;
      if (row?.type !== 'table_row') {
        others.push(child);
        continue;
      }
      const rowId = asUuid(row.id);
      const tableLocation = this.out.location;
      this.out.location = rowId;
      const cells = asObject(row.table_row);
      merged ||= cells.merged_cells !== undefined;
      rows.push({ id: rowId, cells: asArray(cells.cells) });
      this.out.location = tableLocation;
      for (const nested of asArray(value.children) as readonly BlockNode[]) others.push(nested);
    }
    if (rowHeader || merged) this.out.loss('table-layout');

    const width = rows.reduce((most, row) => Math.max(most, row.cells.length), declared);
    // Checked before building a line: a declared width is not bounded by the input size.
    const limit = this.out.context.limits.bodyBytes;
    if (width * 3 > limit) throw new ImportBundleError('import.bound.exceeded', { limit });
    if (width === 0) {
      this.out.loss('empty-table');
      this.writer.nothing();
    } else {
      const line = (cells: readonly unknown[]): string => {
        const rendered = Array.from({ length: width }, (_, i) =>
          cells[i] === undefined || cells[i] === null ? '' : this.rich(cells[i], { table: true, br: true }),
        );
        return `| ${rendered.join(' | ')} |`;
      };
      const header = columnHeader && rows.length > 0 ? rows[0] : null;
      this.writer.begin('other');
      const tableId = this.out.location;
      if (header) this.out.location = header.id;
      this.writer.line(line(header?.cells ?? []));
      this.writer.line(`|${' --- |'.repeat(width)}`);
      for (const row of header ? rows.slice(1) : rows) {
        this.out.location = row.id;
        this.writer.line(line(row.cells));
      }
      this.out.location = tableId;
    }
    this.pushNodes(others);
  }

  private file({ id, block, children }: Current, type: 'image' | 'file' | 'pdf' | 'video' | 'audio'): void {
    const payload = asObject(block[type]);
    const caption = optionalArray(payload.caption);
    const captionAtoms = parseRichText(caption, this.out);
    const name = optionalString(payload.name);
    const fileType = asString(payload.type);
    const markdown = placeFile(
      {
        file: payload,
        name: name === null ? null : cleanText(name, this.out),
        blockId: id,
        propertyId: null,
        slot: 0,
        kind: type,
        caption: plainTextOf(caption, this.out),
        captionAtoms,
        lastEditedTime: optionalString(block.last_edited_time),
        authorId: authorOf(block),
      },
      this.out,
    );
    if (markdown === null) {
      this.unknown({ id, type, block, children: [] });
      this.captionParagraph(captionAtoms);
      this.pushNodes(children);
      return;
    }
    if (type !== 'file') this.out.loss('media-display');
    this.paragraph(markdown);
    if (fileType === 'file') this.captionParagraph(captionAtoms);
    this.pushNodes(children);
  }

  private linkBlock(current: Current): void {
    const { id, type, block, children } = current;
    const payload = asObject(block[type]);
    const url = cleanText(payload.url, this.out);
    const caption = optionalArray(payload.caption);
    const captionAtoms = parseRichText(caption, this.out);
    this.out.loss('preview');
    if (url === '') {
      this.unknown({ ...current, children: [] });
      this.captionParagraph(captionAtoms);
      this.pushNodes(children);
      return;
    }
    if (type === 'embed' && this.out.context.hostedFiles.isHostedFileUrl(url)) {
      const markdown = placeFile(
        {
          file: { type: 'file', file: { url } },
          name: null,
          blockId: id,
          propertyId: null,
          slot: 0,
          kind: 'embed',
          caption: plainTextOf(caption, this.out),
          lastEditedTime: optionalString(block.last_edited_time),
          authorId: authorOf(block),
        },
        this.out,
      ) as string;
      this.paragraph(markdown);
      this.captionParagraph(captionAtoms);
    } else {
      this.paragraph(renderAtoms(sourceLinkAtoms(captionLabel(captionAtoms, url), url, this.out), this.out));
    }
    this.pushNodes(children);
  }
}

export function convertBlocks(nodes: readonly BlockNode[], context: ConvertContext): ConvertedMarkdown {
  const out = new Collector(context);
  try {
    const body = new BlockConverter(out).convert(asArray(nodes) as readonly BlockNode[]);
    return out.result(body);
  } catch (error) {
    throw locateFailure(error, out.location);
  }
}
