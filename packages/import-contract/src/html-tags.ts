/**
 * Reading one start tag of an `html` node at a time: where it ends, every
 * attribute it spells (parse5 keeps only the first of a repeated one), and
 * where the closing tag of an element is. Each read costs the length of the tag,
 * not of what follows it.
 */
import { requireEsm } from './markdown-parser';
import { partitionPoint } from './source-map';

export interface ScannedAttribute {
  /** Lower-cased (ASCII), as the parser names it. */
  name: string;
  /** From the first character of the name to the end of the value. */
  start: number;
  end: number;
}

export interface ScannedTag {
  /** Just past the `>`. */
  end: number;
  attributes: ScannedAttribute[];
}

export interface StartTag {
  tagName: string;
  end: number;
  /** The first occurrence of each attribute, which is the one HTML keeps. */
  attributes: ReadonlyMap<string, { value: string; start: number; end: number }>;
  /** Every `title` attribute, repeats included, in the order written. */
  titles: Array<{ start: number; end: number; value: string }>;
}

const SPACE = /[\t\n\f\r ]/;
const NAME_END = /[\t\n\f\r />]/;
const ATTRIBUTE_NAME_END = /[\t\n\f\r />=]/;

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The rest of a tag whose name starts at `from`, or `null` when the value ends inside it. */
function scanTag(value: string, from: number): ScannedTag | null {
  const n = value.length;
  let p = from;
  while (p < n && !NAME_END.test(value[p])) p += 1;
  const attributes: ScannedAttribute[] = [];
  for (;;) {
    while (p < n && (SPACE.test(value[p]) || value[p] === '/')) p += 1;
    if (p >= n) return null;
    if (value[p] === '>') return { end: p + 1, attributes };
    // The first character belongs to the name whatever it is, `=` included.
    const start = p;
    p += 1;
    while (p < n && !ATTRIBUTE_NAME_END.test(value[p])) p += 1;
    const name = asciiLower(value.slice(start, p));
    let end = p;
    while (p < n && SPACE.test(value[p])) p += 1;
    if (value[p] === '=') {
      p += 1;
      while (p < n && SPACE.test(value[p])) p += 1;
      const quote = value[p];
      if (quote === '"' || quote === "'") {
        const close = value.indexOf(quote, p + 1);
        if (close < 0) return null;
        p = close + 1;
      } else {
        while (p < n && !SPACE.test(value[p]) && value[p] !== '>') p += 1;
      }
      end = p;
    }
    attributes.push({ name, start, end });
  }
}

/** The start tag whose `<` is at `at`, or `null` when there is no complete one there. */
export function scanStartTag(value: string, at: number): ScannedTag | null {
  return value[at] === '<' && /[A-Za-z]/.test(value[at + 1] ?? '') ? scanTag(value, at + 1) : null;
}

/** Just past the `>` of the end tag whose `<` is at `at`, or `null` when it is not complete. */
export function scanEndTag(value: string, at: number): number | null {
  return scanTag(value, at + 2)?.end ?? null;
}

interface TagToken {
  tagName: string;
  attrs: Array<{ name: string; value: string }>;
  location: { attrs?: Record<string, { startOffset: number; endOffset: number }> } | null;
}

/** parse5's reading of the first start tag of `text`. */
function tokenize(text: string): TagToken | null {
  const { Tokenizer } = requireEsm('parse5') as {
    Tokenizer: new (options: object, handler: object) => { write(chunk: string, isLast: boolean): void; pause(): void };
  };
  let token: TagToken | null = null;
  const ignore = (): void => {};
  const tokenizer = new Tokenizer(
    { sourceCodeLocationInfo: true },
    {
      onStartTag(tag: TagToken) {
        token ??= tag;
        tokenizer.pause();
      },
      onEndTag: ignore,
      onComment: ignore,
      onDoctype: ignore,
      onEof: ignore,
      onCharacter: ignore,
      onNullCharacter: ignore,
      onWhitespaceCharacter: ignore,
    },
  );
  tokenizer.write(text, true);
  return token as TagToken | null;
}

/** The start tag at `at` as parse5 reads it, with offsets in `value`. Only the tag itself is given to parse5. */
export function readStartTag(value: string, at: number): StartTag | null {
  const scanned = scanStartTag(value, at);
  if (!scanned) return null;
  const tag = tokenize(value.slice(at, scanned.end));
  if (!tag) return null;

  const attributes = new Map<string, { value: string; start: number; end: number }>();
  for (const attr of tag.attrs) {
    const location = tag.location?.attrs?.[attr.name];
    if (location) attributes.set(attr.name, { value: attr.value, start: at + location.startOffset, end: at + location.endOffset });
  }

  const titles: StartTag['titles'] = [];
  for (const attr of scanned.attributes) {
    if (attr.name !== 'title') continue;
    // A tag holding only this attribute, so a repeated one is read too.
    const own = tokenize(`<a ${value.slice(attr.start, attr.end)}>`)?.attrs[0];
    if (own) titles.push({ start: attr.start, end: attr.end, value: own.value });
  }

  return { tagName: tag.tagName, end: scanned.end, attributes, titles };
}

/** Where each `</name` that can close a `name` element begins, in one pass. */
export function indexClosingTags(value: string, name: string): number[] {
  return Array.from(value.matchAll(new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi')), (match) => match.index);
}

/** The first indexed position at or after `from`. */
export function findClosingTag(index: readonly number[], from: number): number | undefined {
  return index[partitionPoint(index, (position) => position < from)];
}
