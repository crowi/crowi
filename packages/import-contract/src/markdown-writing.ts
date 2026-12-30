/**
 * Source strings and rich text written as Markdown that reads back as the same
 * characters. A backslash escape neutralizes block and inline syntax; what
 * Crowi and GFM recognise in the decoded text (wikilinks, mentions, emoji,
 * raw-space links, bare URLs and emails) can only be kept literal in code.
 */
import { hasLoneSurrogate } from './canonical-json';
import { ImportBundleError } from './errors';
import { ImportSourceFailureError } from './importer';

/** A destination the adapter wrote, as the parser reads its address. */
export interface WrittenLink {
  address: string;
}

/** What rendering reports besides the Markdown. */
export interface MarkdownSink {
  link(address: string): void;
  /** Text was written as inline code because it would have been read as syntax. */
  inlineCode(): void;
}

/** A source string as it may be written: well formed, without NUL, with LF line ends. */
export function normalizeSourceText(text: string): { text: string; replacedNul: boolean } {
  if (hasLoneSurrogate(text)) throw new ImportSourceFailureError('import.source.invalid_encoding');
  const replacedNul = text.includes('\0');
  return { text: text.replace(/\0/g, '\uFFFD').replace(/\r\n?/g, '\n'), replacedNul };
}

/**
 * Whether a browser would read `url` as starting with `scheme` (such as `notion:`, or a prefix of scheme names):
 * tabs, newlines and leading control characters are ignored, as is letter case.
 */
export const startsWithScheme = (url: string, scheme: string): boolean =>
  url
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\x00-\x20]+/, '')
    .toLowerCase()
    .startsWith(scheme.toLowerCase());

// --- escaping ----------------------------------------------------------------

/** Escapes one line of text. In a link label bare URLs and emails only need escapes. */
export function escapeText(line: string, label = false): string {
  let out = line.replace(/[\\`*_[\]<>&$~|#]/g, '\\$&').replace(/\uFEFF/g, '&#xFEFF;');
  // Markers that only start a block at the start of a line.
  out = out.replace(/^[-+=:]/, '\\$&').replace(/^(\d{1,9})([.)])/, '$1\\$2');
  // Before a link, `!` would make it an image.
  if (out.endsWith('!')) out = `${out.slice(0, -1)}\\!`;
  if (label) {
    out = out
      .replace(/(https?):(?=\/\/)/gi, '$1\\:')
      .replace(/(www)\./gi, '$1\\.')
      .replace(/@/g, '\\@');
  }
  return out;
}

export function longestRun(text: string, char: string): number {
  let longest = 0;
  let run = 0;
  for (const c of text) {
    run = c === char ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

function oneCodeSpan(content: string, table: boolean): string {
  const fence = '`'.repeat(longestRun(content, '`') + 1);
  const spaced = content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '';
  const pad = content.startsWith('`') || content.endsWith('`') || spaced ? ' ' : '';
  const inner = table ? content.replace(/\|/g, '\\|') : content;
  return `${fence}${pad}${inner}${pad}${fence}`;
}

/** `content` (no newline) as inline code. */
export function codeSpan(content: string, table = false): string {
  if (!table) return oneCodeSpan(content, false);
  // A table cell cannot hold a backslash before a pipe inside code, so that pipe goes outside.
  return content
    .split(/(?<=\\)\|/)
    .map((part) => (part === '' ? '' : oneCodeSpan(part, true)))
    .join('\\|');
}

/** The address the parser reads for `url`: characters a destination cannot hold are percent encoded. */
export function linkAddress(url: string): string {
  return url.replace(/[\x00-\x1f\x7f<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

const escapeDestination = (address: string, table: boolean): string => {
  const out = address.replace(/\\/g, '\\\\').replace(/&/g, '&amp;');
  return table ? out.replace(/\|/g, '\\|') : out;
};

/** `[label](<url>)` around an already rendered label; records the destination. */
export function renderLink(label: string, url: string, sink: MarkdownSink, table = false): string {
  const address = linkAddress(url);
  sink.link(address);
  return `[${label}](<${escapeDestination(address, table)}>)`;
}

/** An image whose alternative text is plain. */
export function renderImage(alt: string, url: string, sink: MarkdownSink, table = false): string {
  const address = linkAddress(url);
  sink.link(address);
  return `![${escapeText(alt.replace(/\n/g, ' '))}](<${escapeDestination(address, table)}>)`;
}

export interface Atom {
  text: string;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: string | null;
  /** A link of its own, never joined with a neighbor. */
  single?: boolean;
  /** Written before `text` as it is (the `@` of a mention). */
  prefix?: string;
}

export const plainAtom = (text: string, extra: Partial<Atom> = {}): Atom => ({
  text,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: null,
  ...extra,
});

type Piece = { type: 'text' | 'code'; text: string } | { type: 'raw'; text: string } | { type: 'break' };

interface Segment {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  link: string | null;
  single: boolean;
  pieces: Piece[];
}

const isWordChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);

/** The ranges of one line that would be read as syntax although escaped; ascending and disjoint. */
function literalRanges(line: string, label: boolean): [number, number][] {
  const found: [number, number, boolean][] = [];
  const each = (re: RegExp, use: (match: RegExpExecArray) => [number, number] | null, mention = false): void => {
    for (let match = re.exec(line); match; match = re.exec(line)) {
      const range = use(match);
      if (range) found.push([range[0], range[1], mention]);
      else re.lastIndex = match.index + 1;
    }
  };
  const whole = (match: RegExpExecArray): [number, number] => [match.index, match.index + match[0].length];

  each(/\[\[[^[\]\n]{1,256}\]\]/g, whole);
  // A `](/` can be read as a link with spaces in its path.
  each(/\]\((?=\/)/g, whole);
  each(/:(\+1|-1|[\w-]+):/g, (match) => (/[A-Za-z]|^(?:\+1|-1|100|1234)$/.test(match[1]) ? whole(match) : null));
  each(/@[A-Za-z0-9_-]{1,64}/g, whole, true);
  if (!label) {
    each(/(https?:\/\/|www\.)[!-~]*/gi, (match) => {
      let end = match.index + match[0].length;
      while (end > match.index + match[1].length && /[.,;:!?)\]'"*_~]/.test(line[end - 1])) end -= 1;
      return [match.index, end];
    });
    // An email is found from its `@`, so a long word is scanned once. Its local part takes in
    // an earlier range it touches: what follows code is read as the start of a new text.
    each(/@[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+/g, (match) => {
      let start = match.index;
      while (start > 0 && /[A-Za-z0-9._+-]/.test(line[start - 1])) start -= 1;
      return start < match.index ? [start, match.index + match[0].length] : null;
    });
  }

  found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const ranges: [number, number][] = [];
  let end = -1;
  for (const [from, to, mention] of found) {
    // `@name` is a mention only at the start of a text or after a non-word character,
    // and writing what precedes it as code starts a new text.
    if (mention && from > 0 && from !== end && isWordChar(line[from - 1])) continue;
    const last = ranges[ranges.length - 1];
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else ranges.push([from, to]);
    end = Math.max(end, to);
  }
  return ranges;
}

function piecesOf(atom: Atom, label: boolean, sink: MarkdownSink): Piece[] {
  const pieces: Piece[] = atom.prefix ? [{ type: 'raw', text: atom.prefix }] : [];
  atom.text.split('\n').forEach((line, index) => {
    if (index > 0) pieces.push({ type: 'break' });
    if (line === '') return;
    if (atom.code) {
      pieces.push({ type: 'code', text: line });
      return;
    }
    let at = 0;
    for (const [from, to] of literalRanges(line, label)) {
      if (from > at) pieces.push({ type: 'text', text: line.slice(at, from) });
      pieces.push({ type: 'code', text: line.slice(from, to) });
      sink.inlineCode();
      at = to;
    }
    if (at < line.length) pieces.push({ type: 'text', text: line.slice(at) });
  });
  return pieces;
}

const sameFormat = (a: Atom | Segment, b: Atom | Segment): boolean =>
  a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.link === b.link && !a.single && !b.single;

/** Joins what shows the same, finds the literal ranges, and joins neighboring code. */
function segmentsOf(atoms: readonly Atom[], label: boolean, sink: MarkdownSink): Segment[] {
  const joined: Atom[] = [];
  for (const atom of atoms) {
    if (atom.text === '' && !atom.prefix) continue;
    const last = joined[joined.length - 1];
    if (last && sameFormat(last, atom) && last.code === atom.code && !atom.prefix) last.text += atom.text;
    else joined.push({ ...atom });
  }

  const segments: Segment[] = [];
  for (const atom of joined) {
    let segment = segments[segments.length - 1];
    if (!segment || !sameFormat(segment, atom)) {
      segment = { bold: atom.bold, italic: atom.italic, strike: atom.strike, link: atom.link, single: atom.single === true, pieces: [] };
      segments.push(segment);
    }
    // Two code spans side by side would run their backticks together.
    for (const piece of piecesOf(atom, label || atom.link !== null, sink)) {
      const previous = segment.pieces[segment.pieces.length - 1];
      if (previous && piece.type === 'code' && previous.type === 'code') previous.text += piece.text;
      else segment.pieces.push(piece);
    }
  }
  return segments;
}

export interface RenderOptions {
  /** A table cell. */
  table?: boolean;
  /** Line breaks are written as `<br>` only (headings and table cells). */
  br?: boolean;
}

/** Where a delimiter run sees neither a letter nor a digit, as the parser judges one UTF-16 unit. */
const isBoundary = (c: string): boolean => c === '' || c === '\0' || /[\s\p{P}\p{S}]/u.test(c);

interface Part {
  core: string;
  segment: Segment | null;
}

const isFormatted = (part: Part | undefined): boolean => !!part?.segment && (part.segment.bold || part.segment.italic || part.segment.strike);

/** Line breaks are left as `\0` in the result. */
function wrapParts(parts: readonly Part[]): string {
  const out: string[] = [];
  // Kept apart: reading it off the growing result would cost the length of the result each time.
  let previous = '';
  const write = (markdown: string): void => {
    out.push(markdown);
    if (markdown !== '') previous = markdown.charAt(markdown.length - 1);
  };
  parts.forEach((part, index) => {
    const { segment, core } = part;
    if (!segment || !isFormatted(part) || core === '') {
      write(core);
      return;
    }
    const { bold, italic, strike, pieces } = segment;
    const first = pieces[0];
    const last = pieces[pieces.length - 1];
    const edgeSpace = first.type === 'break' || last.type === 'break' || /^\s/.test(first.text) || /\s$/.test(last.text);
    const next = parts[index + 1]?.core.charAt(0) ?? '';
    const delimiters =
      !edgeSpace &&
      !(strike && (bold || italic)) &&
      !isFormatted(parts[index - 1]) &&
      !isFormatted(parts[index + 1]) &&
      (!isBoundary(core.charAt(0)) || isBoundary(previous)) &&
      (!isBoundary(core.charAt(core.length - 1)) || isBoundary(next));
    if (delimiters) {
      const mark = strike ? '~~' : '*'.repeat((bold ? 2 : 0) + (italic ? 1 : 0));
      write(`${mark}${core}${mark}`);
      return;
    }
    const tags = [bold && 'strong', italic && 'em', strike && 'del'].filter((tag): tag is string => !!tag);
    // A line that is only a tag would start an HTML block, so breaks inside tags are written as tags too.
    const open = tags.map((tag) => `<${tag}>`).join('');
    const close = tags
      .reverse()
      .map((tag) => `</${tag}>`)
      .join('');
    write(`${open}${core.replace(/\0/g, '<br>')}${close}`);
  });
  return out.join('');
}

function coreOf(segment: Segment, label: boolean, table: boolean): string {
  return segment.pieces
    .map((piece) => {
      if (piece.type === 'break') return '\0';
      if (piece.type === 'raw') return piece.text;
      if (piece.type === 'text') return escapeText(piece.text, label);
      if (!label) return codeSpan(piece.text, table);
      // A line starting `[…]:` is read as a definition before code is, so that bracket goes outside.
      return piece.text
        .split(/\](?=:)/)
        .map((part) => (part === '' ? '' : codeSpan(part, table)))
        .join('\\]');
    })
    .join('');
}

function renderSegments(segments: readonly Segment[], table: boolean, sink: MarkdownSink): string {
  const parts: Part[] = [];
  for (let i = 0; i < segments.length; ) {
    const { link, single } = segments[i];
    if (link === null) {
      parts.push({ core: coreOf(segments[i], false, table), segment: segments[i] });
      i += 1;
      continue;
    }
    let end = i + 1;
    while (!single && end < segments.length && segments[end].link === link && !segments[end].single) end += 1;
    const label = wrapParts(segments.slice(i, end).map((segment) => ({ core: coreOf(segment, true, table), segment }))).replace(/\0/g, '<br>');
    parts.push({ core: renderLink(label, link, sink, table), segment: null });
    i = end;
  }
  return wrapParts(parts);
}

const spaceReferences = (spaces: string): string => spaces.replace(/ /g, '&#x20;').replace(/\t/g, '&#x9;');

/** Keeps the leading and trailing whitespace a parser would drop. */
function encodeEdges(line: string): string {
  let start = 0;
  while (line[start] === ' ' || line[start] === '\t') start += 1;
  if (start === line.length) return spaceReferences(line);
  let end = line.length;
  while (line[end - 1] === ' ' || line[end - 1] === '\t') end -= 1;
  return spaceReferences(line.slice(0, start)) + line.slice(start, end) + spaceReferences(line.slice(end));
}

/** Atoms as Markdown. Lines of one paragraph are joined by newlines, or `<br>` where a newline would end it. */
export function renderAtoms(atoms: readonly Atom[], sink: MarkdownSink, options: RenderOptions = {}): string {
  const lines = renderSegments(segmentsOf(atoms, false, sink), options.table === true, sink)
    .split('\0')
    .map(encodeEdges);
  let result = lines[0];
  for (let i = 1; i < lines.length; i++) result += (options.br || lines[i - 1] === '' || lines[i] === '' ? '<br>' : '\n') + lines[i];
  return result;
}

// --- blocks of Markdown ------------------------------------------------------

export type BlockKind = 'bullet' | 'ordered' | 'other';

/** What precedes the first block of a container. */
type Opening = 'text' | 'empty' | 'none';

interface Frame {
  /** The prefix of the next line, when it differs from `indent`. */
  marker: string | null;
  indent: string;
  opened: boolean;
}

interface Level {
  last: 'bullet' | 'ordered' | null;
  interrupted: boolean;
  wrote: boolean;
  opening: Opening;
  number: number;
}

const freshLevel = (opening: Opening): Level => ({ last: null, interrupted: false, wrote: false, opening, number: 0 });

/** Writes blocks line by line inside list items and quotes, counting the size of the body. */
export class MarkdownWriter {
  private readonly lines: string[] = [];
  private readonly frames: Frame[] = [];
  private readonly levels: Level[] = [freshLevel('none')];
  private bytes = -1;
  private pending = false;

  constructor(private readonly limit: number) {}

  get depth(): number {
    return this.frames.length;
  }

  private get level(): Level {
    return this.levels[this.levels.length - 1];
  }

  /** `false` while a quote has not written its first line. */
  get opened(): boolean {
    return this.frames[this.frames.length - 1]?.opened ?? true;
  }

  private push(text: string): void {
    this.bytes += Buffer.byteLength(text, 'utf8') + 1;
    if (this.bytes > this.limit) throw new ImportBundleError('import.bound.exceeded', { limit: this.limit });
    this.lines.push(text);
  }

  line(content: string): void {
    for (const line of content.split('\n')) {
      if (this.pending && this.lines.length > 0) {
        this.push(
          this.frames
            .filter((frame) => frame.opened)
            .map((frame) => frame.indent)
            .join('')
            .trimEnd(),
        );
      }
      this.pending = false;
      const prefix = this.frames.map((frame) => frame.marker ?? frame.indent).join('');
      for (const frame of this.frames) {
        frame.marker = null;
        frame.opened = true;
      }
      this.push(line === '' ? prefix.trimEnd() : prefix + line);
    }
  }

  /**
   * Separates the block about to be written from the previous one.
   * `restart` starts a new list; `tight` is a list item that may follow the text of its parent without a blank line.
   */
  begin(kind: BlockKind, { restart = false, tight = false }: { restart?: boolean; tight?: boolean } = {}): void {
    const level = this.level;
    if (this.opened) {
      if (!level.wrote) {
        this.pending = level.opening === 'none' || (level.opening === 'text' && !(kind !== 'other' && tight));
      } else if (kind !== 'other' && level.last === kind) {
        this.pending = restart || level.interrupted;
        if (this.pending) {
          this.line('<!-- -->');
          this.pending = true;
        }
      } else {
        this.pending = true;
      }
    }
    level.last = kind === 'other' ? null : kind;
    level.interrupted = false;
    level.wrote = true;
  }

  /** A block that is not a list item, one entry per line. */
  block(...lines: readonly string[]): void {
    this.begin('other');
    for (const line of lines) this.line(line);
  }

  /** A block that writes nothing still ends a list. */
  nothing(): void {
    this.level.interrupted = true;
  }

  /** The number of the next ordered item. */
  orderedNumber(start: number | null, restart: boolean): number {
    const level = this.level;
    const continues = !restart && level.last === 'ordered' && !level.interrupted;
    // A list number has at most 9 digits; only the first one of a list is shown.
    level.number = Math.min(continues ? level.number + 1 : (start ?? 1), 999_999_999);
    return level.number;
  }

  openItem(marker: string, opening: 'text' | 'empty' | 'none'): void {
    this.frames.push({ marker: `${marker} `, indent: ' '.repeat(marker.length + 1), opened: false });
    this.levels.push(freshLevel(opening));
  }

  openQuote(opening: 'text' | 'none'): void {
    this.frames.push({ marker: null, indent: '> ', opened: false });
    this.levels.push(freshLevel(opening));
  }

  close(): void {
    this.frames.pop();
    this.levels.pop();
  }

  text(): string {
    return this.lines.join('\n');
  }
}

const LIST_START = /^(?:-|\d{1,9}\.)(?: |\n|$)/;
const LIST_LINE = /(?:^|\n)(?:-|\d{1,9}\.)(?: |\n|$)/;

/** Concatenates bodies, skipping empty ones; adjacent lists stay apart. */
export function joinBodies(bodies: readonly string[], limitBytes: number): string {
  let body = '';
  let bytes = 0;
  for (const part of bodies) {
    if (part === '') continue;
    const separator = body === '' ? '' : LIST_START.test(part) && LIST_LINE.test(body) ? '\n\n<!-- -->\n\n' : '\n\n';
    bytes += Buffer.byteLength(separator, 'utf8') + Buffer.byteLength(part, 'utf8');
    if (bytes > limitBytes) throw new ImportBundleError('import.bound.exceeded', { limit: limitBytes });
    body += separator + part;
  }
  return body;
}
